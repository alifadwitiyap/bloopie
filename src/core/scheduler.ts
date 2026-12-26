import { type Account, accountKey } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { type CycleRecord, IDLE_RESET_THRESHOLD_MS, isWithinActiveHours, parseMs } from "./guard";
import { computeRolloverPlan } from "./rollover";

export function shouldStaggerBoop(
  account: Account,
  accounts: readonly Account[],
  ledger: Readonly<Record<string, CycleRecord>>,
  now: number,
  staggeredBoopMinutes: number,
): boolean {
  if (account.isShared || staggeredBoopMinutes <= 0) return false;
  const cutoff = now - staggeredBoopMinutes * 60_000;
  return accounts.some((other) => {
    if (
      other.provider !== account.provider ||
      other.isShared ||
      other.accountId === account.accountId
    )
      return false;
    const record = ledger[accountKey(other)];
    return !!record && record.lastBoopAt > cutoff;
  });
}

// Node.js setTimeout clamps delays above 2^31 - 1 ms (~24.8 days).
export const MAX_TIMEOUT_MS = 2_147_483_647;
const KEEP_WARM_INTERVAL_MS = 7.5 * 60_000;
const KEEP_WARM_POLL_GAP_MS = 60_000;

export type DueOutcome = "done" | "retry" | "deferred";

export type ResetTarget = {
  key: string;
  targetIso: string;
  fireAt: number;
};

export type SchedulerDeps = {
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  onDue: (
    target: ResetTarget,
    context: { isRetry: boolean; inActiveHours: boolean },
  ) => Promise<DueOutcome>;
  onPoll: (context: { reason: "poll" | "wake"; inActiveHours: boolean }) => Promise<void>;
  onKeepWarm?: () => Promise<void>;
  isKeepWarmBusy?: () => boolean;
};

export function computeNextTargets(
  accounts: Account[],
  settings: Settings,
  now: number,
  ledger: Readonly<Record<string, CycleRecord>> = {},
): ResetTarget[] {
  const bufferMs = settings.postResetBufferMinutes * 60_000;
  const targets = new Map<string, ResetTarget>();

  for (const account of accounts) {
    if (account.excludedFromAutoBoop || account.readError) continue;

    const candidates: { iso: string; fireAt: number }[] = [];
    const fiveMs = parseMs(account.fiveHourResetsAt);
    // Ignore shifting idle placeholders (>= 4h 59m); fallback polling handles idle accounts.
    if (
      fiveMs !== null &&
      fiveMs > now &&
      fiveMs - now < IDLE_RESET_THRESHOLD_MS &&
      account.fiveHourResetsAt
    ) {
      candidates.push({ iso: account.fiveHourResetsAt, fireAt: fiveMs + bufferMs });
    }

    const weeklyMs = parseMs(account.weeklyResetsAt);
    if (
      weeklyMs !== null &&
      weeklyMs > now &&
      account.weeklyResetsAt &&
      account.weeklyRemainingPercent !== null &&
      account.weeklyRemainingPercent <= settings.autoBoopMinWeeklyPercent
    ) {
      candidates.push({ iso: account.weeklyResetsAt, fireAt: weeklyMs + bufferMs });
    }

    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.fireAt - b.fireAt);
    const earliest = candidates[0];
    const key = accountKey(account);
    targets.set(key, { key, targetIso: earliest.iso, fireAt: earliest.fireAt });
  }

  for (const provider of new Set(accounts.map((account) => account.provider))) {
    const plan = computeRolloverPlan(provider, accounts, settings, ledger, now);
    for (const entry of plan.entries.values()) {
      if (
        entry.status !== "queued" ||
        (targets.get(entry.key)?.fireAt ?? Infinity) <= entry.nextBoopAt
      )
        continue;
      targets.set(entry.key, {
        key: entry.key,
        targetIso: new Date(entry.nextBoopAt).toISOString(),
        fireAt: entry.nextBoopAt,
      });
    }
  }

  return [...targets.values()].sort((a, b) => a.fireAt - b.fireAt);
}

export class DynamicScheduler {
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private readonly onDue: SchedulerDeps["onDue"];
  private readonly onPoll: SchedulerDeps["onPoll"];
  private readonly onKeepWarm: SchedulerDeps["onKeepWarm"];
  private readonly isKeepWarmBusy: SchedulerDeps["isKeepWarmBusy"];

  private settings: Settings;
  private accounts: Account[] = [];
  private ledger: Readonly<Record<string, CycleRecord>> = {};
  private timers = new Map<string, unknown>();
  private pending = new Map<string, ResetTarget>();
  private pollHandle: unknown = null;
  private nextPollAt = Infinity;
  private keepWarmHandle: unknown = null;
  private keepWarmRunning = false;
  private retries = new Map<string, ResetTarget>();
  private armedSignature = "";
  private lastCheckAt: number;
  private stopped = false;

  constructor(settings: Settings, deps: SchedulerDeps, initialLastCheckAt?: number) {
    this.settings = settings;
    this.now = deps.now ?? (() => Date.now());
    this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn =
      deps.clearTimeoutFn ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      deps.clearIntervalFn ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
    this.onDue = deps.onDue;
    this.onPoll = deps.onPoll;
    this.onKeepWarm = deps.onKeepWarm;
    this.isKeepWarmBusy = deps.isKeepWarmBusy;
    this.lastCheckAt = initialLastCheckAt ?? this.now();
  }

  update(
    settings: Settings,
    accounts: Account[],
    ledger: Readonly<Record<string, CycleRecord>> = {},
  ): void {
    const changePoll =
      this.pollHandle === null ||
      settings.pollIntervalMinutes !== this.settings.pollIntervalMinutes;
    this.settings = settings;
    this.accounts = accounts;
    this.ledger = ledger;
    if (this.stopped) return;
    if (changePoll) this.armPoll();
    if (this.onKeepWarm && this.keepWarmHandle === null) {
      this.keepWarmHandle = this.setIntervalFn(() => void this.keepWarm(), KEEP_WARM_INTERVAL_MS);
    }
    this.armTargets();
  }

  awaitingVerification(key: string) {
    const target = this.pending.get(key);
    const now = this.now();
    return (
      this.retries.has(key) ||
      (!!target && target.fireAt > now && Date.parse(target.targetIso) <= now)
    );
  }

  markChecked(at = this.now()): void {
    this.lastCheckAt = at;
  }

  async onWakeEvent(): Promise<boolean> {
    if (this.stopped) return false;
    const now = this.now();
    const pollMs = this.settings.pollIntervalMinutes * 60_000;
    if (now - this.lastCheckAt < pollMs) return false;
    this.lastCheckAt = now;
    await this.onPoll({
      reason: "wake",
      inActiveHours: isWithinActiveHours(
        now,
        this.settings.activeHoursStart,
        this.settings.activeHoursEnd,
      ),
    });
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.clearTargets();
    if (this.pollHandle !== null) {
      this.clearIntervalFn(this.pollHandle);
      this.pollHandle = null;
    }
    if (this.keepWarmHandle !== null) {
      this.clearIntervalFn(this.keepWarmHandle);
      this.keepWarmHandle = null;
    }
  }

  private armPoll(): void {
    if (this.pollHandle !== null) {
      this.clearIntervalFn(this.pollHandle);
      this.pollHandle = null;
    }
    const pollMs = this.settings.pollIntervalMinutes * 60_000;
    this.nextPollAt = this.now() + pollMs;
    this.pollHandle = this.setIntervalFn(() => {
      if (this.stopped) return;
      const now = this.now();
      this.nextPollAt = now + pollMs;
      this.lastCheckAt = now;
      void this.onPoll({
        reason: "poll",
        inActiveHours: isWithinActiveHours(
          now,
          this.settings.activeHoursStart,
          this.settings.activeHoursEnd,
        ),
      });
    }, pollMs);
  }

  private async keepWarm(): Promise<void> {
    const now = this.now();
    if (
      this.stopped ||
      !this.onKeepWarm ||
      this.keepWarmRunning ||
      !isWithinActiveHours(now, this.settings.activeHoursStart, this.settings.activeHoursEnd) ||
      this.nextPollAt - now <= KEEP_WARM_POLL_GAP_MS ||
      now - this.lastCheckAt <= KEEP_WARM_POLL_GAP_MS ||
      this.isKeepWarmBusy?.()
    )
      return;

    this.keepWarmRunning = true;
    try {
      await this.onKeepWarm();
    } catch {
      // Later ticks can retry a failed background refresh.
    } finally {
      this.keepWarmRunning = false;
    }
  }

  private clearTargets(): void {
    for (const handle of this.timers.values()) {
      this.clearTimeoutFn(handle);
    }
    this.timers.clear();
    this.armedSignature = "";
  }

  private armTargets(): void {
    if (!this.settings.autoBoopEnabled) {
      this.clearTargets();
      this.retries.clear();
      this.pending.clear();
      return;
    }
    const now = this.now();
    const targets = computeNextTargets(this.accounts, this.settings, now, this.ledger);
    // A poll inside the post-reset buffer must not cancel the pending verification.
    for (const [key, target] of this.pending) {
      if (target.fireAt <= now && this.timers.has(key)) continue;
      if (Date.parse(target.targetIso) > now || target.fireAt <= now) this.pending.delete(key);
    }
    for (const target of targets)
      if (!this.pending.has(target.key)) this.pending.set(target.key, target);
    const signature = [...this.pending.values(), ...this.retries.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((target) => `${target.key}|${target.targetIso}|${target.fireAt}`)
      .join(";");
    const nowForVerification = this.now();
    const needsVerificationRearm = [...this.pending.values()].some(
      (target) =>
        Date.parse(target.targetIso) <= nowForVerification && target.fireAt > nowForVerification,
    );
    if (
      !needsVerificationRearm &&
      signature === this.armedSignature &&
      this.timers.size === this.pending.size + this.retries.size
    )
      return;
    this.clearTargets();
    this.armedSignature = signature;
    for (const target of this.pending.values())
      if (!this.retries.has(target.key)) this.scheduleTarget(target, false);
    for (const retry of this.retries.values()) this.scheduleTarget(retry, true);
  }

  private scheduleTarget(target: ResetTarget, isRetry: boolean): void {
    const existing = this.timers.get(target.key);
    if (existing !== undefined) this.clearTimeoutFn(existing);

    const delay = Math.max(0, target.fireAt - this.now());
    if (delay > MAX_TIMEOUT_MS) {
      // Re-arm chunked delay so long weekly resets never overflow 32-bit timer limits.
      const handle = this.setTimeoutFn(() => {
        if (!this.stopped) this.scheduleTarget(target, isRetry);
      }, MAX_TIMEOUT_MS);
      this.timers.set(target.key, handle);
      return;
    }

    const handle = this.setTimeoutFn(() => {
      this.timers.delete(target.key);
      this.pending.delete(target.key);
      if (this.stopped) return;
      void this.fireTarget(target, isRetry);
    }, delay);
    this.timers.set(target.key, handle);
  }

  private async fireTarget(target: ResetTarget, isRetry: boolean): Promise<void> {
    const now = this.now();
    this.lastCheckAt = now;
    const inActiveHours = isWithinActiveHours(
      now,
      this.settings.activeHoursStart,
      this.settings.activeHoursEnd,
    );
    if (isRetry) this.retries.delete(target.key);
    const outcome = await this.onDue(target, { isRetry, inActiveHours });
    if (this.stopped) return;

    if (outcome === "retry" && !isRetry) {
      const retryDelayMs = 2 * 60_000;
      const retry = { ...target, fireAt: this.now() + retryDelayMs };
      this.retries.set(target.key, retry);
      this.scheduleTarget(retry, true);
      return;
    }
  }
}
