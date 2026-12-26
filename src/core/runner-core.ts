import type { AccountQuotaSnapshot, ProviderAdapter } from "../providers/types";
import { type Account, accountKey } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { boopQuota } from "./explore";
import {
  isUnstarted,
  isWithinActiveHours,
  reconcileNeedsCheck,
  recordBoopAttempt,
  shouldBoop,
} from "./guard";
import { computeRolloverPlan, resolveProviderStrategy } from "./rollover";
import { type PersistedState, saveDiskState } from "./state";
import { detectProviderActive } from "./switcher";

export function applyMetaAndLedger(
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

export function resolveBoopModel(
  account: Account,
  settings: Settings,
  onFallback?: (message: string) => void,
): string | undefined {
  const configured = settings.providerModels[account.provider];
  if (!configured || configured === "auto-lightest") return undefined;
  if (configured.startsWith("custom:")) return configured;
  if (account.availableModels.length > 0 && !account.availableModels.includes(configured)) {
    onFallback?.(
      `Model "${configured}" unavailable for ${accountKey(account)}; falling back to lightest`,
    );
    return undefined;
  }
  return configured;
}

type RunnerDeps = {
  adapter: ProviderAdapter;
  accounts: readonly Account[];
  settings: Settings;
  state: PersistedState;
  stateDir: string;
  log: (message: string, level: "info" | "warning" | "error") => void;
  force?: boolean;
  bypassRollover?: boolean;
  onRolloverQueued?: () => void;
  dryRun?: boolean;
  automatic?: boolean;
  providerActive?: boolean | null;
};

export function rolloverQuotaAccounts(
  accounts: readonly Account[],
  settings: Settings,
  now: number,
): Account[] {
  return accounts.flatMap((account) => {
    const projected = boopQuota(account, settings);
    if (projected.profileDir || !isUnstarted(projected, now)) return [projected];
    if (resolveProviderStrategy(projected.provider, settings).mode === "rollover") return [];
    return [{ ...projected, rolloverEligible: false }];
  });
}

export async function evaluateAndBoopAccount(
  target: Account,
  deps: RunnerDeps,
): Promise<"booped" | "skipped" | "failed"> {
  const { adapter, accounts, settings, state, stateDir, log, force = false } = deps;
  const key = accountKey(target);
  const previous = state.ledger[key];
  const isolated = adapter.supportsIsolatedProfile() && !!target.profileDir;
  const providerActive =
    deps.providerActive === undefined && isolated
      ? await detectProviderActive(target.provider)
      : deps.providerActive;
  const now = Date.now();
  const guard = shouldBoop(boopQuota(target, settings), settings, now, {
    force,
    providerActive,
    supportsIsolatedProfile: isolated,
    record: previous,
  });
  if (!guard.eligible) {
    if (guard.reason !== "not_idle")
      log(
        `Skipped ${key}: ${guard.reason}`,
        [
          "read_error",
          "unreadable_quota",
          "skipped_active_session",
          "weekly_exhausted",
          "weekly_too_low",
          "weekly_pace_guard",
        ].includes(guard.reason)
          ? "warning"
          : "info",
      );
    return "skipped";
  }
  if (
    deps.automatic &&
    !isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd)
  )
    return "skipped";
  if (
    !force &&
    !deps.bypassRollover &&
    !target.isShared &&
    resolveProviderStrategy(target.provider, settings).mode === "rollover"
  ) {
    const entry = computeRolloverPlan(
      target.provider,
      rolloverQuotaAccounts(accounts, settings, now),
      settings,
      state.ledger,
      now,
    ).entries.get(key);
    if (entry?.status === "queued") {
      log(
        `Skipped ${key}: rollover queued (${Math.ceil((entry.nextBoopAt - now) / 60_000)}m)`,
        "info",
      );
      deps.onRolloverQueued?.();
      return "skipped";
    }
  }
  if (deps.dryRun) {
    process.stdout.write(`[dry-run] would boop ${key}\n`);
    state.ledger[key] = recordBoopAttempt(guard.cycleKey, now, previous);
    return "skipped";
  }
  const result = await adapter.sendBoop(target, {
    prompt: settings.boopPrompt,
    model: resolveBoopModel(target, settings, (message) => log(message, "warning")),
    extraArgs: settings.providerCustomArgs[target.provider],
    timeoutMs: 60_000,
  });

  if (result.status === "booped" || result.status === "failed") {
    state.ledger[key] = recordBoopAttempt(guard.cycleKey, Date.now(), previous);
    await saveDiskState(state, stateDir);
  }
  if (result.status === "booped") {
    log(`Booped ${key}${result.modelUsed ? ` (${result.modelUsed})` : ""}`, "info");
  } else if (result.status === "failed") {
    log(`Boop failed for ${key}: ${result.reason ?? "unknown error"}`, "error");
  } else {
    log(`Skipped ${key}: ${result.reason ?? "skipped"}`, "info");
  }
  return result.status;
}
