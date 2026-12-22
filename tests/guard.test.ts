import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  shouldBoop as checkBoop,
  isWithinActiveHours,
  reconcileNeedsCheck,
  recordBoopAttempt,
} from "../src/core/guard";
import { rankAccount } from "../src/core/priority";
import { shouldStaggerBoop } from "../src/core/scheduler";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

function shouldBoop(
  account: Parameters<typeof checkBoop>[0],
  settings: Parameters<typeof checkBoop>[1],
  time: number,
  options: Parameters<typeof checkBoop>[3] = {},
) {
  return checkBoop(account, settings, time, {
    providerActive: false,
    supportsIsolatedProfile: true,
    ...options,
  });
}

test("idle boundaries, weekly guards and force", () => {
  const idle = account({ fiveHourUsedPercent: 0 });
  assert.equal(shouldBoop(idle, defaults, now).reason, "ok");
  assert.equal(
    shouldBoop(account({ fiveHourUsedPercent: null, fiveHourResetsAt: at(299) }), defaults, now)
      .reason,
    "ok",
  );
  assert.equal(
    shouldBoop(account({ fiveHourUsedPercent: 1, fiveHourResetsAt: at(298) }), defaults, now)
      .reason,
    "not_idle",
  );
  assert.equal(
    shouldBoop({ ...idle, weeklyRemainingPercent: 0 }, defaults, now).reason,
    "weekly_exhausted",
  );
  assert.equal(
    shouldBoop({ ...idle, weeklyRemainingPercent: 5, weeklyResetsAt: null }, defaults, now).reason,
    "weekly_too_low",
  );
  assert.equal(
    shouldBoop({ ...idle, weeklyRemainingPercent: 5, weeklyResetsAt: at(1200) }, defaults, now)
      .reason,
    "ok",
  );
  assert.equal(
    shouldBoop({ ...idle, readError: "timeout" }, defaults, now, { force: true }).reason,
    "forced",
  );
});
test("cooldown and persistent idle require review", () => {
  const idle = account({ fiveHourUsedPercent: 0, fiveHourResetsAt: at(300) });
  const record = { lastBoopAt: now - 14 * 60_000, lastCycleKey: "idle" };
  assert.equal(shouldBoop(idle, defaults, now, { record }).reason, "cooldown");
  const expired = { ...record, lastBoopAt: now - 16 * 60_000 };
  assert.equal(shouldBoop(idle, defaults, now, { record: expired }).reason, "needs_check");
  assert.equal(reconcileNeedsCheck(idle, expired, now, 15)?.needsCheck, true);
  assert.equal(
    reconcileNeedsCheck(account(), { ...expired, needsCheck: true }, now, 15)?.needsCheck,
    false,
  );
});
test("active hours include endpoints and wrap midnight", () => {
  const local = (h: number, m: number) => new Date(2026, 0, 1, h, m).getTime();
  assert.equal(isWithinActiveHours(local(21, 59), "22:00", "06:00"), false);
  assert.equal(isWithinActiveHours(local(22, 0), "22:00", "06:00"), true);
  assert.equal(isWithinActiveHours(local(6, 0), "22:00", "06:00"), true);
  assert.equal(isWithinActiveHours(local(6, 1), "22:00", "06:00"), false);
});

test("completed active cycle permits the next idle cycle", () => {
  const idle = account({ fiveHourUsedPercent: 0, fiveHourResetsAt: at(300) });
  const record = { lastBoopAt: now, lastCycleKey: "idle" };
  const active = account({ fiveHourUsedPercent: 10, fiveHourResetsAt: at(240) });
  const observed = reconcileNeedsCheck(active, record, now + 20 * 60_000, 15);
  assert.equal(
    shouldBoop({ ...idle, fiveHourResetsAt: at(540) }, defaults, now + 241 * 60_000, {
      record: observed,
    }).eligible,
    true,
  );
});
test("persistent zero with a real reset timestamp requires review after cooldown", () => {
  const idle = account({ fiveHourUsedPercent: 0, fiveHourResetsAt: at(120) });
  const record = { lastBoopAt: now - 16 * 60_000, lastCycleKey: `reset:${at(120)}` };
  assert.equal(reconcileNeedsCheck(idle, record, now, 15)?.needsCheck, true);
});

test("a running Codex timer clears Check at zero usage and prevents an extra boop", () => {
  const running = account({
    provider: "codex",
    fiveHourUsedPercent: 0,
    fiveHourRemainingPercent: 100,
    fiveHourResetsAt: at(260),
    weeklyRemainingPercent: null,
    needsCheck: true,
  });
  const record = { lastBoopAt: now - 20 * 60_000, lastCycleKey: "idle", needsCheck: true };
  const reconciled = reconcileNeedsCheck(running, record, now, 15);
  assert.deepEqual(reconciled, { ...record, lastCycleKey: `reset:${at(260)}`, needsCheck: false });
  assert.equal(shouldBoop(running, defaults, now, { record }).reason, "not_idle");
  assert.equal(
    rankAccount({ ...running, needsCheck: reconciled?.needsCheck }, defaults, now).status,
    "active",
  );
  const idle = { ...running, needsCheck: false };
  assert.equal(shouldBoop({ ...idle, fiveHourResetsAt: at(299) }, defaults, now).eligible, true);
  assert.equal(
    shouldBoop({ ...idle, fiveHourResetsAt: null }, defaults, now, {
      record: reconciled,
    }).eligible,
    true,
  );
});

test("readability, exclusions, cooldown and isolated session gates", () => {
  const idle = account({ fiveHourUsedPercent: 0 });
  for (const [patch, reason] of [
    [{ readError: "timeout" }, "read_error"],
    [{ fiveHourUsedPercent: null, fiveHourResetsAt: "bad" }, "unreadable_quota"],
    [{ excludedFromAutoBoop: true }, "excluded"],
    [{ cooldownUntil: now + 1 }, "cooldown"],
  ] as const)
    assert.equal(shouldBoop({ ...idle, ...patch }, defaults, now).reason, reason);
  for (const providerActive of [true, null] as const)
    assert.equal(
      shouldBoop(idle, defaults, now, { supportsIsolatedProfile: false, providerActive }).reason,
      "skipped_active_session",
    );
  assert.equal(
    shouldBoop(idle, defaults, now, { supportsIsolatedProfile: false, providerActive: false })
      .reason,
    "skipped_active_session",
  );
  assert.equal(
    shouldBoop(idle, defaults, now, { supportsIsolatedProfile: true, providerActive: true }).reason,
    "ok",
  );
});

test("normal active hours include boundaries", () => {
  const local = (h: number, m: number) => new Date(2026, 0, 1, h, m).getTime();
  for (const [h, m, expected] of [
    [4, 59, false],
    [5, 0, true],
    [23, 0, true],
    [23, 1, false],
  ] as const)
    assert.equal(isWithinActiveHours(local(h, m), "05:00", "23:00"), expected);
});
test("weekly boundaries, exact cooldown, same cycle and manual override", () => {
  const idle = account({ fiveHourUsedPercent: 0, weeklyRemainingPercent: 5 });
  assert.equal(shouldBoop(idle, defaults, now).reason, "weekly_too_low");
  assert.equal(shouldBoop({ ...idle, weeklyResetsAt: at(1440) }, defaults, now).eligible, true);
  const ready = { ...idle, weeklyRemainingPercent: 6 };
  assert.equal(shouldBoop(ready, defaults, now).eligible, true);
  const record = { lastBoopAt: now - 15 * 60000, lastCycleKey: `reset:${at(120)}` };
  assert.equal(shouldBoop(ready, defaults, now, { record }).reason, "already_booped_cycle");
  assert.equal(
    shouldBoop({ ...idle, needsCheck: true, excludedFromAutoBoop: true }, defaults, now, {
      record,
      force: true,
    }).eligible,
    true,
  );
  assert.equal(
    shouldBoop(idle, defaults, now, {
      supportsIsolatedProfile: false,
      providerActive: true,
      force: true,
    }).eligible,
    false,
  );
});

test("weekly pace guard applies only before the three-day boundary", () => {
  const settings = { ...defaults, weeklyPaceGuardThresholdPercent: 20 };
  const idle = account({ fiveHourUsedPercent: 0, weeklyRemainingPercent: 19 });
  const safe = { providerActive: false, supportsIsolatedProfile: true };
  assert.equal(
    shouldBoop({ ...idle, weeklyResetsAt: at(3 * 1440 + 1) }, settings, now, safe).reason,
    "weekly_pace_guard",
  );
  assert.equal(
    shouldBoop({ ...idle, weeklyResetsAt: at(3 * 1440) }, settings, now, safe).eligible,
    true,
  );
});

test("automatic boop rejects stale weekly readings while force remains available", () => {
  const idle = account({ fiveHourUsedPercent: 0, weeklyReadAt: at(-61) });
  assert.equal(shouldBoop(idle, defaults, now).reason, "unreadable_quota");
  assert.equal(shouldBoop(idle, defaults, now, { force: true }).reason, "forced");
});

test("unknown and nonisolated sessions fail closed even when forced", () => {
  const idle = account({ fiveHourUsedPercent: 0 });
  for (const options of [
    { providerActive: null, supportsIsolatedProfile: true },
    { providerActive: false, supportsIsolatedProfile: false },
  ]) {
    assert.equal(shouldBoop(idle, defaults, now, { ...options, force: true }).eligible, false);
  }
});

test("persistent idle gets at most one recovery attempt", () => {
  const idle = account({ fiveHourUsedPercent: 0, fiveHourResetsAt: at(300) });
  const initial = { lastBoopAt: now - 30 * 60_000, lastCycleKey: "idle", needsCheck: true };
  const healed = reconcileNeedsCheck(idle, initial, now, 15);
  assert.equal(healed?.needsCheck, false);
  assert.equal(healed?.recoveryAttemptedAt, now);
  const retried = recordBoopAttempt("idle", now, healed);
  const failed = reconcileNeedsCheck(idle, retried, now + 16 * 60_000, 15);
  assert.equal(failed?.needsCheck, true);
  const later = reconcileNeedsCheck(idle, failed, now + 31 * 60_000, 15);
  assert.equal(later?.needsCheck, true);
});

test("stagger delays other personal accounts only within the configured window", () => {
  const first = account({ accountId: "first" });
  const next = account({ accountId: "next" });
  const shared = account({ accountId: "shared", isShared: true });
  const ledger = { "claude:first": { lastBoopAt: now - 60_000, lastCycleKey: "idle" } };
  assert.equal(shouldStaggerBoop(next, [first, next, shared], ledger, now, 5), true);
  assert.equal(shouldStaggerBoop(shared, [first, next, shared], ledger, now, 5), false);
  assert.equal(shouldStaggerBoop(next, [first, next], ledger, now, 0), false);
  assert.equal(shouldStaggerBoop(next, [first, next], ledger, now + 4 * 60_000, 5), false);
});
