import type { Account } from "../shared/protocol";
import type { Settings } from "../shared/settings";

export const IDLE_RESET_THRESHOLD_MS = 299 * 60_000;
export const WEEKLY_URGENT_MS = 24 * 60 * 60_000;

export type CycleRecord = {
  lastBoopAt: number;
  lastCycleKey: string;
  needsCheck?: boolean;
};

export type GuardReason =
  | "ok"
  | "forced"
  | "excluded"
  | "read_error"
  | "unreadable_quota"
  | "weekly_exhausted"
  | "weekly_too_low"
  | "not_idle"
  | "cooldown"
  | "already_booped_cycle"
  | "needs_check"
  | "skipped_active_session";

export type GuardOptions = {
  force?: boolean;
  /** True = active session, false = confirmed idle, null/undefined = unknown (fail closed). */
  providerActive?: boolean | null;
  supportsIsolatedProfile?: boolean;
  record?: CycleRecord;
};

export type GuardResult = {
  eligible: boolean;
  reason: GuardReason;
  cycleKey: string;
};

export function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function isReadableQuota(
  account: Pick<Account, "readError" | "fiveHourUsedPercent" | "fiveHourResetsAt">,
): boolean {
  if (account.readError) return false;
  if (
    typeof account.fiveHourUsedPercent === "number" &&
    Number.isFinite(account.fiveHourUsedPercent)
  ) {
    return true;
  }
  return parseMs(account.fiveHourResetsAt) !== null;
}

export function isUnstarted(
  account: Pick<Account, "provider" | "fiveHourUsedPercent" | "fiveHourResetsAt">,
  now: number,
): boolean {
  const resetsAtMs = parseMs(account.fiveHourResetsAt);
  const resetInMs = resetsAtMs === null ? null : resetsAtMs - now;
  // A running window can round usage down to zero.
  if (
    (account.provider === "codex" || account.provider === "antigravity") &&
    resetInMs !== null &&
    resetInMs > 0 &&
    resetInMs < IDLE_RESET_THRESHOLD_MS
  )
    return false;
  if (account.fiveHourUsedPercent === 0) return true;
  return resetInMs !== null && resetInMs >= IDLE_RESET_THRESHOLD_MS;
}

/**
 * Derive a cycle key that stays stable across shifting idle placeholders
 * (e.g., Antigravity's updatedAt + 300m - 1s) and rolls over on real reset boundaries.
 */
export function deriveCycleKey(account: Pick<Account, "fiveHourResetsAt">, now: number): string {
  const resetsAtMs = parseMs(account.fiveHourResetsAt);
  if (resetsAtMs !== null && resetsAtMs - now < IDLE_RESET_THRESHOLD_MS) {
    return `reset:${new Date(resetsAtMs).toISOString()}`;
  }
  return "idle";
}

export function shouldBoop(
  account: Account,
  settings: Settings,
  now: number,
  options: GuardOptions = {},
): GuardResult {
  const cycleKey = deriveCycleKey(account, now);
  if (options.supportsIsolatedProfile === false && options.providerActive !== false)
    return { eligible: false, reason: "skipped_active_session", cycleKey };
  if (options.force) {
    return { eligible: true, reason: "forced", cycleKey };
  }
  if (account.excludedFromAutoBoop) {
    return { eligible: false, reason: "excluded", cycleKey };
  }
  if (account.readError) {
    return { eligible: false, reason: "read_error", cycleKey };
  }
  if (!isReadableQuota(account)) {
    return { eligible: false, reason: "unreadable_quota", cycleKey };
  }

  const idle = isUnstarted(account, now);
  const record = options.record;
  const cooldownMs = settings.cooldownMinutes * 60_000;

  if (!idle) {
    return { eligible: false, reason: "not_idle", cycleKey };
  }
  if (account.needsCheck || record?.needsCheck) {
    return { eligible: false, reason: "needs_check", cycleKey };
  }

  if (
    account.weeklyRemainingPercent === null &&
    (account.lastKnownQuota?.weekly || account.weeklyLastResetAt)
  ) {
    return { eligible: false, reason: "unreadable_quota", cycleKey };
  }
  if (account.weeklyRemainingPercent === 0) {
    return { eligible: false, reason: "weekly_exhausted", cycleKey };
  }
  if (
    account.weeklyRemainingPercent !== null &&
    account.weeklyRemainingPercent <= settings.autoBoopMinWeeklyPercent
  ) {
    const weeklyResetMs = parseMs(account.weeklyResetsAt);
    // Fail closed when weekly reset timestamp is unreadable.
    const weeklyResetsInMs =
      weeklyResetMs === null ? Number.POSITIVE_INFINITY : weeklyResetMs - now;
    if (weeklyResetsInMs > WEEKLY_URGENT_MS) {
      return { eligible: false, reason: "weekly_too_low", cycleKey };
    }
  }

  if (typeof account.cooldownUntil === "number" && account.cooldownUntil > now) {
    return { eligible: false, reason: "cooldown", cycleKey };
  }
  if (record) {
    const elapsed = now - record.lastBoopAt;
    if (elapsed < cooldownMs) {
      return { eligible: false, reason: "cooldown", cycleKey };
    }
    if (record.lastCycleKey === cycleKey) {
      return {
        eligible: false,
        reason: cycleKey === "idle" ? "needs_check" : "already_booped_cycle",
        cycleKey,
      };
    }
  }

  return { eligible: true, reason: "ok", cycleKey };
}

export function reconcileNeedsCheck(
  account: Account,
  record: CycleRecord | undefined,
  now: number,
  cooldownMinutes: number,
): CycleRecord | undefined {
  if (!record) return undefined;
  if (!isReadableQuota(account)) return record;
  if (!isUnstarted(account, now)) {
    // Confirmed activity ends the idle cycle. A subsequent idle window can be primed.
    return {
      ...record,
      lastCycleKey:
        parseMs(account.fiveHourResetsAt) === null ? "active" : deriveCycleKey(account, now),
      needsCheck: false,
    };
  }
  const cooldownMs = cooldownMinutes * 60_000;
  if (
    !record.needsCheck &&
    (record.lastCycleKey === "idle" || record.lastCycleKey === deriveCycleKey(account, now)) &&
    now - record.lastBoopAt >= cooldownMs
  ) {
    return { ...record, needsCheck: true };
  }
  return record;
}

export function recordBoopAttempt(cycleKey: string, now: number): CycleRecord {
  return { lastBoopAt: now, lastCycleKey: cycleKey, needsCheck: false };
}

function parseClockMinutes(hhmm: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isWithinActiveHours(now: number, start: string, end: string): boolean {
  const startMin = parseClockMinutes(start);
  const endMin = parseClockMinutes(end);
  const date = new Date(now);
  const current = date.getHours() * 60 + date.getMinutes();
  if (startMin <= endMin) {
    return current >= startMin && current <= endMin;
  }
  // Overnight window, e.g. 22:00 -> 06:00.
  return current >= startMin || current <= endMin;
}
