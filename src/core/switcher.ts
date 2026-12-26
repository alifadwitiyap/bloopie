import { runCli } from "../providers/orca-cli";
import type { ProviderAdapter } from "../providers/types";
import type { Account } from "../shared/protocol";
import { WEEKLY_READING_MAX_AGE_MS } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import {
  BUCKET_ORDER,
  type SelectionCandidate,
  type SelectionResult,
  selectBestAccount,
} from "./selector";

export type AutoSwitchReason =
  | "disabled"
  | "no_best"
  | "already_optimal"
  | "stale_reset"
  | "active_threshold_reached"
  | "idle_better_tier"
  | "session_active"
  | "session_unknown";

export type AutoSwitchInput = {
  provider: string;
  accounts: Account[];
  settings: Settings;
  now: number;
  /** True = active session, false = confirmed idle, null = unknown (fail closed). */
  providerActive: boolean | null;
};

export type AutoSwitchDecision = {
  shouldSwitch: boolean;
  from?: SelectionCandidate;
  to?: SelectionCandidate;
  reason: AutoSwitchReason;
};

function usedPercent(used: number | null, remaining: number | null): number | null {
  if (typeof used === "number" && Number.isFinite(used)) return used;
  if (typeof remaining === "number" && Number.isFinite(remaining)) {
    return Math.max(0, Math.min(100, 100 - remaining));
  }
  return null;
}

function hasFreshWeeklyQuota(
  account: Pick<Account, "weeklyRemainingPercent" | "weeklyReadAt">,
  now: number,
  requireTimestamp: boolean,
): boolean {
  if (account.weeklyRemainingPercent === null) return false;
  if (!account.weeklyReadAt) return !requireTimestamp;
  const readAt = Date.parse(account.weeklyReadAt);
  return Number.isFinite(readAt) && now - readAt <= WEEKLY_READING_MAX_AGE_MS;
}

export function evaluateAutoSwitch(
  input: AutoSwitchInput,
  selection?: SelectionResult,
): AutoSwitchDecision {
  if (!input.settings.autoSwitchEnabled) {
    return { shouldSwitch: false, reason: "disabled" };
  }
  const selected =
    selection ??
    selectBestAccount(
      input.accounts.filter((account) => account.provider === input.provider),
      input.settings,
      input.now,
      { projectConfiguredModel: true },
    );
  const requireWeeklyTimestamp = input.accounts.some(
    (account) => account.weeklyReadAt !== undefined,
  );
  const best =
    selected.candidates.find(
      (candidate) =>
        candidate.bucket !== "ineligible" &&
        hasFreshWeeklyQuota(candidate, input.now, requireWeeklyTimestamp),
    ) ?? selected.best;
  const current = selected.active;
  if (!best) {
    return { shouldSwitch: false, reason: "no_best" };
  }

  const route = { from: current, to: best };
  if (current && current.accountId === best.accountId) {
    return { shouldSwitch: false, ...route, reason: "already_optimal" };
  }
  if (input.providerActive !== true && input.providerActive !== false) {
    return { shouldSwitch: false, ...route, reason: "session_unknown" };
  }
  if (current?.staleReset) {
    return { shouldSwitch: false, ...route, reason: "stale_reset" };
  }

  const threshold = input.settings.autoSwitchThresholdPercent;
  if (
    !current ||
    current.bucket === "ineligible" ||
    (usedPercent(current.fiveHourUsedPercent, current.fiveHourRemainingPercent) ?? -Infinity) >=
      threshold ||
    (usedPercent(current.weeklyUsedPercent, current.weeklyRemainingPercent) ?? -Infinity) >=
      threshold
  ) {
    return { shouldSwitch: true, ...route, reason: "active_threshold_reached" };
  }

  if (input.providerActive) {
    return { shouldSwitch: false, ...route, reason: "session_active" };
  }
  if (BUCKET_ORDER[best.bucket] < BUCKET_ORDER[current.bucket]) {
    return { shouldSwitch: true, ...route, reason: "idle_better_tier" };
  }
  return { shouldSwitch: false, ...route, reason: "already_optimal" };
}

export async function switchAccount(
  adapter: ProviderAdapter,
  accountId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    return await adapter.switchAccount(accountId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type ExecCliFn = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const defaultExecCli: ExecCliFn = async (file, args, timeoutMs) => {
  const result = await runCli(file, args, { timeoutMs });
  if (!result.ok) throw new Error(result.error);
  return result.stdout;
};

/**
 * Parse `orca agent list --json` output: `{ result: { agents: [{ agent, state, hostId }], truncated } }`.
 * Returns `true` if any agent for `provider` is active, `false` if confirmed idle, `null` if unknown.
 */
export function parseAgentListActive(raw: string, provider: string): boolean | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if ("ok" in parsed && parsed.ok !== true) return null;
    const result = (parsed as { result?: unknown }).result;
    if (!result || typeof result !== "object") return null;
    const { agents, truncated } = result as { agents?: unknown; truncated?: unknown };
    if ((truncated !== undefined && truncated !== false) || !Array.isArray(agents)) return null;

    let anyActive = false;
    for (const entry of agents) {
      if (!entry || typeof entry !== "object") return null;
      const { agent, state } = entry as { agent?: unknown; state?: unknown };
      if (typeof agent !== "string" || !agent.trim() || typeof state !== "string" || !state.trim())
        return null;
      if (agent === provider && state !== "done") {
        anyActive = true;
      }
    }
    return anyActive;
  } catch {
    return null;
  }
}

export async function detectProviderActive(
  provider: string,
  execCli: ExecCliFn = defaultExecCli,
  timeoutMs = 5_000,
): Promise<boolean | null> {
  try {
    const stdout = await execCli("orca", ["agent", "list", "--json"], timeoutMs);
    return parseAgentListActive(stdout, provider);
  } catch {
    return null;
  }
}
