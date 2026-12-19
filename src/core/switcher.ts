import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProviderAdapter } from "../providers/types";
import type { Account, Ranked } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { hasRecommendationQuota, rankAccounts, TIER_ORDER } from "./priority";

const execFileAsync = promisify(execFile);

export type AutoSwitchReason =
  | "disabled"
  | "no_best"
  | "already_optimal"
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
  from?: Ranked;
  to?: Ranked;
  reason: AutoSwitchReason;
};

function usedPercent(used: number | null, remaining: number | null): number | null {
  if (typeof used === "number" && Number.isFinite(used)) return used;
  if (typeof remaining === "number" && Number.isFinite(remaining)) {
    return Math.max(0, Math.min(100, 100 - remaining));
  }
  return null;
}

export function evaluateAutoSwitch(input: AutoSwitchInput): AutoSwitchDecision {
  if (!input.settings.autoSwitchEnabled) {
    return { shouldSwitch: false, reason: "disabled" };
  }
  const providerAccounts = input.accounts.filter((a) => a.provider === input.provider);
  const ranked = rankAccounts(providerAccounts, input.settings, input.now);
  const best = ranked.find((account) => hasRecommendationQuota(account, input.settings));
  if (!best) {
    return { shouldSwitch: false, reason: "no_best" };
  }

  const current = ranked.find((a) => a.isActiveInOrca);
  if (current && current.accountId === best.accountId) {
    return { shouldSwitch: false, from: current, to: best, reason: "already_optimal" };
  }

  const threshold = input.settings.autoSwitchThresholdPercent;
  if (current) {
    const fiveUsed = usedPercent(current.fiveHourUsedPercent, current.fiveHourRemainingPercent);
    const weeklyUsed = usedPercent(current.weeklyUsedPercent, current.weeklyRemainingPercent);
    if (
      (fiveUsed !== null && fiveUsed >= threshold) ||
      (weeklyUsed !== null && weeklyUsed >= threshold)
    ) {
      return { shouldSwitch: true, from: current, to: best, reason: "active_threshold_reached" };
    }
  }

  // Fail closed when session state is active or unreadable.
  if (input.providerActive === true) {
    return { shouldSwitch: false, from: current, to: best, reason: "session_active" };
  }
  if (input.providerActive !== false) {
    return { shouldSwitch: false, from: current, to: best, reason: "session_unknown" };
  }

  if (current && TIER_ORDER[best.tier] < TIER_ORDER[current.tier]) {
    return { shouldSwitch: true, from: current, to: best, reason: "idle_better_tier" };
  }
  return { shouldSwitch: false, from: current, to: best, reason: "already_optimal" };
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
  const { stdout } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
};

/**
 * Parse `orca agent list --json` output: `{ result: { agents: [{ agent, state, hostId }], truncated } }`.
 * Returns `true` if any agent for `provider` is active, `false` if confirmed idle, `null` if unknown.
 */
export function parseAgentListActive(raw: string, provider: string): boolean | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const result = (parsed as { result?: unknown }).result;
    if (!result || typeof result !== "object") return null;
    const { agents, truncated } = result as { agents?: unknown; truncated?: unknown };
    if (truncated === true || !Array.isArray(agents)) return null;

    let anyActive = false;
    for (const entry of agents) {
      if (!entry || typeof entry !== "object") return null;
      const { agent, state } = entry as { agent?: unknown; state?: unknown };
      if (typeof agent !== "string" || typeof state !== "string") return null;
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
