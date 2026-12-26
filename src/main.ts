import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Disposable, JsonValue, OrcaWorkerApi } from "orca/worker";
import { explore } from "./core/explore";
import { deriveCycleKey, isRecoveryPending, isWithinActiveHours } from "./core/guard";
import { isOsScheduleEnabled, syncOsSchedule } from "./core/os-scheduler";
import { loadPanelCache, MODEL_CATALOG_TTL_MS, savePanelCache } from "./core/panel-cache";
import { runQuotaProbePool } from "./core/probe-pool";
import {
  type QuotaAttempt,
  type QuotaRefreshMode,
  quotaAttemptAfter,
  quotaRefreshAt,
  selectQuotaProbeCandidates,
  shouldRevalidateQuota,
} from "./core/quota-refresh";
import { computeRolloverPlan } from "./core/rollover";
import {
  applyMetaAndLedger,
  evaluateAndBoopAccount,
  rolloverQuotaAccounts,
} from "./core/runner-core";
import { type DueOutcome, DynamicScheduler, type ResetTarget } from "./core/scheduler";
import { selectBestAccount } from "./core/selector";
import {
  appendActivity,
  createSerializer,
  getStateDir,
  loadDiskState,
  type PersistedState,
  sanitizePersistedState,
  sanitizeViewState,
  saveDiskSettings,
  saveDiskState,
  withDiskLock,
} from "./core/state";
import {
  isSensitiveFailure,
  STEALTH_IDLE_SAMPLE_INTERVAL_MS,
  StealthRefreshCoordinator,
  type StealthTiming,
} from "./core/stealth-refresh";
import { detectProviderActive, evaluateAutoSwitch, switchAccount } from "./core/switcher";
import {
  antigravity,
  parseAntigravityPools,
  parseAntigravityUsageJson,
  readAntigravityQuota,
  verifyActiveAntigravityIdentity,
} from "./providers/antigravity";
import { claude } from "./providers/claude";
import { codex, readCodexQuota } from "./providers/codex";
import { readUsageReadings, runCli, saveQuotaProbe, withTempCwd } from "./providers/orca-accounts";
import {
  DEFAULT_LIST_CACHE_TTL_MS,
  fetchOrcaAccountList,
  invalidateAccountList,
} from "./providers/orca-cli";
import { isSafeAccountId } from "./providers/quota-store";
import { buildProviderSnapshots } from "./providers/snapshot-builder";
import type { AccountQuotaSnapshot, ProviderAdapter } from "./providers/types";
import { type PerfMetric, perfEnd, perfStart } from "./shared/perf";
import {
  type Account,
  type Action,
  accountKey,
  createPanelSnapshot,
  type PanelState,
} from "./shared/protocol";
import { defaults, parseSettings, type Settings } from "./shared/settings";

const ADAPTERS: readonly ProviderAdapter[] = [antigravity, claude, codex];
const adapterMap = new Map<string, ProviderAdapter>(ADAPTERS.map((a) => [a.id, a]));

let activeCleanup: (() => Promise<void>) | null = null;

function resolveCliBoopPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "cli-boop.mjs");
}

function toHostSettingValue(key: keyof Settings, value: Settings[keyof Settings]): JsonValue {
  if (key === "providerModels" || key === "providerCustomArgs" || key === "providerStrategies") {
    return JSON.stringify(value);
  }
  return value as JsonValue;
}

export function selectForAutoSwitch(
  accounts: Account[],
  provider: string,
  settings: Settings,
  now: number,
  refresh: (keys: string[]) => void,
) {
  const scoped = accounts.filter((account) => account.provider === provider);
  const selection = selectBestAccount(scoped, settings, now, { projectConfiguredModel: true });
  if (selection.staleKeys.length) refresh(selection.staleKeys);
  return selection;
}

export function formatStatusBar(
  accounts: Account[],
  settings: Settings,
  now: number,
): {
  text: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
  tooltip: string;
} {
  const ranked = [];
  for (const provider of new Set(accounts.map((a) => a.provider))) {
    const scoped = accounts.filter((a) => a.provider === provider);
    const selection = selectBestAccount(scoped, settings, now, { projectConfiguredModel: true });
    ranked.push(...selection.candidates);
    // Preview the recommendation for an idle session without performing a switch.
    const decision = evaluateAutoSwitch(
      {
        provider,
        accounts: scoped,
        settings: { ...settings, autoSwitchEnabled: true },
        now,
        providerActive: false,
      },
      selection,
    );
    if (!decision.shouldSwitch || !selection.best) continue;
    const best = selection.best;
    const resets = [best.fiveHourResetsAt, best.weeklyResetsAt]
      .map((t) => (t ? Date.parse(t) - now : NaN))
      .filter((ms) => ms > 0);
    const suffix =
      best.bucket === "expiring_high_value" && resets.length
        ? ` (Reset ${Math.round(Math.min(...resets) / 60_000)}m)`
        : "";
    return {
      text: `🔥 Bloopie · Switch?${suffix}`,
      tone: "warning",
      tooltip: `Recommended for ${provider}: ${best.label}`,
    };
  }

  const idleCount = ranked.filter((a) => a.status === "idle").length;
  if (idleCount > 0) {
    return {
      text: `🫧 Bloopie · ${idleCount} idle`,
      tone: "neutral",
      tooltip: `${idleCount} account(s) have unstarted 5h windows`,
    };
  }
  if (!ranked.length || ranked.some((a) => a.tier === "4"))
    return {
      text: ranked.length ? "Bloopie · Check quotas" : "Bloopie · No accounts",
      tone: "neutral",
      tooltip: "Open Bloopie to review quotas",
    };
  return {
    text: "🫧 Bloopie · All active",
    tone: "success",
    tooltip: "All readable accounts are active and optimal",
  };
}

export default async function activate(
  orca: OrcaWorkerApi,
  detectActive = detectProviderActive,
  stealthTiming: StealthTiming = {},
): Promise<void> {
  const stateDir = getStateDir();
  const orcaDataPath = process.env.ORCA_USER_DATA_PATH;
  if (
    (process.platform === "win32" || process.platform === "linux") &&
    orcaDataPath &&
    !path.isAbsolute(orcaDataPath)
  ) {
    process.env.ORCA_USER_DATA_PATH = path.resolve(orcaDataPath);
  }
  const serialize = createSerializer();
  const serializeCache = createSerializer();
  const serializePublish = createSerializer();
  const disposables: Disposable[] = [];

  const scheduleEnabled = isOsScheduleEnabled();
  const hostSettings = readHostSettings();
  let settings: Settings = { ...defaults };
  const [diskState, cachedPanel] = await Promise.all([
    loadDiskState(stateDir),
    loadPanelCache(stateDir),
  ]);
  let persisted: PersistedState = diskState;
  let accounts: Account[] = [];
  let displayAccounts: Account[] = cachedPanel?.accounts ?? [];
  const models: Record<string, string[]> = Object.fromEntries(
    ADAPTERS.map(({ id }) => [id, cachedPanel?.models[id] ?? []]),
  );
  const modelFetchedAt = cachedPanel?.modelFetchedAt ?? {};
  const liveModels = new Map<string, { models: string[]; at: number }>();
  const modelRequests = new Map<string, Promise<void>>();
  let accountLoadError: string | undefined;
  let refreshError: string | undefined;
  let accountLoadAttempted = false;
  let cacheWrite: Promise<void> | undefined;
  let backgroundRefresh: { mode: QuotaRefreshMode; request: Promise<PanelState> } | undefined;
  let queuedForce: Promise<PanelState> | undefined;
  let quotaBatch: Promise<void> | undefined;
  let quotaEmitTimer: ReturnType<typeof setTimeout> | undefined;
  let transactions = 0;
  let mutationGeneration = 0;
  let mutating = false;
  let disposed = false;
  let stealthEpoch = 0;
  let stealthRequest: Promise<PanelState> | undefined;
  let stealthTimer: ReturnType<typeof setInterval> | undefined;
  const quotaAttempts = new Map<string, QuotaAttempt>();

  try {
    const stored = await orca.storage.get("state");
    if (stored) {
      const fromHost = sanitizePersistedState(stored);
      // Merge disk ledger/activity with host storage so CLI runner updates are never lost.
      persisted = {
        ...fromHost,
        meta: { ...fromHost.meta, ...persisted.meta },
        ledger: { ...fromHost.ledger, ...persisted.ledger },
        activity:
          persisted.activity.length >= fromHost.activity.length
            ? persisted.activity
            : fromHost.activity,
        lastCheckAt: Math.max(fromHost.lastCheckAt, persisted.lastCheckAt),
      };
    }
  } catch (err) {
    orca.log(`Failed to read storage state: ${String(err)}`);
  }
  if (diskState.pendingStealthRestore)
    persisted.pendingStealthRestore = diskState.pendingStealthRestore;
  else delete persisted.pendingStealthRestore;

  async function readHostSettings(): Promise<Settings> {
    try {
      const raw = await orca.settings.get();
      return parseSettings(raw);
    } catch (err) {
      orca.log(`Invalid plugin settings, automation paused: ${String(err)}`);
      return { ...defaults, autoBoopEnabled: false, antigravityStealthRefreshEnabled: false };
    }
  }

  settings = await hostSettings;
  await saveDiskSettings(settings, stateDir);
  persisted.osScheduled = await scheduleEnabled;

  async function persist(): Promise<void> {
    await saveDiskState(persisted, stateDir);
    try {
      await orca.storage.set("state", persisted as unknown as JsonValue);
    } catch (err) {
      orca.log(`Failed to write host storage: ${String(err)}`);
    }
  }

  function logEvent(message: string, level: "info" | "warning" | "error"): void {
    persisted.activity = appendActivity(persisted.activity, message, level, Date.now());
    orca.log(`[${level}] ${message}`);
  }

  async function notify(
    title: string,
    body: string,
    level: "info" | "warning" | "error",
  ): Promise<void> {
    if (settings.silentNotifications && level !== "error") return;
    try {
      await orca.host.call("notifications.show", { title, body });
    } catch {
      // Notifications are best-effort.
    }
  }

  const pendingActions = new Map<string, string>();
  let operationSequence = 0;
  // The host limits panel requests to 30 seconds. Long commands continue once accepted,
  // and publish their final state rather than inviting a duplicate action after timeout.
  async function panelOperation(
    key: string,
    operation: () => Promise<PanelState>,
    deduplicate = true,
  ): Promise<PanelState> {
    const token = deduplicate ? key : `${key}:${++operationSequence}`;
    if (pendingActions.has(token)) return panelState();
    let deferred = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const running = Promise.resolve()
      .then(operation)
      .catch(async (error: unknown) => {
        if (!deferred) throw error;
        const message = error instanceof Error ? error.message : String(error);
        logEvent(message, "error");
        await notify("Orca Boop", message, "error");
        return panelState();
      })
      .finally(() => {
        pendingActions.delete(token);
        if (!disposed) emit();
      });
    pendingActions.set(token, key);
    try {
      return await Promise.race([
        running.then(() => panelState()),
        new Promise<PanelState>((resolve) => {
          timer = setTimeout(() => {
            deferred = true;
            resolve(panelState());
          }, 18_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function panelState(): PanelState {
    const quotaDeadline = quotaBatch ? undefined : dueQuotaAccounts()[0]?.at;
    const now = Date.now();
    const projected = rolloverQuotaAccounts(accounts, settings, now);
    const projectedByKey = new Map(projected.map((account) => [accountKey(account), account]));
    const liveKeys = new Set(accounts.map(accountKey));
    const journal = stealth.active ?? persisted.pendingStealthRestore;
    const rollover = new Map(
      [...new Set(projected.map((account) => account.provider))].map((provider) => [
        provider,
        computeRolloverPlan(provider, projected, settings, persisted.ledger, now),
      ]),
    );
    const state: PanelState = {
      accounts: displayAccounts.map(
        ({
          profileDir: _profileDir,
          workspaceAccountId: _workspaceAccountId,
          rolloverQueuedUntil: _cachedQueue,
          ...a
        }) => {
          const key = accountKey(a);
          const quota = projectedByKey.get(key);
          const record = persisted.ledger[key];
          const plan = rollover.get(a.provider);
          const entry = plan?.entries.get(key);
          const retryAt = stealth.retryAt(key);
          return {
            ...a,
            ...(journal && a.provider === "antigravity"
              ? { isActiveInOrca: a.accountId === journal.originAccountId }
              : {}),
            stealthRetryAt: retryAt,
            availableModels: models[a.provider]?.length ? models[a.provider] : a.availableModels,
            ...(liveKeys.has(key) || a.readError
              ? { rolloverEligible: !!quota && quota.rolloverEligible !== false }
              : {}),
            ...(quota && record
              ? {
                  rolloverLastBoopAt: record.lastBoopAt,
                  rolloverCycleBlocked:
                    record.recoveryAttemptedAt === record.lastBoopAt ||
                    (record.lastCycleKey === deriveCycleKey(quota, now) &&
                      !isRecoveryPending(record)),
                }
              : {}),
            ...(entry?.status === "queued" ? { rolloverQueuedUntil: entry.nextBoopAt } : {}),
          };
        },
      ),
      accountLoadError,
      refreshError,
      stealthRefreshingAccountKey: stealth.active
        ? accountKey({ provider: "antigravity", accountId: stealth.active.targetAccountId })
        : null,
      stealthRefreshStatus: stealth.status,
      ...(quotaDeadline === undefined ? {} : { nextQuotaRefreshAt: quotaDeadline }),
      ...(quotaBatch || backgroundRefresh || queuedForce ? { quotaRefreshing: true } : {}),
      ...(pendingActions.size ? { pendingAction: pendingActions.values().next().value } : {}),
      settings,
      uiViewState: persisted.uiViewState,
      activity: persisted.activity,
      models,
      osScheduled: persisted.osScheduled,
    };
    // The Orca panel bridge rejects even optional properties set to undefined.
    return JSON.parse(JSON.stringify(state));
  }

  function emit(): PanelState {
    const state = panelState();
    if (disposed) return state;
    orca.panels.post("boop.changed", state);
    const bar = formatStatusBar(accounts, settings, Date.now());
    void orca.host
      .call("statusBar.update", {
        id: "boop",
        text: bar.text,
        tone: bar.tone,
        tooltip: bar.tooltip,
      })
      .catch(() => undefined);
    return state;
  }

  type AccountRead = {
    id: number;
    startedAt: number;
    generation: number;
    force: boolean;
    list: ReturnType<typeof fetchOrcaAccountList>;
    readings: ReturnType<typeof readUsageReadings>;
    results: Promise<{ id: string; snaps?: AccountQuotaSnapshot[]; error?: string }[]>;
  };
  let accountRead: AccountRead | undefined;
  let appliedRead: AccountRead | undefined;
  let readSequence = 0;

  function getAccountRead(force = false, verifiedList?: Awaited<AccountRead["list"]>): AccountRead {
    if (
      !verifiedList &&
      accountRead?.generation === mutationGeneration &&
      (!force || accountRead.force)
    ) {
      return accountRead;
    }
    const timing = perfStart();
    const startedAt = Date.now();
    const list = verifiedList
      ? Promise.resolve(verifiedList)
      : fetchOrcaAccountList({ forceRefresh: force });
    const readings = readUsageReadings();
    const results = readAccounts(list, readings).finally(() => {
      perfEnd("worker.readAccounts", timing);
      if (accountRead === read) accountRead = undefined;
    });
    const read = {
      id: ++readSequence,
      startedAt,
      generation: mutationGeneration,
      force,
      list,
      readings,
      results,
    };
    accountRead = read;
    return read;
  }

  function readAccounts(list: AccountRead["list"], readings: AccountRead["readings"]) {
    return Promise.all(
      ADAPTERS.map(async (adapter) => {
        try {
          const snaps = await adapter.fetchAccounts({
            accountList: list,
            readings,
            availableModels: liveModels.get(adapter.id)?.models ?? [],
            persistQuota: adapter.id !== "antigravity" || !persisted.pendingStealthRestore,
          });
          return { id: adapter.id, snaps };
        } catch {
          return { id: adapter.id, error: `Orca accounts unavailable for ${adapter.displayName}` };
        }
      }),
    );
  }

  function queueCacheWrite(confirmedRemoval = false) {
    if (disposed || (!accounts.length && !confirmedRemoval)) return;
    cacheWrite = serializeCache(async () => {
      await savePanelCache(stateDir, createPanelSnapshot(panelState()), modelFetchedAt);
    }).catch(() => orca.log("Could not save the Bloopie panel cache"));
  }

  function replaceDisplayProvider(provider: string, live: Account[], unavailable: boolean) {
    const previous = displayAccounts.filter((a) => a.provider === provider);
    const display = (live.length ? live : previous).map((a) => {
      const last = previous.find((old) => old.accountId === a.accountId);
      if (
        !last ||
        (!unavailable &&
          !a.readError &&
          a.fiveHourRemainingPercent !== null &&
          a.weeklyRemainingPercent !== null)
      )
        return a;
      const oldFiveHour =
        last.lastKnownQuota?.fiveHour ??
        (last.fiveHourRemainingPercent === null
          ? undefined
          : {
              remainingPercent: last.fiveHourRemainingPercent,
              updatedAt: last.fetchedAt,
              resetsAt: last.fiveHourResetsAt ?? undefined,
            });
      const oldWeekly =
        last.lastKnownQuota?.weekly ??
        (last.weeklyRemainingPercent === null
          ? undefined
          : {
              remainingPercent: last.weeklyRemainingPercent,
              updatedAt: last.weeklyReadAt ?? last.fetchedAt,
              resetsAt: last.weeklyResetsAt ?? undefined,
            });
      const fiveHour = a.lastKnownQuota?.fiveHour ?? oldFiveHour;
      const weekly = a.lastKnownQuota?.weekly ?? oldWeekly;
      return {
        ...a,
        ...(unavailable ? { readError: "Quota refresh failed" } : {}),
        ...(fiveHour || weekly
          ? {
              lastKnownQuota: {
                poolLabel: a.lastKnownQuota?.poolLabel ?? last.lastKnownQuota?.poolLabel,
                fiveHour,
                weekly,
              },
            }
          : {}),
      };
    });
    displayAccounts = [...displayAccounts.filter((a) => a.provider !== provider), ...display];
  }

  async function updateAccounts(read: AccountRead, reconcile: boolean): Promise<void> {
    const [results, { data }] = await Promise.all([read.results, read.list]);
    if (disposed || mutating) return;
    if (read.generation !== mutationGeneration || read.id < (appliedRead?.id ?? 0)) {
      if (reconcile) await updateAccounts(getAccountRead(true), true);
      return;
    }
    const now = Date.now();
    const firstApply = appliedRead !== read;
    const collected = firstApply ? results.flatMap(({ snaps }) => snaps ?? []) : accounts;
    appliedRead = read;
    accounts = applyMetaAndLedger(collected, persisted, now, settings, reconcile);
    accountLoadAttempted = true;
    let failed = false;
    let removed = false;
    for (const { id, snaps, error } of results) {
      const live = accounts.filter((a) => a.provider === id);
      const entry = data?.providers[id];
      if (
        snaps &&
        !snaps.length &&
        entry &&
        !entry.accounts.length &&
        !entry.activeAccountId &&
        !entry.selectedAccountId
      ) {
        const retained = displayAccounts.filter((account) => account.provider !== id);
        removed ||= retained.length !== displayAccounts.length;
        displayAccounts = retained;
        continue;
      }
      const unavailable =
        !!error || (!snaps?.length && displayAccounts.some((a) => a.provider === id));
      failed ||= unavailable;
      replaceDisplayProvider(id, live, unavailable);
      if (error) {
        if (reconcile) logEvent(error, "error");
        else orca.log(error);
      }
    }
    accountLoadError = failed
      ? "Some Orca accounts could not be loaded. Try Refresh Quotas again."
      : undefined;
    if (firstApply || removed) queueCacheWrite(removed);
    if (!reconcile) return;

    persisted.isolatedAccounts = accounts
      .filter((a) => a.profileDir && !a.readError)
      .map(accountKey);
    persisted.lastCheckAt = now;
    scheduler.markChecked(now);
    updateSchedule();
  }

  let panelRefresh: Promise<PanelState> | undefined;
  let panelRead: AccountRead | undefined;

  function refreshPanel(read = getAccountRead()): Promise<PanelState> {
    if (panelRefresh && panelRead === read) return panelRefresh;
    const timing = perfStart();
    const request = updateAccounts(read, false)
      .then(() => (disposed ? panelState() : emit()))
      .finally(() => {
        perfEnd("worker.refreshPanel", timing);
        if (panelRefresh === request) panelRefresh = undefined;
      });
    panelRefresh = request;
    panelRead = read;
    return request;
  }

  function refreshModels(adapter: ProviderAdapter, operational = false): Promise<void> {
    const id = adapter.id;
    const prior = operational ? liveModels.get(id)?.at : modelFetchedAt[id];
    if (prior !== undefined && Date.now() - prior < MODEL_CATALOG_TTL_MS) return Promise.resolve();
    const existing = modelRequests.get(id);
    if (existing) return existing;
    const timing = perfStart();
    const metric = `cli.models.${id}` as PerfMetric;
    const request = adapter
      .listAvailableModels()
      .then(async (available) => {
        perfEnd(metric, timing, available.length ? "ok" : "miss");
        if (disposed || !available.length) return;
        const now = Date.now();
        liveModels.set(id, { models: available, at: now });
        models[id] = available;
        modelFetchedAt[id] = now;
        if (!appliedRead) await panelRefresh;
        await publishProviders([id]);
      })
      .catch(() => {
        perfEnd(metric, timing, "error");
      })
      .finally(() => modelRequests.delete(id));
    modelRequests.set(id, request);
    return request;
  }

  function loadModels() {
    for (const adapter of ADAPTERS) void refreshModels(adapter);
  }

  function dueQuotaAccounts() {
    const codexEmailCounts = new Map<string, number>();
    for (const account of accounts) {
      if (account.provider !== "codex" || !account.email) continue;
      const email = account.email.toLowerCase();
      codexEmailCounts.set(email, (codexEmailCounts.get(email) ?? 0) + 1);
    }
    return accounts
      .flatMap((account) => {
        const codexEmailCount = codexEmailCounts.get(account.email?.toLowerCase() ?? "") ?? 0;
        const probe =
          account.provider === "codex" && account.profileDir && account.email
            ? () => readCodexQuota({ ...account, requireWorkspaceMatch: codexEmailCount > 1 })
            : account.provider === "antigravity" &&
                !persisted.pendingStealthRestore &&
                account.isActiveInOrca &&
                account.email
              ? () => readAntigravityQuota(account)
              : null;
        if (!probe) return [];
        const key = accountKey(account);
        const attempt = quotaAttempts.get(key);
        return [{ account, key, probe, attempt, at: quotaRefreshAt(account, attempt) }];
      })
      .sort((a, b) => a.at - b.at);
  }

  function publishProviders(
    providers: Iterable<string>,
    refreshedKeys?: ReadonlySet<string>,
  ): Promise<void> {
    return serializePublish(async () => {
      const read = appliedRead;
      if (disposed || mutating || !read || read.generation !== mutationGeneration) return;
      const targets = new Set(providers);
      const updates = await Promise.all(
        ADAPTERS.filter(({ id }) => targets.has(id) && accounts.some((a) => a.provider === id)).map(
          async (adapter) => {
            const snaps = await adapter
              .fetchAccounts({
                accountList: read.list,
                readings: read.readings,
                availableModels: liveModels.get(adapter.id)?.models ?? [],
                persistQuota: false,
              })
              .catch(() => []);
            return { id: adapter.id, snaps };
          },
        ),
      );
      if (disposed || appliedRead !== read || read.generation !== mutationGeneration) return;
      for (const { id, snaps } of updates) {
        if (!snaps.length) continue;
        const previous = new Map(
          accounts.filter((a) => a.provider === id).map((a) => [accountKey(a), a]),
        );
        const live = applyMetaAndLedger(snaps, persisted, Date.now(), settings, false).map(
          (account) => {
            const key = accountKey(account);
            return refreshedKeys?.has(key)
              ? account
              : {
                  ...account,
                  fetchedAt: previous.get(key)?.fetchedAt ?? account.fetchedAt,
                };
          },
        );
        accounts = [...accounts.filter((a) => a.provider !== id), ...live];
        replaceDisplayProvider(id, live, false);
      }
      queueCacheWrite();
      emit();
    });
  }

  const queuedQuotaKeys = new Set<string>();
  let queuedSwitchKey: string | undefined;

  function drainQuotaKeys() {
    if (disposed || mutating || stealthRequest || quotaBatch || backgroundRefresh) return;
    const pending = [...queuedQuotaKeys];
    const switched = queuedSwitchKey;
    queuedQuotaKeys.clear();
    queuedSwitchKey = undefined;
    if (pending.length) void startQuotaRefresh("passive", pending, switched);
  }

  type ActiveQuotaRead = {
    account: Account;
    generation: number;
    timing: number | undefined;
    result: ReturnType<typeof readAntigravityQuota>;
  };

  async function startQuotaRefresh(
    mode: QuotaRefreshMode,
    keys: string[] = [],
    switchedKey?: string,
    activeRead?: ActiveQuotaRead,
  ): Promise<void> {
    if (disposed || mutating) return;
    if (quotaBatch || (keys.length && backgroundRefresh)) {
      for (const key of keys) queuedQuotaKeys.add(key);
      if (switchedKey) queuedSwitchKey = switchedKey;
      return quotaBatch;
    }
    const candidates = dueQuotaAccounts();
    const due = keys.length
      ? candidates.filter(({ key }) => keys.includes(key))
      : selectQuotaProbeCandidates(candidates, mode);
    if (
      activeRead &&
      (activeRead.generation !== mutationGeneration ||
        !due.some(
          ({ account }) =>
            accountKey(account) === accountKey(activeRead.account) &&
            account.email === activeRead.account.email &&
            account.isActiveInOrca,
        ))
    ) {
      await activeRead.result;
      if (disposed || mutating) return;
      return startQuotaRefresh(mode, keys, switchedKey);
    }
    if (!due.length) return;
    const batchStart = perfStart();
    const generation = mutationGeneration;
    const valid = () =>
      !disposed &&
      !mutating &&
      generation === mutationGeneration &&
      (mode !== "keep-warm" ||
        isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd));
    const dirty = new Set<string>();
    const refreshed = new Set<string>();
    // The quota store shares one disk lock across providers.
    const saveProbe = createSerializer();
    let incomplete = false;
    refreshError = undefined;
    let foundSwitchedWeekly = false;
    const flush = async () => {
      clearTimeout(quotaEmitTimer);
      quotaEmitTimer = undefined;
      if (!dirty.size || !valid()) return;
      const providers = [...dirty];
      dirty.clear();
      await publishProviders(providers, refreshed);
    };
    quotaBatch = Promise.resolve()
      .then(() =>
        runQuotaProbePool(due, {
          concurrency: 4,
          isStopped: () => !valid(),
          async run({ account, key, probe }) {
            const matched =
              activeRead && key === accountKey(activeRead.account) ? activeRead : undefined;
            const timing = matched ? matched.timing : perfStart();
            let foundWeekly = false;
            try {
              const windows = await (matched?.result ?? probe());
              if (!valid() || !windows || !Object.keys(windows).length) {
                incomplete = true;
                perfEnd(
                  account.provider === "codex" ? "quota.codex" : "quota.antigravity",
                  timing,
                  "miss",
                );
                return false;
              }
              const saved = await saveProbe(async () => {
                if (!valid()) return false;
                await saveQuotaProbe(account, windows, stateDir);
                return true;
              });
              if (!saved) return false;
              foundWeekly = Object.entries(windows).some(
                ([name, [, , reset]]) =>
                  name.endsWith("weekly") && (reset === null || reset * 1000 > Date.now()),
              );
              if (key === switchedKey) foundSwitchedWeekly = foundWeekly;
              incomplete ||=
                !foundWeekly ||
                !Object.keys(windows).some((name) => name === "session" || name.endsWith("-5h"));
              perfEnd(account.provider === "codex" ? "quota.codex" : "quota.antigravity", timing);
              return true;
            } catch (err) {
              perfEnd(
                account.provider === "codex" ? "quota.codex" : "quota.antigravity",
                timing,
                "error",
              );
              throw err;
            } finally {
              if (valid())
                quotaAttempts.set(
                  key,
                  quotaAttemptAfter(Date.now(), foundWeekly, quotaAttempts.get(key)),
                );
            }
          },
          async onSuccess({ account, key }) {
            refreshed.add(key);
            dirty.add(account.provider);
            if (account.isActiveInOrca) {
              dirty.delete(account.provider);
              await publishProviders([account.provider], refreshed);
              perfEnd("quota.activeVisible", batchStart);
            } else {
              quotaEmitTimer ??= setTimeout(() => {
                void flush().catch(() => orca.log("Could not update the quota panel"));
              }, 200);
            }
          },
          onError({ account }) {
            incomplete = true;
            orca.log(`Could not refresh ${account.provider} quota; keeping the last reading`);
          },
        }),
      )
      .then(async () => {
        await flush();
        if (incomplete && valid()) {
          refreshError =
            "Some quota readings could not be refreshed. Showing the last available readings.";
        }
        if (switchedKey && valid() && !foundSwitchedWeekly) {
          await notify(
            "Bloopie",
            "Switched accounts, but weekly quota could not be verified.",
            "warning",
          );
        }
      })
      .catch(() => {
        if (valid()) refreshError = "Could not update quotas. Showing the last available readings.";
        orca.log("Could not update the quota panel after reading provider quotas");
      })
      .finally(() => {
        perfEnd("quota.batch", batchStart);
        quotaBatch = undefined;
        if (disposed) return;
        drainQuotaKeys();
        emit();
      });
    return quotaBatch;
  }

  function refreshFromPanel(mode: QuotaRefreshMode = "force"): Promise<PanelState> {
    if (disposed) return Promise.resolve(panelState());
    if (stealthRequest) {
      return mode === "force" ? stealthRequest.then(() => refreshFromPanel(mode)) : stealthRequest;
    }
    if (mode === "keep-warm") {
      if (transactions || quotaBatch || panelRefresh || backgroundRefresh || queuedForce) {
        return Promise.resolve(panelState());
      }
      const candidates = accounts.map((account) => ({
        account,
        attempt: quotaAttempts.get(accountKey(account)),
      }));
      if (candidates.length && !selectQuotaProbeCandidates(candidates, mode).length) {
        return Promise.resolve(panelState());
      }
    }
    if (backgroundRefresh) {
      if (mode !== "force" || backgroundRefresh.mode === "force") return backgroundRefresh.request;
      queuedForce ??= backgroundRefresh.request
        .catch(() => undefined)
        .then(() => {
          queuedForce = undefined;
          return refreshFromPanel("force");
        });
      return queuedForce;
    }
    if (mode === "passive" && !shouldRevalidateQuota(accounts)) {
      loadModels();
      return Promise.resolve(panelState());
    }
    const request = Promise.resolve()
      .then(async () => {
        if (quotaBatch) await quotaBatch;
        if (mutating) await serialize(async () => {});
        if (disposed) return;
        const trusted = appliedRead;
        const active =
          mode === "force" &&
          !transactions &&
          !persisted.pendingStealthRestore &&
          trusted?.generation === mutationGeneration &&
          Date.now() - trusted.startedAt < DEFAULT_LIST_CACHE_TTL_MS
            ? accounts.find((a) => a.provider === "antigravity" && a.isActiveInOrca && a.email)
            : undefined;
        // Start the verified active read while the forced list loads. Match it again before saving.
        const activeRead = active
          ? {
              account: active,
              generation: mutationGeneration,
              timing: perfStart(),
              result: readAntigravityQuota(active).catch(() => null),
            }
          : undefined;
        let read = getAccountRead(mode === "force");
        await refreshPanel(read);
        if (!disposed && read.generation !== mutationGeneration) {
          if (mutating) await serialize(async () => {});
          if (disposed) return;
          read = getAccountRead(mode === "force");
          await refreshPanel(read);
        }
        if (
          read.generation !== mutationGeneration ||
          disposed ||
          (mode === "force" && (!appliedRead?.force || appliedRead.id < read.id))
        ) {
          await activeRead?.result;
          return;
        }
        await startQuotaRefresh(mode, [], undefined, activeRead);
        if (!disposed && mode !== "keep-warm") loadModels();
      })
      .finally(() => {
        backgroundRefresh = undefined;
        if (!disposed) {
          drainQuotaKeys();
          emit();
        }
      })
      .then(panelState);
    refreshError = undefined;
    backgroundRefresh = { mode, request };
    return request;
  }

  function fetchAllLocked(read = getAccountRead()): Promise<void> {
    return updateAccounts(read, true);
  }

  async function mutateProvider<T>(mutate: () => Promise<T>): Promise<T> {
    if (disposed) throw new Error("Bloopie worker has stopped");
    mutating = true;
    mutationGeneration++;
    invalidateAccountList();
    try {
      return await mutate();
    } finally {
      mutationGeneration++;
      invalidateAccountList();
      mutating = false;
    }
  }

  async function runAutoSwitchLocked(): Promise<void> {
    if (disposed || !settings.autoSwitchEnabled || persisted.pendingStealthRestore) return;
    const epoch = stealthEpoch;
    const now = Date.now();
    const providers = [...new Set(accounts.map((a) => a.provider))];
    for (const provider of providers) {
      const adapter = adapterMap.get(provider);
      if (!adapter) continue;
      const configured = settings.providerModels[provider];
      if (provider === "antigravity" && configured && configured !== "auto-lightest") {
        await refreshModels(adapter, true);
      }
      const selection = selectForAutoSwitch(accounts, provider, settings, now, (keys) =>
        startQuotaRefresh("passive", keys),
      );
      if (!selection.best || selection.active?.accountId === selection.best.accountId) continue;
      const providerActive = await detectActive(provider);
      const decision = evaluateAutoSwitch(
        { provider, accounts, settings, now, providerActive },
        selection,
      );
      if (disposed || epoch !== stealthEpoch) return;
      if (!decision.shouldSwitch || !decision.to) continue;
      const { accountId } = decision.to;
      const res = await mutateProvider(() => switchAccount(adapter, accountId));
      await fetchAllLocked(getAccountRead(true));
      if (
        res.ok &&
        accounts.some(
          (a) =>
            a.provider === provider && a.isActiveInOrca && a.accountId === decision.to?.accountId,
        )
      ) {
        const msg = `Auto-switched ${provider} to ${decision.to.label} (${decision.reason})`;
        logEvent(msg, "info");
        await notify("Bloopie · Account Switched", msg, "info");
      } else {
        const msg = `Auto-switch failed for ${provider}: ${res.error ?? "unknown error"}`;
        logEvent(msg, "error");
        await notify("Bloopie · Switch Failed", msg, "error");
      }
    }
  }

  async function boopAccountLocked(
    target: Account,
    force: boolean,
    automatic = false,
    bypassRollover = false,
    onRolloverQueued?: () => void,
  ): Promise<"booped" | "skipped" | "failed"> {
    if (target.provider === "antigravity" && persisted.pendingStealthRestore) return "skipped";
    const adapter = adapterMap.get(target.provider);
    if (!adapter || !(await adapter.isInstalled())) return "skipped";
    await refreshModels(adapter, true);
    const latest = accounts.find((account) => accountKey(account) === accountKey(target));
    if (!latest) return "skipped";

    return evaluateAndBoopAccount(
      {
        ...latest,
        availableModels: liveModels.get(adapter.id)?.models ?? latest.availableModels,
      },
      {
        adapter: {
          ...adapter,
          sendBoop: (account, options) => mutateProvider(() => adapter.sendBoop(account, options)),
        },
        accounts,
        settings,
        state: persisted,
        stateDir,
        force,
        bypassRollover,
        onRolloverQueued,
        log: logEvent,
        automatic,
        providerActive:
          adapter.supportsIsolatedProfile() && latest.profileDir
            ? await detectActive(latest.provider)
            : undefined,
      },
    );
  }

  function transaction<T>(fn: () => Promise<T>) {
    transactions++;
    return serialize(() =>
      withDiskLock(stateDir, async () => {
        if (disposed) throw new Error("Bloopie worker has stopped");
        persisted = await loadDiskState(stateDir, persisted);
        return fn();
      }),
    ).finally(() => {
      transactions--;
    });
  }

  let selectionRead: Awaited<AccountRead["list"]> | undefined;
  let selectionId: string | null = null;
  function verifiedStealthIdentity(
    account: Pick<Account, "accountId" | "email" | "isActiveInOrca">,
  ) {
    return (
      !!selectionRead?.rawJson && verifyActiveAntigravityIdentity(selectionRead.rawJson, account)
    );
  }

  const stealth = new StealthRefreshCoordinator({
    ...stealthTiming,
    now: () => Date.now(),
    detectActive: () => detectActive("antigravity"),
    async getActiveAccountId() {
      selectionRead = await fetchOrcaAccountList({ independent: true });
      const { data } = selectionRead;
      const provider = data?.providers.antigravity;
      const active = provider?.accounts.find(({ id }) => id === provider.activeAccountId);
      if (
        active &&
        verifiedStealthIdentity({
          accountId: active.id,
          email: active.email,
          isActiveInOrca: true,
        })
      ) {
        selectionId = active.id;
      } else {
        // A signed-out target still needs restoring when Orca confirms it is selected.
        const target = persisted.pendingStealthRestore?.targetAccountId;
        selectionId =
          target &&
          provider &&
          (provider.selectedAccountId ?? provider.activeAccountId) === target &&
          (!provider.activeAccountId || provider.activeAccountId === target)
            ? target
            : null;
      }
      return selectionId;
    },
    async selectAccount(id) {
      if (!isSafeAccountId(id)) return { ok: false };
      const result = await runCli("orca", [
        "account",
        "select",
        "--agent",
        "antigravity",
        "--account",
        id,
      ]);
      invalidateAccountList();
      return result;
    },
    getAccounts: () => accounts,
    getSettings: () => settings,
    getState: () => persisted,
    persist,
    async refreshQuota(account, stillCurrent, signal) {
      const before = selectionRead;
      const windows = await readAntigravityQuota(account, {
        readUsage: () =>
          withTempCwd(async (cwd) => {
            const result = await runCli("agy", ["usage", "--json"], { cwd, signal });
            if (
              isSensitiveFailure(result.error ?? result.stdout) &&
              (!result.ok || !parseAntigravityUsageJson(result.stdout))
            )
              throw new Error("Antigravity rate limit or authentication challenge");
            return result;
          }),
        signal,
        fetchAccountList: (options) =>
          !options?.forceRefresh && before
            ? Promise.resolve(before)
            : fetchOrcaAccountList(options),
      });
      if (
        !(await stillCurrent()) ||
        !windows ||
        signal.aborted ||
        !verifiedStealthIdentity(account)
      )
        return null;
      const data = selectionRead?.data;
      if (!data) return null;
      const reading = buildProviderSnapshots({
        provider: "antigravity",
        listResult: { providers: data.providers, rateLimits: {} },
        readings: {
          version: 1,
          series: Object.fromEntries(
            Object.entries(windows).map(([name, point]) => [
              `local|antigravity|${account.accountId}|${name}`,
              { points: [point] },
            ]),
          ),
        },
        availableModels: liveModels.get("antigravity")?.models ?? account.availableModels,
        resolveProfileDir: () => undefined,
        buildModelPools: ({ matchingRateLimit, lookupFallback, availableModels }) =>
          parseAntigravityPools(matchingRateLimit, lookupFallback, availableModels),
      }).find((snapshot) => snapshot.accountId === account.accountId);
      if (!reading || reading.readError) return null;
      await saveQuotaProbe(account, windows, stateDir);
      const [fresh] = applyMetaAndLedger([reading], persisted, Date.now(), settings, false);
      if (!fresh) return null;
      const key = accountKey(fresh);
      accounts = accounts.map((entry) =>
        accountKey(entry) === key ? { ...fresh, isActiveInOrca: false } : entry,
      );
      replaceDisplayProvider(
        "antigravity",
        accounts.filter((entry) => entry.provider === "antigravity"),
        false,
      );
      emit();
      return fresh;
    },
    async sendBoop(account, options) {
      if (verifiedStealthIdentity(account)) return antigravity.sendBoop(account, options);
      return {
        provider: account.provider,
        accountId: account.accountId,
        status: "skipped",
        reason: "no_verified_profile",
        executedAt: new Date().toISOString(),
        durationMs: 0,
      };
    },
    onChange: () => {
      if (!disposed) emit();
    },
  });

  let nextAutoSweepAt = stealth.nextAutoSweepAt();
  function replaceSettings(next: Settings) {
    const changed =
      settings.antigravityStealthRefreshIntervalMinutes !==
      next.antigravityStealthRefreshIntervalMinutes;
    settings = next;
    if (changed) nextAutoSweepAt = stealth.nextAutoSweepAt();
  }

  function cancelStealth(): void {
    stealthEpoch++;
    stealth.cancel();
  }

  function canSweepBackups(): boolean {
    return accounts.filter((account) => account.provider === "antigravity").length > 1;
  }

  function runStealth(mode: "auto" | "manual"): Promise<PanelState> {
    if (stealthRequest) return stealthRequest;
    const epoch = stealthEpoch;
    const request = Promise.resolve()
      .then(async () => {
        await Promise.allSettled([panelRefresh, quotaBatch, backgroundRefresh]);
        if (disposed || epoch !== stealthEpoch) return panelState();
        return transaction(async () => {
          await quotaBatch;
          if (epoch !== stealthEpoch) return panelState();
          selectionRead = undefined;
          selectionId = null;
          const result = await mutateProvider(() => stealth.run(mode));
          if (disposed) return panelState();
          if (!persisted.pendingStealthRestore) {
            const verifiedList = selectionId && selectionRead;
            const unchangedList =
              !selectionRead && appliedRead ? await appliedRead.list : undefined;
            const list = verifiedList || unchangedList;
            if (list) await updateAccounts(getAccountRead(true, list), false);
          }
          if (result.allowAutoSwitch && result.refreshed && epoch === stealthEpoch) {
            await runAutoSwitchLocked();
            await persist();
          }
          queueCacheWrite();
          updateSchedule();
          return emit();
        });
      })
      .catch((error) => {
        orca.log(`Could not complete Antigravity refresh: ${String(error)}`);
        return panelState();
      })
      .finally(() => {
        stealthRequest = undefined;
        drainQuotaKeys();
      });
    stealthRequest = request;
    return request;
  }

  async function observeStealthIdle(agentEvent = false): Promise<void> {
    if (disposed) return;
    const backups = canSweepBackups();
    let idle = backups && (await stealth.sampleIdle());
    // An event can arrive during a sample that began before the event.
    if (backups && agentEvent && !disposed) idle = await stealth.sampleIdle();
    // A slow usage or Boop command must also yield to an external account switch.
    const target = stealth.probing;
    if (idle && target && !disposed) {
      const { rawJson } = await fetchOrcaAccountList({ independent: true });
      if (
        target === stealth.probing &&
        (!rawJson || !verifyActiveAntigravityIdentity(rawJson, target))
      )
        cancelStealth();
    }
    if (disposed) return;
    const now = Date.now();
    if (
      !stealthRequest &&
      !transactions &&
      !mutating &&
      !quotaBatch &&
      !backgroundRefresh &&
      now >= nextAutoSweepAt &&
      (persisted.pendingStealthRestore ||
        (idle &&
          settings.antigravityStealthRefreshEnabled &&
          isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd)))
    ) {
      nextAutoSweepAt = stealth.nextAutoSweepAt();
      await runStealth("auto");
    }
  }

  function refreshAllAntigravity(): Promise<PanelState> {
    if (pendingActions.has("refreshAllAntigravity")) return Promise.resolve(panelState());
    cancelStealth();
    const epoch = stealthEpoch;
    return panelOperation("refreshAllAntigravity", async () => {
      await stealthRequest;
      if (disposed || epoch !== stealthEpoch) return panelState();
      return runStealth("manual");
    });
  }

  function refreshAll(
    automatic: boolean,
    inHours: boolean,
    manualBatch?: { bypassRollover: boolean; reportQueued?: (count: number) => void },
    initialRead?: AccountRead,
    allowAutoSwitch = true,
  ): Promise<PanelState> {
    const epoch = stealthEpoch;
    return transaction(async () => {
      await fetchAllLocked(initialRead);
      if (disposed) return panelState();
      if (manualBatch || (automatic && settings.autoBoopEnabled && inHours)) {
        const batchSize = accounts.length;
        let booped = 0,
          failed = 0,
          queued = 0;
        for (const account of accounts) {
          if (!manualBatch && scheduler.awaitingVerification(accountKey(account))) continue;
          if (
            !manualBatch &&
            (!settings.autoBoopEnabled ||
              !isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd))
          )
            break;
          const result = await boopAccountLocked(
            account,
            false,
            !manualBatch,
            manualBatch?.bypassRollover,
            () => queued++,
          );
          if (result === "booped") booped++;
          if (result === "failed") failed++;
        }
        if (booped || failed) await fetchAllLocked(getAccountRead(true));
        if (manualBatch || booped || failed) {
          const summary = `Boop batch: ${booped} booped, ${batchSize - booped - failed - queued} skipped, ${failed} failed${queued ? `, ${queued} queued by Rollover` : ""}`;
          const level = failed ? "error" : "info";
          logEvent(summary, level);
          await notify("Bloopie", summary, level);
        }
        manualBatch?.reportQueued?.(queued);
      }
      if (!manualBatch && allowAutoSwitch && epoch === stealthEpoch) await runAutoSwitchLocked();
      await persist();
      return emit();
    });
  }

  async function boopOne(key: string, force: boolean): Promise<PanelState> {
    return transaction(async () => {
      await fetchAllLocked();
      const target = accounts.find((a) => accountKey(a) === key);
      if (!target) throw new Error(`Account not found: ${key}`);
      const status = await boopAccountLocked(target, force, false, true);
      const reason = persisted.activity.at(-1)?.message;
      if (status !== "skipped") await fetchAllLocked(getAccountRead(true));
      await persist();
      emit();
      if (status === "failed") {
        await notify("Bloopie · Failed", `Failed to boop ${key}`, "error");
      }
      if (status !== "booped") throw new Error(reason ?? "Boop skipped");
      return panelState();
    });
  }

  async function switchOne(key: string): Promise<PanelState> {
    return transaction(async () => {
      await fetchAllLocked(getAccountRead(true));
      const target = accounts.find((a) => accountKey(a) === key);
      if (!target) throw new Error(`Account not found: ${key}`);
      const adapter = adapterMap.get(target.provider);
      if (!adapter) throw new Error(`Unknown provider: ${target.provider}`);
      const res = await mutateProvider(() => switchAccount(adapter, target.accountId));
      if (!res.ok) {
        const msg = `Switch failed for ${key}: ${res.error ?? "unknown error"}`;
        logEvent(msg, "error");
        await notify("Bloopie · Switch Failed", msg, "error");
        await persist();
        emit();
        throw new Error(msg);
      }
      await fetchAllLocked(getAccountRead(true));
      if (!accounts.some((a) => accountKey(a) === key && a.isActiveInOrca)) {
        const message = "Orca did not confirm the selected account. Refresh quotas to check.";
        logEvent(message, "error");
        await persist();
        emit();
        await notify("Bloopie", message, "error");
        throw new Error(message);
      }
      if (target.provider === "antigravity") delete persisted.pendingStealthRestore;
      const msg = `Switched ${target.provider} to ${target.label}`;
      void refreshModels(adapter);
      startQuotaRefresh("force", [key], key);
      logEvent(msg, "info");
      await notify("Bloopie · Switched", msg, "info");
      await persist();
      return emit();
    });
  }

  async function applySettingsPatch(patch: Partial<Settings>): Promise<PanelState> {
    return serialize(async () => {
      const merged = parseSettings({ ...settings, ...patch });
      for (const key of Object.keys(patch) as (keyof Settings)[]) {
        if (
          Object.hasOwn(merged, key) &&
          JSON.stringify(settings[key]) !== JSON.stringify(merged[key])
        ) {
          await orca.settings.set(key, toHostSettingValue(key, merged[key]));
        }
      }
      replaceSettings(merged);
      await saveDiskSettings(settings, stateDir);
      updateSchedule();
      return emit();
    });
  }

  async function handleDue(
    target: ResetTarget,
    context: { isRetry: boolean; inActiveHours: boolean },
  ): Promise<DueOutcome> {
    if (!settings.autoBoopEnabled || !context.inActiveHours) return "deferred";
    return transaction(async () => {
      await fetchAllLocked();
      const account = accounts.find((a) => accountKey(a) === target.key);
      if (!account) return "done";
      if (
        !settings.autoBoopEnabled ||
        !isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd)
      )
        return "deferred";
      const status = await boopAccountLocked(account, false, true);
      if (status !== "skipped") await fetchAllLocked(getAccountRead(true));
      if (status === "booped") {
        await persist();
        emit();
        await notify("Bloopie", `Dynamic boop fired for ${account.label}`, "info");
        return "done";
      }
      await persist();
      emit();
      if (status === "failed") await notify("Bloopie", `Boop failed for ${account.label}`, "error");
      const stillOldReset =
        !!account.readError ||
        account.fiveHourResetsAt === target.targetIso ||
        account.weeklyResetsAt === target.targetIso;
      return stillOldReset && !context.isRetry ? "retry" : "done";
    });
  }

  const scheduler = new DynamicScheduler(
    settings,
    {
      onDue: (target, context) =>
        handleDue(target, context).catch((error) => {
          orca.log(String(error));
          return "deferred" as const;
        }),
      onPoll: async (ctx) => {
        await refreshAll(true, ctx.inActiveHours).catch((error) => orca.log(String(error)));
      },
      onKeepWarm: async () => {
        await refreshFromPanel("keep-warm");
      },
      isKeepWarmBusy: () =>
        !!(transactions || panelRefresh || quotaBatch || backgroundRefresh || queuedForce),
    },
    persisted.lastCheckAt || Date.now(),
  );

  function updateSchedule() {
    scheduler.update(
      settings,
      rolloverQuotaAccounts(accounts, settings, Date.now()),
      persisted.ledger,
    );
  }

  function schedule(enabled: boolean, wake = false) {
    return transaction(async () => {
      if (typeof enabled !== "boolean" || typeof wake !== "boolean")
        throw new Error("Invalid schedule");
      const result = await syncOsSchedule({
        enabled,
        wake,
        intervalMinutes: settings.pollIntervalMinutes,
        scriptPath: resolveCliBoopPath(),
        logPath: path.join(stateDir, "cli-boop.log"),
        stateDir,
      });
      const message = result.ok
        ? enabled
          ? "OS scheduler synced"
          : "OS scheduler removed"
        : `OS scheduler sync failed: ${result.error}`;
      if (result.ok) persisted.osScheduled = enabled;
      logEvent(message, result.ok ? "info" : "error");
      await persist();
      emit();
      await notify("Bloopie", message, result.ok ? "info" : "error");
      if (!result.ok) throw new Error(message);
      return panelState();
    });
  }

  activeCleanup = async () => {
    disposed = true;
    cancelStealth();
    scheduler.stop();
    clearInterval(stealthTimer);
    clearTimeout(quotaEmitTimer);
    for (const d of disposables) d.dispose();
    disposables.length = 0;
    await stealthRequest;
    await cacheWrite;
  };

  const startupJournal = persisted.pendingStealthRestore;
  if (startupJournal) {
    stealthRequest = transaction(async () => {
      await mutateProvider(() => stealth.recover());
      return panelState();
    }).finally(() => {
      stealthRequest = undefined;
    });
    await stealthRequest.catch((error) =>
      orca.log(`Could not recover Antigravity selection: ${String(error)}`),
    );
  }
  if (disposed) return;
  const allowStartupAutoSwitch = !startupJournal || selectionId === startupJournal.originAccountId;

  disposables.push(
    orca.settings.onDidChange(() => {
      cancelStealth();
      void serialize(async () => {
        replaceSettings(await readHostSettings());
        await saveDiskSettings(settings, stateDir);
        updateSchedule();
        emit();
      }).catch((error) => orca.log(String(error)));
    }),
    orca.events.on("agent.status.changed", () => {
      void observeStealthIdle(true).catch((error) => orca.log(String(error)));
      void scheduler.onWakeEvent();
    }),
    orca.events.on("workspace.changed", () => {
      void scheduler.onWakeEvent();
    }),
    orca.panels.handle("boop.action", async (action: Action): Promise<PanelState> => {
      switch (action.type) {
        case "state": {
          const timing = perfStart();
          const state =
            accountLoadAttempted || displayAccounts.length || stealthRequest
              ? panelState()
              : await (panelRefresh ?? refreshPanel());
          perfEnd("worker.state", timing);
          return state;
        }
        case "refresh":
          if (action.force === true) cancelStealth();
          void refreshFromPanel(action.force === true ? "force" : "passive").catch(() => {
            orca.log("Could not refresh Bloopie quotas");
          });
          return panelState();
        case "refreshAllAntigravity":
          return refreshAllAntigravity();
        case "boopAll":
          cancelStealth();
          return panelOperation("boopAll", () =>
            refreshAll(false, true, { bypassRollover: action.bypassRollover === true }),
          );
        case "boop":
          cancelStealth();
          return panelOperation(`boop:${action.key}`, () =>
            boopOne(action.key, action.force === true),
          );
        case "switch":
          cancelStealth();
          return panelOperation(`switch:${action.key}`, () => switchOne(action.key));
        case "meta": {
          cancelStealth();
          return panelOperation(
            `meta:${action.key}`,
            () =>
              transaction(async () => {
                if (!accounts.some((a) => accountKey(a) === action.key)) await fetchAllLocked();
                if (!accounts.some((a) => accountKey(a) === action.key))
                  throw new Error("Unknown account");
                const prev = persisted.meta[action.key] ?? {
                  isShared: false,
                  excludedFromAutoBoop: false,
                };
                persisted.meta[action.key] = {
                  isShared:
                    typeof action.patch.isShared === "boolean"
                      ? action.patch.isShared
                      : prev.isShared,
                  excludedFromAutoBoop:
                    typeof action.patch.excludedFromAutoBoop === "boolean"
                      ? action.patch.excludedFromAutoBoop
                      : prev.excludedFromAutoBoop,
                  ...(typeof action.patch.customNote === "string"
                    ? { customNote: action.patch.customNote }
                    : prev.customNote !== undefined
                      ? { customNote: prev.customNote }
                      : {}),
                };
                accounts = applyMetaAndLedger(accounts, persisted, Date.now(), settings);
                displayAccounts = displayAccounts.map((account) =>
                  accountKey(account) === action.key
                    ? { ...account, ...persisted.meta[action.key] }
                    : account,
                );
                queueCacheWrite();
                updateSchedule();
                await persist();
                return emit();
              }),
            false,
          );
        }
        case "settings":
          cancelStealth();
          return panelOperation("settings", () => applySettingsPatch(action.patch), false);
        case "view": {
          return panelOperation(
            "view",
            () =>
              transaction(async () => {
                persisted.uiViewState = sanitizeViewState(action.view);
                await persist();
                queueCacheWrite();
                return emit();
              }),
            false,
          );
        }
        case "schedule":
          return panelOperation("schedule", () => schedule(action.enabled, action.wake), false);
        default:
          throw new Error("Unknown action");
      }
    }),
    orca.commands.register("boop.boopAll", async () => {
      cancelStealth();
      let queued = 0;
      await refreshAll(false, true, {
        bypassRollover: false,
        reportQueued: (count) => {
          queued = count;
        },
      });
      return `Bloopie: finished booping eligible idle accounts${queued ? `, ${queued} queued by Rollover` : ""}`;
    }),
    orca.commands.register("boop.switchRecommended", async () => {
      cancelStealth();
      await stealthRequest;
      if (disposed) return "Bloopie: worker stopped";
      await refreshPanel(getAccountRead(true));
      const view = explore(accounts, persisted.uiViewState, settings, Date.now());
      if (!view.best) return "Bloopie: no eligible recommended account";
      await switchOne(accountKey(view.best));
      return `Bloopie: switched to ${view.best.label}`;
    }),
    orca.commands.register("boop.refresh", async () => {
      cancelStealth();
      await refreshFromPanel();
      if (accountLoadError) return accountLoadError;
      return `Bloopie: refreshed ${accounts.length} account(s)`;
    }),
    orca.commands.register("boop.toggleAuto", async () => {
      cancelStealth();
      const next = !settings.autoBoopEnabled;
      await applySettingsPatch({ autoBoopEnabled: next });
      return `Bloopie: auto-boop ${next ? "enabled" : "disabled"}`;
    }),
    orca.commands.register("boop.syncOsSchedule", async () => {
      await schedule(true);
      return "Bloopie: OS scheduler synced";
    }),
    orca.commands.register("boop.open", async () => {
      const result = await runCli(
        "orca",
        ["plugin", "open", "alifadwitiyap.boop", "--panel", "boop", "--json"],
        { timeoutMs: 10_000 },
      );
      if (!result.ok) throw new Error(result.error);
      return "Bloopie: panel opened";
    }),
  );

  updateSchedule();
  const initialRead = getAccountRead(
    false,
    selectionId && selectionRead ? selectionRead : undefined,
  );
  void refreshPanel(initialRead)
    .then(() => {
      if (!disposed && !backgroundRefresh) loadModels();
      return observeStealthIdle();
    })
    .catch((error) => orca.log(String(error)));
  stealthTimer = setInterval(() => {
    void observeStealthIdle().catch((error) => orca.log(String(error)));
  }, STEALTH_IDLE_SAMPLE_INTERVAL_MS);
  stealthTimer.unref?.();
  void refreshAll(
    true,
    isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd),
    undefined,
    initialRead,
    allowStartupAutoSwitch,
  ).catch((error) => orca.log(String(error)));
}

export async function deactivate(): Promise<void> {
  const cleanup = activeCleanup;
  activeCleanup = null;
  await cleanup?.();
}
