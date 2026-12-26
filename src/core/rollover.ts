import { type Account, accountKey } from "../shared/protocol";
import type { BloopStrategyMode, ProviderStrategy, Settings } from "../shared/settings";
import { type CycleRecord, isReadableQuota, isUnstarted, parseMs, shouldBoop } from "./guard";

const MINUTE_MS = 60_000;
const WINDOW_MS = 300 * MINUTE_MS;

type RolloverEntry = {
  key: string;
  status: "ready" | "queued";
  nextBoopAt: number;
  gapMinutes: number;
};

export type RolloverPlan = {
  mode: BloopStrategyMode;
  gapMinutes: number;
  eligibleCount: number;
  entries: Map<string, RolloverEntry>;
};

export function upcomingResetMs(resetsAt: Account["fiveHourResetsAt"], now: number): number | null {
  const reset = parseMs(resetsAt);
  return reset !== null && reset > now ? reset - now : null;
}

export function computeWeeklyPressure(account: Account, now: number): number | null {
  const remaining = account.weeklyRemainingPercent;
  const reset = upcomingResetMs(account.weeklyResetsAt, now);
  if (remaining === null || !Number.isFinite(remaining) || remaining <= 0 || reset === null)
    return null;
  return remaining / Math.max(0.25, reset / 3_600_000);
}

export function compareWeeklyPressure(a: Account, b: Account, now: number): number {
  const pressureA = computeWeeklyPressure(a, now) ?? 0;
  const pressureB = computeWeeklyPressure(b, now) ?? 0;
  const resetA = upcomingResetMs(a.weeklyResetsAt, now) ?? Infinity;
  const resetB = upcomingResetMs(b.weeklyResetsAt, now) ?? Infinity;
  return (
    pressureB - pressureA ||
    resetA - resetB ||
    (b.weeklyRemainingPercent ?? -1) - (a.weeklyRemainingPercent ?? -1)
  );
}

export function resolveProviderStrategy(provider: string, settings: Settings): ProviderStrategy {
  if (Object.hasOwn(settings.providerStrategies, provider))
    return settings.providerStrategies[provider];
  return settings.staggeredBoopMinutes > 0
    ? { mode: "rollover", manualGapMinutes: settings.staggeredBoopMinutes }
    : { mode: "instant" };
}

export function computeRolloverPlan(
  provider: string,
  accounts: readonly Account[],
  settings: Settings,
  ledger: Readonly<Record<string, CycleRecord>>,
  now: number,
): RolloverPlan {
  const strategy = resolveProviderStrategy(provider, settings);
  const plan: RolloverPlan = {
    mode: strategy.mode,
    gapMinutes: 0,
    eligibleCount: 0,
    entries: new Map(),
  };
  const occupiedStarts: number[] = [];
  const idle: Account[] = [];

  for (const account of accounts) {
    if (
      account.provider !== provider ||
      account.isShared ||
      account.excludedFromAutoBoop ||
      account.rolloverEligible === false
    )
      continue;
    const key = accountKey(account);
    if (!isReadableQuota(account)) continue;
    const record = ledger[key];
    const lastBoopAt = record?.lastBoopAt ?? account.rolloverLastBoopAt;
    const recent = lastBoopAt !== undefined && lastBoopAt <= now && now - lastBoopAt < WINDOW_MS;
    if (!isUnstarted(account, now)) {
      plan.eligibleCount++;
      const reset = upcomingResetMs(account.fiveHourResetsAt, now);
      if (reset !== null) occupiedStarts.push(now + reset - WINDOW_MS);
      else if (recent) occupiedStarts.push(lastBoopAt);
      continue;
    }

    const guard = shouldBoop(account, settings, now, {
      supportsIsolatedProfile: true,
      providerActive: false,
      record,
    });
    const anchored = recent && !account.needsCheck && !record?.needsCheck;
    if (anchored) occupiedStarts.push(lastBoopAt);
    const cycleBlocked =
      guard.reason === "already_booped_cycle" ||
      guard.reason === "needs_check" ||
      (guard.eligible && account.rolloverCycleBlocked);
    if (guard.eligible && !cycleBlocked) {
      idle.push(account);
      plan.eligibleCount++;
    } else if (guard.reason === "cooldown" || (anchored && cycleBlocked)) {
      plan.eligibleCount++;
    }
  }

  if (strategy.mode !== "rollover" || plan.eligibleCount <= 1) return plan;
  plan.gapMinutes =
    strategy.manualGapMinutes ?? Math.max(1, Math.min(180, Math.floor(300 / plan.eligibleCount)));
  const gapMs = plan.gapMinutes * MINUTE_MS;
  occupiedStarts.sort((a, b) => a - b);
  idle.sort(
    (a, b) => compareWeeklyPressure(a, b, now) || accountKey(a).localeCompare(accountKey(b)),
  );

  let cursor = now;
  for (const account of idle) {
    for (const start of occupiedStarts) {
      if (Math.abs(cursor - start) < gapMs) cursor = start + gapMs;
    }
    const key = accountKey(account);
    plan.entries.set(key, {
      key,
      status: cursor === now ? "ready" : "queued",
      nextBoopAt: cursor,
      gapMinutes: plan.gapMinutes,
    });
    cursor += gapMs;
  }
  return plan;
}
