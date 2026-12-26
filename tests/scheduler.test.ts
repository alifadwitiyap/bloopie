import { strict as assert } from "node:assert";
import { test } from "node:test";
import { computeNextTargets, DynamicScheduler } from "../src/core/scheduler";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("queued Rollover arms an exact anchored timer across snapshot refreshes", async () => {
  let clock = now;
  const due: string[] = [];
  const timers = new Map<number, () => void>();
  const settings = { ...defaults, staggeredBoopMinutes: 90 };
  const accounts = [
    account({ accountId: "active", fiveHourResetsAt: at(270) }),
    account({ accountId: "idle", fiveHourResetsAt: null, fiveHourUsedPercent: 0 }),
  ];
  const scheduler = new DynamicScheduler(settings, {
    now: () => clock,
    setTimeoutFn: (fn, delay) => {
      timers.set(clock + delay, fn);
      return clock + delay;
    },
    clearTimeoutFn: (handle) => {
      timers.delete(handle as number);
    },
    setIntervalFn: () => 0,
    clearIntervalFn: () => {},
    onDue: async (target) => {
      due.push(target.key);
      return "done";
    },
    onPoll: async () => {},
  });
  const opens = now + 60 * 60_000;
  scheduler.update(settings, accounts, {});
  assert.ok(timers.has(opens));
  clock += 15 * 60_000;
  scheduler.update(settings, accounts, {});
  assert.ok(timers.has(opens));
  clock = opens;
  scheduler.update(settings, accounts, {});
  timers.get(opens)?.();
  await Promise.resolve();
  assert.deepEqual(due, ["claude:idle"]);
  scheduler.stop();
});

test("targets buffer resets, exclude placeholders and include exhausted weekly resets", () => {
  assert.equal(
    computeNextTargets([account({ fiveHourResetsAt: at(90) })], defaults, now)[0].fireAt,
    now + 92 * 60_000,
  );
  assert.equal(
    computeNextTargets([account({ fiveHourResetsAt: at(299) })], defaults, now).length,
    0,
  );
  assert.equal(
    computeNextTargets(
      [account({ fiveHourResetsAt: null, weeklyRemainingPercent: 0, weeklyResetsAt: at(2880) })],
      defaults,
      now,
    )[0].fireAt,
    now + 2882 * 60_000,
  );
});
test("wake catches up only after polling interval", async () => {
  let clock = now;
  let calls = 0;
  const scheduler = new DynamicScheduler(defaults, {
    now: () => clock,
    onDue: async () => "done",
    onPoll: async () => {
      calls++;
    },
  });
  assert.equal(await scheduler.onWakeEvent(), false);
  clock += 10 * 60_000;
  assert.equal(await scheduler.onWakeEvent(), true);
  assert.equal(calls, 1);
  scheduler.stop();
});

test("clock skew retries exactly once after two minutes independently of buffer", async () => {
  let clock = now;
  let timer: (() => void) | undefined;
  const delays: number[] = [];
  let calls = 0;
  const settings = { ...defaults, postResetBufferMinutes: 10 };
  const scheduler = new DynamicScheduler(settings, {
    now: () => clock,
    setTimeoutFn: (fn, ms) => {
      timer = fn;
      delays.push(ms);
      return fn;
    },
    clearTimeoutFn: () => {},
    setIntervalFn: () => 0,
    clearIntervalFn: () => {},
    onDue: async () => {
      calls++;
      return "retry";
    },
    onPoll: async () => {},
  });
  scheduler.update(settings, [account({ fiveHourResetsAt: at(90) })]);
  clock += 100 * 60_000;
  timer?.();
  await Promise.resolve();
  assert.equal(delays.at(-1), 2 * 60_000);
  clock += 2 * 60_000;
  timer?.();
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(delays.length, 2);
  scheduler.stop();
});

test("scheduler chunks long timers, stops handles, and keeps poll when disabled", () => {
  let timeoutDelay = 0;
  let timeout: (() => void) | undefined;
  let cleared = 0;
  let polls = 0;
  let clock = now;
  const scheduler = new DynamicScheduler(defaults, {
    now: () => clock,
    setTimeoutFn: (fn, ms) => {
      timeout = fn;
      timeoutDelay = ms;
      return fn;
    },
    clearTimeoutFn: () => {
      cleared++;
    },
    setIntervalFn: () => {
      polls++;
      return polls;
    },
    clearIntervalFn: () => {
      cleared++;
    },
    onDue: async () => "done",
    onPoll: async () => {},
  });
  const long = account({
    fiveHourResetsAt: null,
    weeklyRemainingPercent: 0,
    weeklyResetsAt: at(60 * 24 * 30),
  });
  scheduler.update(defaults, [long]);
  assert.equal(timeoutDelay, 2_147_483_647);
  clock += 2_147_483_647;
  timeout?.();
  assert.ok(timeoutDelay > 0 && timeoutDelay < 2_147_483_647);
  scheduler.update({ ...defaults, autoBoopEnabled: false }, [long]);
  assert.equal(polls, 1); // Disabling auto-boop preserves the original fallback interval.
  assert.ok(cleared >= 2);
  scheduler.stop();
  const before = cleared;
  timeout?.();
  assert.equal(cleared, before);
});
test("targets select earliest and ignore read errors or excluded accounts", () => {
  const a = account({
    fiveHourResetsAt: at(120),
    weeklyRemainingPercent: 5,
    weeklyResetsAt: at(60),
  });
  assert.equal(computeNextTargets([a], defaults, now)[0].targetIso, at(60));
  assert.equal(
    computeNextTargets(
      [
        { ...a, readError: "timeout" },
        { ...a, excludedFromAutoBoop: true },
      ],
      defaults,
      now,
    ).length,
    0,
  );
  assert.equal(
    computeNextTargets([a], { ...defaults, postResetBufferMinutes: 0 }, now)[0].fireAt,
    now + 60 * 60_000,
  );
});

test("wake outside active hours signals refresh without active hours", async () => {
  const start = new Date(2026, 0, 1, 3).getTime();
  let context: unknown;
  const scheduler = new DynamicScheduler(
    { ...defaults, activeHoursStart: "05:00", activeHoursEnd: "23:00" },
    {
      now: () => start,
      onDue: async () => "done",
      onPoll: async (value) => {
        context = value;
      },
    },
    start - 10 * 60_000,
  );
  assert.equal(await scheduler.onWakeEvent(), true);
  assert.deepEqual(context, { reason: "wake", inActiveHours: false });
  scheduler.stop();
});
test("polling during a reset buffer preserves its timer until verification", () => {
  let clock = now,
    delay = 0;
  const scheduler = new DynamicScheduler(defaults, {
    now: () => clock,
    setTimeoutFn: (_, ms) => {
      delay = ms;
      return 1;
    },
    clearTimeoutFn: () => {},
    setIntervalFn: () => 0,
    clearIntervalFn: () => {},
    onDue: async () => "done",
    onPoll: async () => {},
  });
  scheduler.update(defaults, [account({ fiveHourResetsAt: at(5) })]);
  clock += 6 * 60000;
  scheduler.update(defaults, [account({ fiveHourResetsAt: null, readError: "no new cycle" })]);
  assert.equal(delay, 60000);
  assert.equal(scheduler.awaitingVerification("claude:a"), true);
  scheduler.stop();
});
