import { setTimeout as delay } from "node:timers/promises";
import type { ProviderAdapter } from "../providers/types";
import { type Account, accountKey } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { isWithinActiveHours, recordBoopAttempt, shouldBoop } from "./guard";
import {
  crossedQuotaReset,
  newestQuotaReadingAt,
  type QuotaAttempt,
  quotaAttemptAfter,
} from "./quota-refresh";
import { computeRolloverPlan, resolveProviderStrategy } from "./rollover";
import { resolveBoopModel } from "./runner-core";
import { boopQuota } from "./selector";
import type { PendingStealthRestore, PersistedState } from "./state";

const PROVIDER = "antigravity";
const IDLE_GRACE_MS = 60_000;
export const STEALTH_IDLE_SAMPLE_INTERVAL_MS = 5_000;
const MAX_SAMPLE_GAP_MS = 2 * STEALTH_IDLE_SAMPLE_INTERVAL_MS;
const IDLE_STATUS = "Refresh All is available after Antigravity has been idle for one minute.";
const RESTORE_STATUS = "Waiting for Orca to confirm the Antigravity account selection.";

export type StealthTiming = {
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export function isSensitiveFailure(reason: unknown): boolean {
  return /\b429\b|rate[ _-]*limit|too many requests|captcha|challenge|sign[ _-]*in|signed[ _-]*out|unauthorized|forbidden|expired/i.test(
    String(reason),
  );
}

type Dependencies = StealthTiming & {
  now?: () => number;
  detectActive: () => Promise<boolean | null>;
  /** Return a freshly verified selection, or null if it cannot be verified. */
  getActiveAccountId: () => Promise<string | null>;
  selectAccount: (accountId: string) => Promise<{ ok: boolean; error?: string; reason?: string }>;
  getAccounts: () => readonly Account[];
  getSettings: () => Settings;
  getState: () => PersistedState;
  persist: () => Promise<void>;
  /** Read the selected account, confirm stillCurrent() before saving, and return its fresh snapshot. */
  refreshQuota: (
    account: Account,
    stillCurrent: () => Promise<boolean>,
    signal: AbortSignal,
  ) => Promise<Account | null>;
  sendBoop: ProviderAdapter["sendBoop"];
  onChange?: () => void;
};

type SweepResult = { allowAutoSwitch: boolean; refreshed: number };
type RestoreResult = "origin" | "external" | "pending";

export class StealthRefreshCoordinator {
  private idleSince?: number;
  private lastIdleSample?: number;
  private idleSample?: Promise<boolean>;
  private sweepAbort?: AbortController;
  private generation = 0;
  private running = false;
  private readonly attempts = new Map<string, QuotaAttempt>();
  private readonly refreshedAt = new Map<string, number>();
  private readonly now: () => number;
  private transaction?: PendingStealthRestore;
  private probe?: Account;
  private message?: string;

  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now;
  }

  private jitter(ms: number, fraction: number): number {
    return Math.round(ms * (1 - fraction + 2 * fraction * (this.deps.random ?? Math.random)()));
  }

  nextAutoSweepAt(): number {
    return (
      this.now() +
      this.jitter(this.deps.getSettings().antigravityStealthRefreshIntervalMinutes * 60_000, 0.25)
    );
  }

  private async pause(): Promise<boolean> {
    const controller = new AbortController();
    this.sweepAbort = controller;
    const { signal } = controller;
    try {
      const ms = this.jitter(2250, 1 / 3);
      if (this.deps.sleep) await this.deps.sleep(ms, signal);
      else await delay(ms, undefined, { signal });
      return !signal.aborted;
    } catch (error) {
      if (!signal.aborted) throw error;
      return false;
    } finally {
      this.sweepAbort = undefined;
    }
  }

  get active(): PendingStealthRestore | undefined {
    return this.transaction;
  }

  get probing(): Account | undefined {
    return this.probe;
  }

  get status(): string | undefined {
    return this.message;
  }

  retryAt(key: string): number | undefined {
    const retryAt = this.attempts.get(key)?.retryAt;
    return retryAt !== undefined && retryAt > this.now() ? retryAt : undefined;
  }

  cancel(): void {
    this.generation++;
    this.sweepAbort?.abort();
  }

  sampleIdle(): Promise<boolean> {
    this.idleSample ??= this.observeIdle().finally(() => {
      this.idleSample = undefined;
    });
    return this.idleSample;
  }

  private async observeIdle(): Promise<boolean> {
    const sampledAt = this.now();
    const active = await this.deps.detectActive().catch(() => null);
    const observedAt = this.now();
    if (active !== false || observedAt < sampledAt || observedAt - sampledAt > MAX_SAMPLE_GAP_MS) {
      this.idleSince = undefined;
      this.lastIdleSample = undefined;
      this.sweepAbort?.abort();
      return false;
    }
    if (
      this.lastIdleSample === undefined ||
      sampledAt < this.lastIdleSample ||
      observedAt - this.lastIdleSample > MAX_SAMPLE_GAP_MS
    )
      this.idleSince = observedAt;
    this.lastIdleSample = observedAt;
    const confirmed = this.idleConfirmed();
    if (!confirmed) this.sweepAbort?.abort();
    else if (this.message === IDLE_STATUS) this.setStatus(undefined);
    return confirmed;
  }

  private idleConfirmed(): boolean {
    const now = this.now();
    return (
      this.idleSince !== undefined &&
      this.lastIdleSample !== undefined &&
      now >= this.lastIdleSample &&
      now - this.lastIdleSample <= MAX_SAMPLE_GAP_MS &&
      now - this.idleSince >= IDLE_GRACE_MS
    );
  }

  private setStatus(message: string | undefined): void {
    if (this.message === message) return;
    this.message = message;
    this.deps.onChange?.();
  }

  private async selected(): Promise<string | null> {
    return this.deps.getActiveAccountId().catch(() => null);
  }

  private async select(id: string): Promise<boolean> {
    return (await this.deps.selectAccount(id).catch(() => null))?.ok === true;
  }

  // Call under the worker's account mutation and disk lock.
  async recover(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const journal = this.deps.getState().pendingStealthRestore;
      if (!journal) return true;
      const restored = await this.restore(journal);
      this.setStatus(restored === "pending" ? RESTORE_STATUS : undefined);
      return restored !== "pending";
    } finally {
      this.running = false;
    }
  }

  private async restore(
    journal: PendingStealthRestore,
    externalSelection = false,
    targetWasConfirmed = false,
  ): Promise<RestoreResult> {
    let result: RestoreResult = externalSelection ? "external" : "pending";
    let restoring = false;
    for (let attempt = 0; result === "pending" && attempt <= 3; attempt++) {
      const active = await this.selected();
      if (active === journal.originAccountId) {
        // An origin selected before our restore also ends the manual batch.
        result = targetWasConfirmed && !restoring ? "external" : "origin";
      } else if (active !== null && active !== journal.targetAccountId) result = "external";
      else if (active === journal.targetAccountId && attempt < 3) {
        restoring = true;
        await this.select(journal.originAccountId);
      }
    }
    if (result !== "pending") {
      const state = this.deps.getState();
      delete state.pendingStealthRestore;
      try {
        await this.deps.persist();
      } catch {
        state.pendingStealthRestore = journal;
        return "pending";
      }
    }
    return result;
  }

  // Keep the caller's account mutation and disk lock through restore.
  async run(mode: "auto" | "manual"): Promise<SweepResult> {
    if (this.running) return { allowAutoSwitch: false, refreshed: 0 };
    if (this.deps.getState().pendingStealthRestore) {
      await this.recover();
      return { allowAutoSwitch: false, refreshed: 0 };
    }
    this.running = true;
    const generation = this.generation;
    const cancelled = () => generation !== this.generation;
    let refreshed = 0;
    try {
      const settings = this.deps.getSettings();
      const now = this.now();
      if (
        mode === "auto" &&
        (!settings.antigravityStealthRefreshEnabled ||
          !isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd))
      )
        return { allowAutoSwitch: true, refreshed };

      const accounts = this.deps.getAccounts().filter((account) => account.provider === PROVIDER);
      const origins = accounts.filter((account) => account.isActiveInOrca);
      const origin = origins.length === 1 ? origins[0] : undefined;
      const targets = accounts
        .filter(
          (account) => !account.isActiveInOrca && this.retryAt(accountKey(account)) === undefined,
        )
        .filter((account) => {
          if (mode === "manual") return true;
          const last = this.readingAt(account);
          return now - last >= 45 * 60_000 || crossedQuotaReset(account, now, last);
        })
        .sort((a, b) => this.readingAt(a) - this.readingAt(b));
      if (mode === "manual") this.setStatus(undefined);
      if (!origin || !targets.length) {
        if (!origin && mode === "manual") this.setStatus(RESTORE_STATUS);
        return { allowAutoSwitch: true, refreshed };
      }

      for (const target of mode === "auto" ? targets.slice(0, 1) : targets) {
        if (cancelled()) return { allowAutoSwitch: false, refreshed };
        if (target !== targets[0] && (!(await this.pause()) || cancelled()))
          return { allowAutoSwitch: false, refreshed };
        if (!(await this.sampleIdle())) {
          if (mode === "manual") this.setStatus(IDLE_STATUS);
          return { allowAutoSwitch: mode === "auto" && !cancelled(), refreshed };
        }
        const selected = await this.selected();
        if (cancelled() || selected !== origin.accountId) {
          if (!cancelled() && mode === "manual") this.setStatus(RESTORE_STATUS);
          return { allowAutoSwitch: false, refreshed };
        }
        const result = await this.sweep(origin, target);
        if (result.refreshed) refreshed++;
        if (!result.canContinue) return { allowAutoSwitch: false, refreshed };
      }
      return { allowAutoSwitch: !cancelled(), refreshed };
    } finally {
      this.running = false;
    }
  }

  private readingAt(account: Account): number {
    return Math.max(
      newestQuotaReadingAt(account),
      this.refreshedAt.get(accountKey(account)) ?? -Infinity,
    );
  }

  private async sweep(origin: Account, target: Account) {
    const key = accountKey(target);
    const journal: PendingStealthRestore = {
      provider: PROVIDER,
      originAccountId: origin.accountId,
      targetAccountId: target.accountId,
      startedAt: this.now(),
    };
    const state = this.deps.getState();
    const controller = new AbortController();
    const { signal } = controller;
    this.sweepAbort = controller;
    let sensitive = false;
    let attemptedSwitch = false;
    let targetWasConfirmed = false;
    let externalSelection = false;
    let refreshed = false;
    let restored: RestoreResult = "pending";
    const stillCurrent = async () => {
      if (signal.aborted || !(await this.sampleIdle()) || signal.aborted) return false;
      const selected = await this.selected();
      if (selected !== null && selected !== target.accountId) externalSelection = true;
      if (!this.idleConfirmed() || selected !== target.accountId) controller.abort();
      return !signal.aborted;
    };
    try {
      state.pendingStealthRestore = journal;
      await this.deps.persist();
      this.transaction = journal;
      this.deps.onChange?.();
      if (
        !signal.aborted &&
        (await this.sampleIdle()) &&
        (await this.selected()) === origin.accountId &&
        this.idleConfirmed() &&
        !signal.aborted
      ) {
        attemptedSwitch = true;
        const selection = await this.deps.selectAccount(target.accountId);
        if (!selection.ok) sensitive = isSensitiveFailure(selection.error ?? selection.reason);
        else {
          const selected = await this.selected();
          externalSelection =
            selected !== null && selected !== target.accountId && selected !== origin.accountId;
          targetWasConfirmed = selected === target.accountId;
          if (
            targetWasConfirmed &&
            !signal.aborted &&
            (await this.sampleIdle()) &&
            !signal.aborted
          ) {
            this.probe = { ...target, isActiveInOrca: true };
            const reading = await this.deps.refreshQuota(this.probe, stillCurrent, signal);
            if (!signal.aborted && reading && accountKey(reading) === key) {
              refreshed = true;
              this.refreshedAt.set(key, this.now());
              await this.piggyback(reading, stillCurrent, signal);
            }
          }
        }
      } else {
        controller.abort();
      }
    } catch (error) {
      sensitive = isSensitiveFailure(error);
    } finally {
      this.probe = undefined;
      // Before the first selection, even a change to our target belongs to the user.
      restored = await this.restore(
        journal,
        externalSelection || !attemptedSwitch,
        targetWasConfirmed,
      );
      this.sweepAbort = undefined;
      if (sensitive) {
        const failures = (this.attempts.get(key)?.failures ?? 0) + 1;
        this.attempts.set(key, {
          failures,
          retryAt: this.now() + (failures === 1 ? 2 : 6) * 3_600_000,
        });
      } else if (refreshed) this.attempts.delete(key);
      else if (attemptedSwitch && !signal.aborted && restored !== "external") {
        this.attempts.set(key, quotaAttemptAfter(this.now(), false, this.attempts.get(key)));
      }
      this.transaction = undefined;
      if (restored === "pending") this.message = RESTORE_STATUS;
      this.deps.onChange?.();
    }
    return { refreshed, canContinue: !sensitive && restored === "origin" && !signal.aborted };
  }

  private async piggyback(
    reading: Account,
    stillCurrent: () => Promise<boolean>,
    signal: AbortSignal,
  ): Promise<void> {
    const settings = this.deps.getSettings();
    const now = this.now();
    if (
      !settings.autoBoopEnabled ||
      reading.isShared ||
      !isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd)
    )
      return;
    const target = boopQuota({ ...reading, isActiveInOrca: true }, settings);
    const key = accountKey(target);
    const state = this.deps.getState();
    const previous = state.ledger[key];
    const guard = shouldBoop(target, settings, now, {
      supportsIsolatedProfile: true,
      providerActive: false,
      record: previous,
    });
    if (!guard.eligible) return;
    if (resolveProviderStrategy(PROVIDER, settings).mode === "rollover") {
      const accounts = this.deps
        .getAccounts()
        .filter((account) => account.provider === PROVIDER && accountKey(account) !== key)
        .map((account) => boopQuota(account, settings));
      const entry = computeRolloverPlan(
        PROVIDER,
        [...accounts, target],
        settings,
        state.ledger,
        now,
      ).entries.get(key);
      if (entry?.status !== "ready" || entry.nextBoopAt > now) return;
    }
    if (!(await stillCurrent()) || signal.aborted) return;
    const result = await this.deps.sendBoop(target, {
      prompt: settings.boopPrompt,
      model: resolveBoopModel(target, settings),
      extraArgs: settings.providerCustomArgs[PROVIDER],
      timeoutMs: 60_000,
      signal,
    });
    if (result.status === "booped" || result.status === "failed") {
      state.ledger[key] = recordBoopAttempt(guard.cycleKey, this.now(), previous);
      await this.deps.persist();
    }
    if (result.status === "booped" && (await stillCurrent()) && !signal.aborted) {
      await this.deps.refreshQuota(target, stillCurrent, signal);
    }
  }
}
