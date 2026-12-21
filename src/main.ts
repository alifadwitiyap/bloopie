import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Disposable, JsonValue, OrcaWorkerApi } from "orca/worker";
import { boopQuota, explore } from "./core/explore";
import { isWithinActiveHours } from "./core/guard";
import { isOsScheduleEnabled, syncOsSchedule } from "./core/os-scheduler";
import { type QuotaAttempt, quotaAttemptAfter, quotaRefreshAt } from "./core/quota-refresh";
import { applyMetaAndLedger, evaluateAndBoopAccount } from "./core/runner-core";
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
import { detectProviderActive, evaluateAutoSwitch, switchAccount } from "./core/switcher";
import { antigravity, readAntigravityQuota } from "./providers/antigravity";
import { claude } from "./providers/claude";
import { codex, readCodexQuota } from "./providers/codex";
import { readUsageReadings, runCli, saveQuotaProbe } from "./providers/orca-accounts";
import type { AccountQuotaSnapshot, ProviderAdapter } from "./providers/types";
import { type Account, type Action, accountKey, type PanelState } from "./shared/protocol";
import { defaults, parseSettings, type Settings } from "./shared/settings";

const ADAPTERS: readonly ProviderAdapter[] = [antigravity, claude, codex];
const adapterMap = new Map<string, ProviderAdapter>(ADAPTERS.map((a) => [a.id, a]));

let activeCleanup: (() => void) | null = null;

function resolveCliBoopPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "cli-boop.mjs");
}

function toHostSettingValue(key: keyof Settings, value: Settings[keyof Settings]): JsonValue {
  if (key === "providerModels" || key === "providerCustomArgs") {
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
  const disposables: Disposable[] = [];

  const scheduleEnabled = isOsScheduleEnabled();
  const hostSettings = readHostSettings();
  let settings: Settings = { ...defaults };
  let persisted: PersistedState = await loadDiskState(stateDir);
  let accounts: Account[] = [];
  const models: Record<string, string[]> = Object.fromEntries(ADAPTERS.map((a) => [a.id, []]));
  let accountLoadError: string | undefined;
  let accountLoadAttempted = false;
  let quotaBatch: Promise<void> | undefined;
  let disposed = false;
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

  async function readHostSettings(): Promise<Settings> {
    try {
      const raw = await orca.settings.get();
      return parseSettings(raw);
    } catch (err) {
      orca.log(`Invalid plugin settings, automation paused: ${String(err)}`);
      return { ...defaults, autoBoopEnabled: false };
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
    const state: PanelState = {
      accounts: accounts.map(
        ({ profileDir: _profileDir, workspaceAccountId: _workspaceAccountId, ...a }) => a,
      ),
      accountLoadError,
      ...(quotaDeadline === undefined ? {} : { nextQuotaRefreshAt: quotaDeadline }),
      ...(quotaBatch ? { quotaRefreshing: true } : {}),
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

  function readAccounts() {
    const readings = readUsageReadings();
    return Promise.all(
      ADAPTERS.map(async (adapter) => {
        try {
          const [snaps, available] = await Promise.all([
            adapter.fetchAccounts({ readings }),
            adapter.listAvailableModels().catch(() => [] as string[]),
          ]);
          return { id: adapter.id, snaps, available };
        } catch (err) {
          return {
            id: adapter.id,
            error: `Failed to fetch ${adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }),
    );
  }

  let panelRefresh: Promise<PanelState> | undefined;
  let accountReadId = 0;
  let appliedAccountReadId = 0;

  async function updateAccounts(reconcile: boolean): Promise<void> {
    const readId = ++accountReadId;
    const results = await readAccounts();
    // A panel read started before a switch must not overwrite its confirmation.
    if (!reconcile && readId < appliedAccountReadId) return;
    appliedAccountReadId = Math.max(appliedAccountReadId, readId);
    const now = Date.now();
    const collected: AccountQuotaSnapshot[] = [];
    let failed = false;
    for (const result of results) {
      if (result.snaps) {
        collected.push(...result.snaps);
        models[result.id] = result.available;
      } else {
        failed = true;
        collected.push(
          ...accounts
            .filter((a) => a.provider === result.id)
            .map((a) => ({ ...a, readError: "Quota refresh failed" })),
        );
        if (reconcile) logEvent(result.error, "error");
        else orca.log(result.error);
      }
    }
    accountLoadAttempted = true;
    accountLoadError = failed
      ? "Some Orca accounts could not be loaded. Try Refresh Quotas again."
      : undefined;
    accounts = applyMetaAndLedger(collected, persisted, now, settings, reconcile);
    if (!reconcile) return;

    persisted.isolatedAccounts = collected
      .filter((a) => a.profileDir && !a.readError)
      .map(accountKey);
    persisted.lastCheckAt = now;
    scheduler.markChecked(now);
    updateSchedule();
  }

  function refreshPanel(): Promise<PanelState> {
    panelRefresh ??= updateAccounts(false)
      .then(emit)
      .finally(() => {
        panelRefresh = undefined;
      });
    return panelRefresh;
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
            : account.provider === "antigravity" && account.isActiveInOrca && account.email
              ? () => readAntigravityQuota(account)
              : null;
        if (!probe) return [];
        const key = accountKey(account);
        return [{ account, key, probe, at: quotaRefreshAt(account, quotaAttempts.get(key)) }];
      })
      .sort((a, b) => a.at - b.at);
  }

  function startQuotaRefresh(switchedKey?: string, staleKeys: string[] = []): void {
    if (disposed) return;
    if (quotaBatch) {
      if (switchedKey || staleKeys.length)
        void quotaBatch.then(() => startQuotaRefresh(switchedKey, staleKeys));
      return;
    }
    const due = dueQuotaAccounts().filter(({ key, at }) =>
      switchedKey
        ? key === switchedKey
        : staleKeys.length
          ? staleKeys.includes(key)
          : at <= Date.now(),
    );
    if (!due.length) return;
    quotaBatch = Promise.resolve()
      .then(async () => {
        let changed = false;
        for (const { account, key, probe } of due) {
          if (disposed) return;
          let foundWeekly = false;
          try {
            const windows = await probe();
            if (disposed) return;
            if (windows && Object.keys(windows).length) {
              await saveQuotaProbe(account, windows, stateDir);
              changed = true;
              foundWeekly = Object.entries(windows).some(
                ([name, [, , reset]]) =>
                  name.endsWith("weekly") && (reset === null || reset * 1000 > Date.now()),
              );
            }
          } catch {
            orca.log(`Could not refresh ${account.provider} quota; keeping the last reading`);
          }
          quotaAttempts.set(
            key,
            quotaAttemptAfter(Date.now(), foundWeekly, quotaAttempts.get(key)),
          );
          if (switchedKey && !foundWeekly) {
            await notify(
              "Bloopie",
              "Switched accounts, but weekly quota could not be verified.",
              "warning",
            );
          }
        }
        if (changed && !disposed) {
          // Wait out a read that began before the snapshots were stored.
          await panelRefresh;
          await refreshPanel();
        }
      })
      .catch(() => {
        orca.log("Could not update the quota panel after reading provider quotas");
      })
      .finally(() => {
        quotaBatch = undefined;
        if (!disposed) emit();
      });
  }

  async function refreshFromPanel(): Promise<PanelState> {
    await refreshPanel();
    startQuotaRefresh();
    return panelState();
  }

  function fetchAllLocked(): Promise<void> {
    return updateAccounts(true);
  }

  async function runAutoSwitchLocked(): Promise<void> {
    if (!settings.autoSwitchEnabled) return;
    const now = Date.now();
    const providers = [...new Set(accounts.map((a) => a.provider))];
    for (const provider of providers) {
      const adapter = adapterMap.get(provider);
      if (!adapter) continue;
      const selection = selectForAutoSwitch(accounts, provider, settings, now, (keys) =>
        startQuotaRefresh(undefined, keys),
      );
      if (!selection.best || selection.active?.accountId === selection.best.accountId) continue;
      const providerActive = await detectActive(provider);
      const decision = evaluateAutoSwitch(
        { provider, accounts, settings, now, providerActive },
        selection,
      );
      if (!decision.shouldSwitch || !decision.to) continue;
      const res = await switchAccount(adapter, decision.to.accountId);
      if (res.ok) await fetchAllLocked();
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
  ): Promise<"booped" | "skipped" | "failed"> {
    const adapter = adapterMap.get(target.provider);
    if (!adapter || !(await adapter.isInstalled())) return "skipped";

    return evaluateAndBoopAccount(target, {
      adapter,
      accounts,
      settings,
      state: persisted,
      stateDir,
      force,
      log: logEvent,
      automatic,
      providerActive:
        adapter.supportsIsolatedProfile() && target.profileDir
          ? await detectActive(target.provider)
          : undefined,
    });
  }

  function transaction<T>(fn: () => Promise<T>) {
    return serialize(() =>
      withDiskLock(stateDir, async () => {
        persisted = await loadDiskState(stateDir, persisted);
        return fn();
      }),
    );
  }

  function refreshAll(
    automatic: boolean,
    inHours: boolean,
    manualBatch = false,
  ): Promise<PanelState> {
    return transaction(async () => {
      await fetchAllLocked();
      if (manualBatch || (automatic && settings.autoBoopEnabled && inHours)) {
        let booped = 0,
          failed = 0;
        for (const account of accounts) {
          if (!manualBatch && scheduler.awaitingVerification(accountKey(account))) continue;
          if (
            !manualBatch &&
            (!settings.autoBoopEnabled ||
              !isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd))
          )
            break;
          const result = await boopAccountLocked(account, false, !manualBatch);
          if (result === "booped") booped++;
          if (result === "failed") failed++;
        }
        if (booped || failed) await fetchAllLocked();
        if (manualBatch || booped || failed) {
          const summary = `Boop batch: ${booped} booped, ${accounts.length - booped - failed} skipped, ${failed} failed`;
          const level = failed ? "error" : "info";
          logEvent(summary, level);
          await notify("Bloopie", summary, level);
        }
      }
      if (!manualBatch) await runAutoSwitchLocked();
      await persist();
      return emit();
    });
  }

  async function boopOne(key: string, force: boolean): Promise<PanelState> {
    return transaction(async () => {
      await fetchAllLocked();
      const target = accounts.find((a) => accountKey(a) === key);
      if (!target) throw new Error(`Account not found: ${key}`);
      const status = await boopAccountLocked(target, force);
      const reason = persisted.activity.at(-1)?.message;
      if (status !== "skipped") await fetchAllLocked();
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
      const target = accounts.find((a) => accountKey(a) === key);
      if (!target) throw new Error(`Account not found: ${key}`);
      const adapter = adapterMap.get(target.provider);
      if (!adapter) throw new Error(`Unknown provider: ${target.provider}`);
      const res = await switchAccount(adapter, target.accountId);
      if (!res.ok) {
        const msg = `Switch failed for ${key}: ${res.error ?? "unknown error"}`;
        logEvent(msg, "error");
        await notify("Bloopie · Switch Failed", msg, "error");
        await persist();
        emit();
        throw new Error(msg);
      }
      await fetchAllLocked();
      if (!accounts.some((a) => accountKey(a) === key && a.isActiveInOrca)) {
        const message = "Orca did not confirm the selected account. Refresh quotas to check.";
        logEvent(message, "error");
        await persist();
        emit();
        await notify("Bloopie", message, "error");
        throw new Error(message);
      }
      const msg = `Switched ${target.provider} to ${target.label}`;
      startQuotaRefresh(key);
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
      settings = merged;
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
      if (status === "booped") {
        await fetchAllLocked();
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
    },
    persisted.lastCheckAt || Date.now(),
  );

  function updateSchedule() {
    scheduler.update(
      settings,
      accounts.map((a) => boopQuota(a, settings)),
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

  disposables.push(
    orca.settings.onDidChange(() => {
      void serialize(async () => {
        settings = await readHostSettings();
        await saveDiskSettings(settings, stateDir);
        updateSchedule();
        emit();
      }).catch((error) => orca.log(String(error)));
    }),
    orca.events.on("agent.status.changed", () => {
      void scheduler.onWakeEvent();
    }),
    orca.events.on("workspace.changed", () => {
      void scheduler.onWakeEvent();
    }),
    orca.panels.handle("boop.action", async (action: Action): Promise<PanelState> => {
      switch (action.type) {
        case "state":
          return accountLoadAttempted ? panelState() : panelOperation("refresh", refreshPanel);
        case "refresh":
          return panelOperation("refresh", refreshFromPanel);
        case "boopAll":
          return panelOperation("boopAll", () => refreshAll(false, true, true));
        case "boop":
          return panelOperation(`boop:${action.key}`, () =>
            boopOne(action.key, action.force === true),
          );
        case "switch":
          return panelOperation(`switch:${action.key}`, () => switchOne(action.key));
        case "meta": {
          return panelOperation(
            `meta:${action.key}`,
            () =>
              transaction(async () => {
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
                updateSchedule();
                await persist();
                return emit();
              }),
            false,
          );
        }
        case "settings":
          return panelOperation("settings", () => applySettingsPatch(action.patch), false);
        case "view": {
          return panelOperation(
            "view",
            () =>
              transaction(async () => {
                persisted.uiViewState = sanitizeViewState(action.view);
                await persist();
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
      await refreshAll(false, true, true);
      return "Bloopie: finished booping eligible idle accounts";
    }),
    orca.commands.register("boop.switchRecommended", async () => {
      const view = explore(accounts, persisted.uiViewState, settings, Date.now());
      if (!view.best) return "Bloopie: no eligible recommended account";
      await switchOne(accountKey(view.best));
      return `Bloopie: switched to ${view.best.label}`;
    }),
    orca.commands.register("boop.refresh", async () => {
      await refreshFromPanel();
      if (accountLoadError) return accountLoadError;
      return `Bloopie: refreshed ${accounts.length} account(s)`;
    }),
    orca.commands.register("boop.toggleAuto", async () => {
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

  activeCleanup = () => {
    disposed = true;
    scheduler.stop();
    for (const d of disposables) d.dispose();
    disposables.length = 0;
  };

  updateSchedule();
  void refreshPanel().catch((error) => orca.log(String(error)));
  void refreshAll(
    true,
    isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd),
  ).catch((error) => orca.log(String(error)));
}

export async function deactivate(): Promise<void> {
  activeCleanup?.();
  activeCleanup = null;
}
