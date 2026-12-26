import { type Account, accountKey, type Ranked, type Tier } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { isUnstarted, parseMs, WEEKLY_URGENT_MS } from "./guard";
import { compareWeeklyPressure, computeWeeklyPressure, upcomingResetMs } from "./rollover";

export { upcomingResetMs } from "./rollover";

export const LOW_QUOTA_PERCENT = 20;

export const TIER_ORDER: Record<Tier, number> = {
  "1A": 0,
  "1B": 1,
  "2": 2,
  "3A": 3,
  "3B": 4,
  "4": 5,
};

export const TIER_LABELS: Record<Tier, string> = {
  "1A": "🔥 5h Reset Bentar Lagi",
  "1B": "⏳ Weekly Mau Reset",
  "2": "🤝 Shared · Habiskan Duluan",
  "3A": "🟢 Active",
  "3B": "⚠️ Weekly Low",
  "4": "Idle / Unavailable",
};

const STATUS_ORDER: Record<Ranked["status"], number> = {
  idle: 0,
  needs_check: 1,
  unreadable: 2,
  limit: 3,
  active: 4,
};

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function computeEffectiveRemaining(
  fiveHourRemaining: number | null | undefined,
  weeklyRemaining: number | null | undefined,
): number | null {
  const five = finiteOrNull(fiveHourRemaining);
  const weekly = finiteOrNull(weeklyRemaining);
  if (five !== null && weekly !== null) return Math.min(five, weekly);
  return five ?? weekly;
}

export function hasExpiredReset(
  account: Pick<
    Account,
    "fiveHourResetsAt" | "weeklyResetsAt" | "fiveHourRemainingPercent" | "weeklyRemainingPercent"
  >,
  now: number,
): boolean {
  const fiveHourReset = parseMs(account.fiveHourResetsAt);
  const weeklyReset = parseMs(account.weeklyResetsAt);
  return (
    (fiveHourReset !== null && fiveHourReset <= now) || (weeklyReset !== null && weeklyReset <= now)
  );
}

export function rankAccount(account: Account, settings: Settings, now: number): Ranked {
  const fiveHourRemainingPercent = finiteOrNull(account.fiveHourRemainingPercent);
  const weeklyRemainingPercent = finiteOrNull(account.weeklyRemainingPercent);
  const effectiveRemainingPercent = computeEffectiveRemaining(
    fiveHourRemainingPercent,
    weeklyRemainingPercent,
  );
  const normalized: Account = {
    ...account,
    fiveHourRemainingPercent,
    weeklyRemainingPercent,
    effectiveRemainingPercent,
  };

  if (hasExpiredReset(normalized, now)) {
    return { ...normalized, tier: "4", status: "needs_check", staleReset: true };
  }

  const hasAnyMetric =
    finiteOrNull(account.fiveHourUsedPercent) !== null ||
    fiveHourRemainingPercent !== null ||
    parseMs(account.fiveHourResetsAt) !== null ||
    weeklyRemainingPercent !== null;

  if (account.readError || !hasAnyMetric) {
    return { ...normalized, tier: "4", status: "unreadable" };
  }
  if (account.needsCheck) {
    return { ...normalized, tier: "4", status: "needs_check" };
  }
  if (
    fiveHourRemainingPercent === 0 ||
    weeklyRemainingPercent === 0 ||
    effectiveRemainingPercent === 0
  ) {
    return { ...normalized, tier: "4", status: "limit" };
  }
  if (isUnstarted(normalized, now)) {
    return { ...normalized, tier: "4", status: "idle" };
  }
  if (effectiveRemainingPercent === null) {
    return { ...normalized, tier: "4", status: "unreadable" };
  }

  const fiveHourResetsIn = upcomingResetMs(normalized.fiveHourResetsAt, now);
  const weeklyResetsIn = upcomingResetMs(normalized.weeklyResetsAt, now);

  if (
    weeklyRemainingPercent !== null &&
    weeklyRemainingPercent > 0 &&
    fiveHourResetsIn !== null &&
    fiveHourResetsIn <= settings.urgentResetMinutes * 60_000 &&
    effectiveRemainingPercent >= settings.urgentMinRemainingPercent
  ) {
    return { ...normalized, tier: "1A", status: "active" };
  }

  if (
    weeklyResetsIn !== null &&
    weeklyResetsIn <= settings.weeklyUrgentHours * 3_600_000 &&
    weeklyRemainingPercent !== null &&
    weeklyRemainingPercent >= settings.weeklyUrgentMinRemainingPercent
  ) {
    return { ...normalized, tier: "1B", status: "active" };
  }

  if (normalized.isShared) {
    return { ...normalized, tier: "2", status: "active" };
  }

  if (
    weeklyRemainingPercent !== null &&
    weeklyRemainingPercent <= settings.weeklyLowThresholdPercent &&
    (weeklyResetsIn === null || weeklyResetsIn > WEEKLY_URGENT_MS)
  ) {
    return { ...normalized, tier: "3B", status: "active" };
  }

  return { ...normalized, tier: "3A", status: "active" };
}

function cmpAscNullLast(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function cmpDescNullLast(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function normalActiveScore(account: Ranked, fiveHourResetsIn: number | null, now: number): number {
  const weeklyPressure = Math.min(1, (computeWeeklyPressure(account, now) ?? 0) / 4);
  const fiveHourUrgency =
    fiveHourResetsIn === null ? 0 : Math.max(0, 1 - fiveHourResetsIn / (300 * 60_000));
  return 0.6 * weeklyPressure + 0.4 * fiveHourUrgency;
}

export function compareRanked(a: Ranked, b: Ranked, now: number): number {
  // A reset can expire between ranking a snapshot and sorting it for display.
  const aStale = a.staleReset === true || hasExpiredReset(a, now);
  const bStale = b.staleReset === true || hasExpiredReset(b, now);
  if (aStale !== bStale) return aStale ? 1 : -1;
  const tierDiff = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
  if (tierDiff !== 0) return tierDiff;

  const a5hIn = upcomingResetMs(a.fiveHourResetsAt, now);
  const b5hIn = upcomingResetMs(b.fiveHourResetsAt, now);

  let diff = 0;
  switch (a.tier) {
    case "1A":
      diff =
        cmpAscNullLast(a5hIn, b5hIn) ||
        cmpDescNullLast(a.effectiveRemainingPercent, b.effectiveRemainingPercent) ||
        (a.isShared === b.isShared ? 0 : a.isShared ? -1 : 1);
      break;
    case "1B":
      diff = compareWeeklyPressure(a, b, now);
      break;
    case "2":
    case "3A":
      diff =
        (a.tier === "3A"
          ? normalActiveScore(b, b5hIn, now) - normalActiveScore(a, a5hIn, now)
          : 0) ||
        cmpAscNullLast(a5hIn, b5hIn) ||
        cmpDescNullLast(a.effectiveRemainingPercent, b.effectiveRemainingPercent);
      break;
    case "3B":
      diff =
        cmpDescNullLast(a.weeklyRemainingPercent, b.weeklyRemainingPercent) ||
        cmpAscNullLast(a5hIn, b5hIn);
      break;
    case "4":
      diff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      break;
  }

  return diff || accountKey(a).localeCompare(accountKey(b));
}

export function rankAccounts(accounts: Account[], settings: Settings, now: number): Ranked[] {
  return accounts
    .map((a) => rankAccount(a, settings, now))
    .sort((a, b) => compareRanked(a, b, now));
}

export function hasRecommendationQuota(account: Ranked, settings: Settings): boolean {
  return (
    account.tier !== "4" &&
    account.effectiveRemainingPercent !== null &&
    account.effectiveRemainingPercent > settings.recommendationQuotaThresholdPercent
  );
}
