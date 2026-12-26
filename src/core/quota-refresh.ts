import type { AccountQuotaSnapshot } from "../providers/types";
import { WEEKLY_READING_MAX_AGE_MS } from "../shared/protocol";
import { parseMs } from "./guard";

const PASSIVE_FRESH_MS = 2 * 60_000;

export type QuotaAttempt = { failures: number; retryAt: number };

export type QuotaRefreshReading = Pick<
  AccountQuotaSnapshot,
  | "isActiveInOrca"
  | "fiveHourResetsAt"
  | "weeklyResetsAt"
  | "weeklyReadAt"
  | "weeklyLastResetAt"
  | "lastKnownQuota"
>;
export type QuotaRefreshMode = "passive" | "force" | "keep-warm";

export function newestQuotaReadingAt(account: QuotaRefreshReading): number {
  // The snapshot builder stamps fetchedAt when assembling the account list.
  return Math.max(
    parseMs(account.weeklyReadAt) ?? -Infinity,
    parseMs(account.lastKnownQuota?.weekly?.updatedAt) ?? -Infinity,
    parseMs(account.lastKnownQuota?.fiveHour?.updatedAt) ?? -Infinity,
  );
}

export function crossedQuotaReset(
  account: QuotaRefreshReading,
  now: number,
  since = -Infinity,
): boolean {
  const weeklyReadAt =
    parseMs(account.weeklyReadAt) ??
    parseMs(account.lastKnownQuota?.weekly?.updatedAt) ??
    -Infinity;
  const fiveHourReadAt = parseMs(account.lastKnownQuota?.fiveHour?.updatedAt) ?? weeklyReadAt;
  const crossed = (value: string | null | undefined, readAt: number) => {
    const reset = parseMs(value);
    return reset !== null && reset > Math.max(readAt, since) && reset <= now;
  };
  return (
    crossed(account.weeklyResetsAt ?? account.lastKnownQuota?.weekly?.resetsAt, weeklyReadAt) ||
    crossed(account.weeklyLastResetAt, weeklyReadAt) ||
    crossed(account.fiveHourResetsAt ?? account.lastKnownQuota?.fiveHour?.resetsAt, fiveHourReadAt)
  );
}

export function nextQuotaResetAt(account: QuotaRefreshReading, now: number): number {
  if (crossedQuotaReset(account, now)) return now;
  const fiveHourReset = parseMs(account.fiveHourResetsAt) ?? Infinity;
  const weeklyReset = parseMs(account.weeklyResetsAt) ?? Infinity;
  return Math.min(
    fiveHourReset > now ? fiveHourReset : Infinity,
    weeklyReset > now ? weeklyReset : Infinity,
  );
}

export function shouldRevalidateQuota(
  accounts: readonly QuotaRefreshReading[],
  now = Date.now(),
): boolean {
  let newest = -Infinity;
  for (const account of accounts) {
    if (crossedQuotaReset(account, now)) return true;
    newest = Math.max(newest, newestQuotaReadingAt(account));
  }
  return now - newest >= PASSIVE_FRESH_MS;
}

export function selectQuotaProbeCandidates<
  T extends { account: QuotaRefreshReading; attempt?: QuotaAttempt },
>(candidates: readonly T[], mode: QuotaRefreshMode, now = Date.now()): T[] {
  if (
    mode === "passive" &&
    !shouldRevalidateQuota(
      candidates.map(({ account }) => account),
      now,
    )
  )
    return [];

  return candidates.filter(({ account, attempt }) => {
    const crossed = crossedQuotaReset(account, now);
    const inCooldown = (attempt?.retryAt ?? 0) > now;
    const stale = now - newestQuotaReadingAt(account) >= PASSIVE_FRESH_MS;
    if (mode === "keep-warm") return !inCooldown && (stale || crossed);
    const due = quotaRefreshAt(account) <= now;
    if (mode === "passive") {
      return !inCooldown && (crossed || (due && (stale || account.weeklyReadAt !== undefined)));
    }
    return account.isActiveInOrca || stale || due || crossed;
  });
}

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
