import type { ModelQuotaPool } from "../providers/types";
import { type Account, accountKey, type Ranked } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import {
  compareRanked,
  computeEffectiveRemaining,
  hasExpiredReset,
  LOW_QUOTA_PERCENT,
  rankAccount,
  upcomingResetMs,
} from "./priority";

export type SelectionBucket =
  | "expiring_high_value"
  | "shared_healthy"
  | "personal_healthy"
  | "low_quota_fallback"
  | "ineligible";

export type SelectionCandidate = Ranked & {
  bucket: SelectionBucket;
  staleReset: boolean;
};

export type SelectionOptions = {
  projectConfiguredModel?: boolean;
  modelFilter?: string;
  excludeActive?: boolean;
};

export type SelectionResult = {
  candidates: SelectionCandidate[];
  best?: SelectionCandidate;
  active?: SelectionCandidate;
  staleKeys: string[];
};

export const BUCKET_ORDER: Record<SelectionBucket, number> = {
  expiring_high_value: 0,
  shared_healthy: 1,
  personal_healthy: 2,
  low_quota_fallback: 3,
  ineligible: 4,
};

const EXPIRING_FIVE_HOUR_MS = 30 * 60_000;
const EXPIRING_FIVE_HOUR_MIN_REMAINING_PERCENT = 25;
const EXPIRING_WEEKLY_MS = 6 * 3_600_000;
const EXPIRING_WEEKLY_MIN_REMAINING_PERCENT = 30;
const SHARED_WEEKLY_LAST_RESORT_PERCENT = 5;

function usedFromRemaining(remaining: number | null): number | null {
  if (remaining === null || !Number.isFinite(remaining)) return null;
  return Math.max(0, Math.min(100, 100 - remaining));
}

export function projectPool(account: Account, pool: ModelQuotaPool): Account {
  const effectiveRemainingPercent = computeEffectiveRemaining(
    pool.fiveHourRemainingPercent,
    pool.weeklyRemainingPercent,
  );
  return {
    ...account,
    fiveHourRemainingPercent: pool.fiveHourRemainingPercent,
    fiveHourUsedPercent: usedFromRemaining(pool.fiveHourRemainingPercent),
    fiveHourResetsAt: pool.fiveHourResetsAt,
    weeklyRemainingPercent: pool.weeklyRemainingPercent,
    weeklyUsedPercent: usedFromRemaining(pool.weeklyRemainingPercent),
    weeklyResetsAt: pool.weeklyResetsAt,
    effectiveRemainingPercent,
  };
}

export function findMatchingPool(account: Account, model: string): ModelQuotaPool | undefined {
  if (!account.modelPools?.length) return undefined;
  return (
    account.modelPools.find((pool) => pool.poolId === model) ??
    account.modelPools.find((pool) => pool.models.includes(model))
  );
}

export function boopQuota(account: Account, settings: Settings): Account {
  const choice = settings.providerModels[account.provider]?.replace(/^custom:/, "");
  if (!choice || choice === "auto-lightest" || !account.modelPools?.length) return account;
  const pool = findMatchingPool(account, choice);
  if (pool) return projectPool(account, pool);
  if (account.availableModels.includes(choice))
    return { ...account, readError: "No quota reading for the configured model" };
  return account;
}

function qualifyingReset(
  resetsAt: Account["fiveHourResetsAt"],
  remaining: number | null,
  now: number,
  maxTime: number,
  minRemaining: number,
): number | null {
  const time = upcomingResetMs(resetsAt, now);
  return time !== null && time <= maxTime && remaining !== null && remaining >= minRemaining
    ? time
    : null;
}

function expiringReset(account: Ranked, now: number): number | null {
  const fiveHour = qualifyingReset(
    account.fiveHourResetsAt,
    account.fiveHourRemainingPercent,
    now,
    EXPIRING_FIVE_HOUR_MS,
    EXPIRING_FIVE_HOUR_MIN_REMAINING_PERCENT,
  );
  const weekly = qualifyingReset(
    account.weeklyResetsAt,
    account.weeklyRemainingPercent,
    now,
    EXPIRING_WEEKLY_MS,
    EXPIRING_WEEKLY_MIN_REMAINING_PERCENT,
  );
  return fiveHour !== null && weekly !== null ? Math.min(fiveHour, weekly) : (fiveHour ?? weekly);
}

export function classifyBucket(account: Ranked, settings: Settings, now: number): SelectionBucket {
  const { fiveHourRemainingPercent, weeklyRemainingPercent, effectiveRemainingPercent } = account;
  if (
    account.excludedFromAutoBoop ||
    account.readError ||
    account.status !== "active" ||
    account.staleReset ||
    hasExpiredReset(account, now) ||
    fiveHourRemainingPercent === 0 ||
    weeklyRemainingPercent === 0
  ) {
    return "ineligible";
  }
  if (
    account.isShared &&
    weeklyRemainingPercent !== null &&
    weeklyRemainingPercent < SHARED_WEEKLY_LAST_RESORT_PERCENT
  ) {
    return effectiveRemainingPercent !== null && effectiveRemainingPercent > 0
      ? "low_quota_fallback"
      : "ineligible";
  }
  if (
    (fiveHourRemainingPercent === null || fiveHourRemainingPercent > 0) &&
    (weeklyRemainingPercent === null || weeklyRemainingPercent > 0) &&
    expiringReset(account, now) !== null
  ) {
    return "expiring_high_value";
  }
  if (
    account.isShared &&
    fiveHourRemainingPercent !== null &&
    fiveHourRemainingPercent >= settings.sharedMinRemainingPercent &&
    (weeklyRemainingPercent === null || weeklyRemainingPercent > 0)
  ) {
    return "shared_healthy";
  }
  if (
    !account.isShared &&
    effectiveRemainingPercent !== null &&
    effectiveRemainingPercent >= LOW_QUOTA_PERCENT
  ) {
    return "personal_healthy";
  }
  return effectiveRemainingPercent !== null && effectiveRemainingPercent > 0
    ? "low_quota_fallback"
    : "ineligible";
}

export function toSelectionCandidate(
  account: Ranked,
  settings: Settings,
  now: number,
): SelectionCandidate {
  const staleReset = account.staleReset === true || hasExpiredReset(account, now);
  const candidate = { ...account, staleReset };
  return { ...candidate, bucket: classifyBucket(candidate, settings, now) };
}

function compareKnownFirst(a: number | null, b: number | null, descending = false): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return descending ? b - a : a - b;
}

export function compareSelectionCandidates(
  a: SelectionCandidate,
  b: SelectionCandidate,
  now: number,
): number {
  const bucket = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
  if (bucket !== 0) return bucket;

  let order: number;
  switch (a.bucket) {
    case "expiring_high_value":
      order =
        Number(b.isShared) - Number(a.isShared) ||
        compareKnownFirst(expiringReset(a, now), expiringReset(b, now)) ||
        compareKnownFirst(a.effectiveRemainingPercent, b.effectiveRemainingPercent, true);
      break;
    case "shared_healthy":
      order =
        compareKnownFirst(
          upcomingResetMs(a.fiveHourResetsAt, now),
          upcomingResetMs(b.fiveHourResetsAt, now),
        ) || compareKnownFirst(a.fiveHourRemainingPercent, b.fiveHourRemainingPercent, true);
      break;
    case "low_quota_fallback":
      order =
        Number(b.isShared) - Number(a.isShared) ||
        compareKnownFirst(a.effectiveRemainingPercent, b.effectiveRemainingPercent, true) ||
        compareKnownFirst(
          upcomingResetMs(a.fiveHourResetsAt, now),
          upcomingResetMs(b.fiveHourResetsAt, now),
        );
      break;
    default:
      return compareRanked(a, b, now);
  }
  return order || accountKey(a).localeCompare(accountKey(b));
}

export function selectBestAccount(
  accounts: Account[],
  settings: Settings,
  now: number,
  options: SelectionOptions = {},
): SelectionResult {
  const candidates: SelectionCandidate[] = [];
  for (const account of accounts) {
    let projected = account;
    if (options.modelFilter) {
      const pool = findMatchingPool(account, options.modelFilter);
      if (pool) projected = projectPool(account, pool);
      else if (!account.availableModels.includes(options.modelFilter)) continue;
    } else if (options.projectConfiguredModel) {
      projected = boopQuota(account, settings);
    }
    candidates.push(toSelectionCandidate(rankAccount(projected, settings, now), settings, now));
  }
  candidates.sort((a, b) => compareSelectionCandidates(a, b, now));

  const best = candidates.find(
    (account) =>
      account.bucket !== "ineligible" && (!options.excludeActive || !account.isActiveInOrca),
  );
  const active = candidates.find(
    (account) => account.isActiveInOrca && (!best || account.provider === best.provider),
  );
  return {
    candidates,
    best,
    active,
    staleKeys: candidates.filter((account) => account.staleReset).map(accountKey),
  };
}
