import { WEEKLY_READING_MAX_AGE_MS } from "../providers/orca-accounts";
import type { AccountQuotaSnapshot } from "../providers/types";
import { parseMs } from "./guard";

export type QuotaAttempt = { failures: number; retryAt: number };

export function quotaRefreshAt(
  account: Pick<AccountQuotaSnapshot, "weeklyReadAt" | "weeklyResetsAt">,
  attempt?: QuotaAttempt,
): number {
  const readAt = parseMs(account.weeklyReadAt);
  const deadline =
    readAt === null
      ? 0
      : Math.min(readAt + WEEKLY_READING_MAX_AGE_MS, parseMs(account.weeklyResetsAt) ?? Infinity);
  return Math.max(deadline, attempt?.retryAt ?? 0);
}

export function quotaAttemptAfter(
  now: number,
  foundWeekly: boolean,
  previous?: QuotaAttempt,
): QuotaAttempt {
  if (foundWeekly) return { failures: 0, retryAt: now + 60_000 };
  const failures = (previous?.failures ?? 0) + 1;
  return { failures, retryAt: now + (failures === 1 ? 30 : 120) * 60_000 };
}
