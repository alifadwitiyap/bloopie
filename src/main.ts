import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Disposable, JsonValue, OrcaWorkerApi } from "orca/worker";
import { boopQuota, explore } from "./core/explore";
import {
  isWithinActiveHours,
  reconcileNeedsCheck,
  recordBoopAttempt,
  shouldBoop,
} from "./core/guard";
import { isOsScheduleEnabled, syncOsSchedule } from "./core/os-scheduler";
import { hasRecommendationQuota, rankAccounts } from "./core/priority";
import { type QuotaAttempt, quotaAttemptAfter, quotaRefreshAt } from "./core/quota-refresh";
import { type DueOutcome, DynamicScheduler, type ResetTarget } from "./core/scheduler";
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
import { saveQuotaProbe } from "./providers/orca-accounts";
import type { AccountQuotaSnapshot, ProviderAdapter } from "./providers/types";
import { type Account, type Action, accountKey, type PanelState } from "./shared/protocol";
import { defaults, parseSettings, type Settings } from "./shared/settings";

const execFileAsync = promisify(execFile);
const BOOP_TIMEOUT_MS = 60_000;
const ADAPTERS: readonly ProviderAdapter[] = [antigravity, claude, codex];
const adapterMap = new Map<string, ProviderAdapter>(ADAPTERS.map((a) => [a.id, a]));

let activeCleanup: (() => void) | null = null;

function resolveCliBoopPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "cli-boop.mjs");
}

function applyMetaAndLedger(
  snapshots: AccountQuotaSnapshot[],
  state: PersistedState,
  now: number,
  settings: Settings,
  reconcile = true,
): Account[] {
  const { cooldownMinutes } = settings;
  return snapshots.map((snap) => {
    const key = accountKey(snap);
    const meta = state.meta[key] ?? { isShared: false, excludedFromAutoBoop: false };
    const temp: Account = { ...snap, ...meta };
    const record = state.ledger[key];
    const reconciled = reconcileNeedsCheck(boopQuota(temp, settings), record, now, cooldownMinutes);
    if (reconcile && reconciled) state.ledger[key] = reconciled;
    const cooldownUntil =
      reconciled && now - reconciled.lastBoopAt < cooldownMinutes * 60_000
        ? reconciled.lastBoopAt + cooldownMinutes * 60_000
        : undefined;
    return {
      ...temp,
      needsCheck: reconciled?.needsCheck === true,
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    };
  });
}

function toHostSettingValue(key: keyof Settings, value: Settings[keyof Settings]): JsonValue {
  if (key === "providerModels" || key === "providerCustomArgs") {
    return JSON.stringify(value);
  }
  return value as JsonValue;
}

function formatStatusBar(
  accounts: Account[],
  settings: Settings,
  now: number,
): {
  text: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
  tooltip: string;
} {
  const ranked = rankAccounts(accounts, settings, now);
  const alternatives = ranked.filter(
    (account) => !account.isActiveInOrca && hasRecommendationQuota(account, settings),
  );
  const threshold = settings.autoSwitchThresholdPercent;
  const activeOutranked = ranked.some((account) => {
    if (!account.isActiveInOrca) return false;
    const fiveUsed = account.fiveHourUsedPercent;
    const wkUsed = account.weeklyUsedPercent;
    const nearLimit =
      (fiveUsed !== null && fiveUsed >= threshold) || (wkUsed !== null && wkUsed >= threshold);
    return alternatives.some(
      (other) =>
        other.provider === account.provider &&
        (nearLimit ||
          ((other.tier === "1A" || other.tier === "1B") &&
            ranked.indexOf(other) < ranked.indexOf(account))),
    );
  });

  if (activeOutranked) {
    const urgent = alternatives.find((a) => a.tier === "1A" || a.tier === "1B");
    let suffix = "";
    const reset = urgent?.tier === "1B" ? urgent.weeklyResetsAt : urgent?.fiveHourResetsAt;
    if (reset) {
      const mins = Math.max(0, Math.round((Date.parse(reset) - now) / 60_000));
      if (Number.isFinite(mins)) suffix = ` (Reset ${mins}m)`;
    }
    return {
      text: `🔥 Boop · Switch?${suffix}`,
      tone: "warning",
      tooltip: "Active account is near limit or outranked by an urgent reset account",
    };
  }

  const idleCount = ranked.filter((a) => a.status === "idle").length;
  if (idleCount > 0) {
    return {
      text: `🫧 Boop · ${idleCount} idle`,
      tone: "neutral",
      tooltip: `${idleCount} account(s) have unstarted 5h windows`,
    };
  }
  if (!ranked.length || ranked.some((a) => a.tier === "4"))
    return {
      text: ranked.length ? "Boop · Check quotas" : "Boop · No accounts",
      tone: "neutral",
      tooltip: "Open Orca Boop to review quotas",
    };
  return {
    text: "🫧 Boop · All active",
    tone: "success",
    tooltip: "All readable accounts are active and optimal",
  };
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const stateDir = getStateDir();
  const serialize = createSerializer();
  const disposables: Disposable[] = [];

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

  settings = await readHostSettings();
  await saveDiskSettings(settings, stateDir);
  persisted.osScheduled = await isOsScheduleEnabled();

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

  function panelState(): PanelState {
    const quotaDeadline = quotaBatch ? undefined : dueQuotaAccounts()[0]?.at;
    const state: PanelState = {
      accounts: accounts.map(
        ({ profileDir: _profileDir, workspaceAccountId: _workspaceAccountId, ...a }) => a,
      ),
      accountLoadError,
      ...(quotaDeadline === undefined ? {} : { nextQuotaRefreshAt: quotaDeadline }),
      ...(quotaBatch ? { quotaRefreshing: true } : {}),
      settings,
      uiViewState: persisted.uiViewState,
      activity: persisted.activity,
      models,
      osScheduled: persisted.osScheduled,
    };
    // The Orca panel bridge rejects even optional properties set to undefined.
    return JSON.parse(JSON.stringify(state));
  }

  function emit(): void {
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
  }

  function resolveModel(account: Account): string | undefined {
    const configured = settings.providerModels[account.provider];
    if (!configured || configured === "auto-lightest") return undefined;
    if (configured.startsWith("custom:")) return configured;
    if (account.availableModels.length > 0 && !account.availableModels.includes(configured)) {
      logEvent(
        `Model "${configured}" unavailable for ${accountKey(account)}; falling back to lightest`,
        "warning",
      );
      return undefined;
    }
    return configured;
  }

  function readAccounts() {
    return Promise.all(
      ADAPTERS.map(async (adapter) => {
        try {
          const [snaps, available] = await Promise.all([
            adapter.fetchAccounts(),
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
      .then(() => {
        emit();
        return panelState();
      })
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

  function startQuotaRefresh(switchedKey?: string): void {
    if (disposed) return;
    if (quotaBatch) {
      if (switchedKey) void quotaBatch.then(() => startQuotaRefresh(switchedKey));
      return;
    }
    const due = dueQuotaAccounts().filter(({ key, at }) =>
      switchedKey ? key === switchedKey : at <= Date.now(),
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
              "Orca Boop",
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
      const providerActive = await detectProviderActive(provider);
      const decision = evaluateAutoSwitch({
        provider,
        accounts,
        settings,
        now,
        providerActive,
      });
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
        await notify("Orca Boop · Account Switched", msg, "info");
      } else {
        const msg = `Auto-switch failed for ${provider}: ${res.error ?? "unknown error"}`;
        logEvent(msg, "error");
        await notify("Orca Boop · Switch Failed", msg, "error");
      }
    }
  }

  async function boopAccountLocked(
    target: Account,
    force: boolean,
  ): Promise<"booped" | "skipped" | "failed"> {
    const adapter = adapterMap.get(target.provider);
    if (!adapter || !(await adapter.isInstalled())) return "skipped";

    const key = accountKey(target);
    const now = Date.now();
    const supportsIsolated = adapter.supportsIsolatedProfile();
    const guard = shouldBoop(boopQuota(target, settings), settings, now, {
      force,
      record: persisted.ledger[key],
    });
    if (
      guard.eligible &&
      !supportsIsolated &&
      (await detectProviderActive(target.provider)) !== false
    ) {
      logEvent(`Skipped ${key}: skipped_active_session`, "warning");
      return "skipped";
    }
    if (!guard.eligible) {
      if (guard.reason === "read_error" || guard.reason === "unreadable_quota") {
        logEvent(`Skipped ${key}: ${guard.reason}`, "warning");
      } else if (guard.reason !== "not_idle") {
        logEvent(`Skipped ${key}: ${guard.reason}`, "info");
      }
      return "skipped";
    }

    const result = await adapter.sendBoop(target, {
      prompt: settings.boopPrompt,
      model: resolveModel(target),
      extraArgs: settings.providerCustomArgs[target.provider],
      timeoutMs: BOOP_TIMEOUT_MS,
    });

    if (result.status === "booped" || result.status === "failed") {
      persisted.ledger[key] = recordBoopAttempt(guard.cycleKey, now);
      await saveDiskState(persisted, stateDir);
    }
    if (result.status === "booped") {
      logEvent(`Booped ${key}${result.modelUsed ? ` (${result.modelUsed})` : ""}`, "info");
    } else if (result.status === "failed") {
      logEvent(`Boop failed for ${key}: ${result.reason ?? "unknown error"}`, "error");
    } else {
      logEvent(`Skipped ${key}: ${result.reason ?? "skipped"}`, "info");
    }
    return result.status;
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
          const result = await boopAccountLocked(account, false);
          if (result === "booped") booped++;
          if (result === "failed") failed++;
        }
        if (booped || failed) await fetchAllLocked();
        if (manualBatch || booped || failed) {
          const summary = `Boop batch: ${booped} booped, ${accounts.length - booped - failed} skipped, ${failed} failed`;
          const level = failed ? "error" : "info";
          logEvent(summary, level);
          await notify("Orca Boop", summary, level);
        }
      }
      if (!manualBatch) await runAutoSwitchLocked();
      await persist();
      emit();
      return panelState();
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
        await notify("Orca Boop · Failed", `Failed to boop ${key}`, "error");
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
        await notify("Orca Boop · Switch Failed", msg, "error");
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
        await notify("Orca Boop", message, "error");
        throw new Error(message);
      }
      const msg = `Switched ${target.provider} to ${target.label}`;
      if (target.provider === "antigravity") startQuotaRefresh(key);
      logEvent(msg, "info");
      await notify("Orca Boop · Switched", msg, "info");
      await persist();
      emit();
      return panelState();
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
      emit();
      return panelState();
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
      const status = await boopAccountLocked(account, false);
      if (status === "booped") {
        await fetchAllLocked();
        await persist();
        emit();
        await notify("Orca Boop", `Dynamic boop fired for ${account.label}`, "info");
        return "done";
      }
      await persist();
      emit();
      if (status === "failed")
        await notify("Orca Boop", `Boop failed for ${account.label}`, "error");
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
      await notify("Orca Boop", message, result.ok ? "info" : "error");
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
          return accountLoadAttempted ? panelState() : refreshPanel();
        case "refresh":
          return refreshFromPanel();
        case "boopAll":
          return refreshAll(false, true, true);
        case "boop":
          return boopOne(action.key, action.force === true);
        case "switch":
          return switchOne(action.key);
        case "meta": {
          return transaction(async () => {
            if (!accounts.some((a) => accountKey(a) === action.key))
              throw new Error("Unknown account");
            const prev = persisted.meta[action.key] ?? {
              isShared: false,
              excludedFromAutoBoop: false,
            };
            persisted.meta[action.key] = {
              isShared:
                typeof action.patch.isShared === "boolean" ? action.patch.isShared : prev.isShared,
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
            emit();
            return panelState();
          });
        }
        case "settings":
          return applySettingsPatch(action.patch);
        case "view": {
          return transaction(async () => {
            persisted.uiViewState = sanitizeViewState(action.view);
            await persist();
            emit();
            return panelState();
          });
        }
        case "schedule":
          return schedule(action.enabled, action.wake);
        default:
          throw new Error("Unknown action");
      }
    }),
    orca.commands.register("orca-boop.boopAll", async () => {
      await refreshAll(false, true, true);
      return "Orca Boop: finished booping eligible idle accounts";
    }),
    orca.commands.register("orca-boop.switchRecommended", async () => {
      const view = explore(accounts, persisted.uiViewState, settings, Date.now());
      if (!view.best) return "Orca Boop: no eligible recommended account";
      await switchOne(accountKey(view.best));
      return `Orca Boop: switched to ${view.best.label}`;
    }),
    orca.commands.register("orca-boop.refresh", async () => {
      await refreshFromPanel();
      if (accountLoadError) return accountLoadError;
      return `Orca Boop: refreshed ${accounts.length} account(s)`;
    }),
    orca.commands.register("orca-boop.toggleAuto", async () => {
      const next = !settings.autoBoopEnabled;
      await applySettingsPatch({ autoBoopEnabled: next });
      return `Orca Boop: auto-boop ${next ? "enabled" : "disabled"}`;
    }),
    orca.commands.register("orca-boop.syncOsSchedule", async () => {
      await schedule(true);
      return "Orca Boop: OS scheduler synced";
    }),
    orca.commands.register("orca-boop.open", async () => {
      await execFileAsync(
        "orca",
        ["plugin", "open", "local.orca-boop", "--panel", "orca-boop", "--json"],
        { windowsHide: true, timeout: 10_000 },
      );
      return "Orca Boop: panel opened";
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
