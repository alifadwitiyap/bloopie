import type { Account } from "../src/shared/protocol";
export const now = Date.UTC(2026, 0, 1, 12);
export const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
export function account(patch: Partial<Account> = {}): Account {
  return {
    provider: "claude",
    accountId: "a",
    label: "Alpha",
    isActiveInOrca: false,
    fiveHourUsedPercent: 50,
    fiveHourRemainingPercent: 50,
    fiveHourResetsAt: at(120),
    weeklyUsedPercent: 20,
    weeklyRemainingPercent: 80,
    weeklyResetsAt: at(3000),
    effectiveRemainingPercent: 50,
    availableModels: [],
    fetchedAt: at(0),
    isShared: false,
    excludedFromAutoBoop: false,
    ...patch,
  };
}
