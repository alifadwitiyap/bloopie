import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runQuotaProbePool } from "../src/core/probe-pool";
import {
  quotaAttemptAfter,
  selectQuotaProbeCandidates,
  shouldRevalidateQuota,
} from "../src/core/quota-refresh";
import { DynamicScheduler } from "../src/core/scheduler";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("pool starts active and nearest-reset accounts first and publishes successes before draining", async () => {
  const candidates = [
    { account: account({ accountId: "last", weeklyReadAt: at(-1) }) },
    { account: account({ accountId: "stale", weeklyReadAt: at(-70) }) },
    { account: account({ accountId: "active", isActiveInOrca: true }) },
    { account: account({ accountId: "near", fiveHourResetsAt: at(2) }) },
  ];
  const started: string[] = [];
  const succeeded: string[] = [];
  const failed: string[] = [];
  let releaseStale: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    releaseStale = resolve;
  });
  let markPublished: () => void = () => {};
  const published = new Promise<void>((resolve) => {
    markPublished = resolve;
  });
  const batch = runQuotaProbePool(candidates, {
    now,
    run: async ({ account: { accountId } }) => {
      started.push(accountId);
      if (accountId === "near") throw new Error("fixture failure");
      if (accountId === "stale") await blocked;
      return true;
    },
    onSuccess: ({ account: { accountId } }) => {
      succeeded.push(accountId);
      if (accountId === "last") markPublished();
    },
    onError: ({ account: { accountId } }) => {
      failed.push(accountId);
    },
  });
  try {
    assert.deepEqual(started, ["active", "near", "stale"]);
    await published;
    assert.deepEqual(succeeded, ["active", "last"]);
    assert.deepEqual(failed, ["near"]);
  } finally {
    releaseStale();
    await batch;
  }
  assert.deepEqual(succeeded, ["active", "last", "stale"]);
});

test("pool stops queued probes and skips publication when disposed during a probe", async () => {
  let stopped = false;
  let published = 0;
  let started = 0;
  await runQuotaProbePool(
    Array.from({ length: 5 }, () => ({ account: account() })),
    {
      isStopped: () => stopped,
      run: async () => {
        started++;
        await Promise.resolve();
        stopped = true;
        return true;
      },
      onSuccess: () => {
        published++;
      },
    },
  );
  assert.equal(started, 3);
  assert.equal(published, 0);
});

test("fresh source timestamps skip passive work until two minutes or a crossed reset", () => {
  const fresh = account({ weeklyReadAt: at(-1) });
  const crossed = account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(0) });
  assert.equal(shouldRevalidateQuota([fresh], now), false);
  assert.deepEqual(selectQuotaProbeCandidates([{ account: fresh }], "passive", now), []);
  assert.equal(shouldRevalidateQuota([fresh], now + 60_000), true);
  assert.equal(shouldRevalidateQuota([fresh, crossed], now), true);
  assert.equal(
    shouldRevalidateQuota(
      [
        account({
          weeklyReadAt: at(-1),
          weeklyLastResetAt: at(-10),
        }),
      ],
      now,
    ),
    false,
  );
});

test("a fresh list timestamp cannot make quota with an unknown source age fresh", () => {
  const cached = account({ fetchedAt: at(-1) });
  const unreadable = account({
    fetchedAt: at(-1),
    fiveHourRemainingPercent: null,
    weeklyRemainingPercent: null,
    readError: "No fresh quota reading available",
  });
  assert.equal(shouldRevalidateQuota([cached], now), true);
  assert.equal(shouldRevalidateQuota([unreadable], now), true);
  assert.equal(
    shouldRevalidateQuota(
      [account({ lastKnownQuota: { fiveHour: { remainingPercent: 50, updatedAt: at(-1) } } })],
      now,
    ),
    false,
  );
});

test("force includes active and stale/due accounts through failure cooldown", () => {
  const attempt = quotaAttemptAfter(now, false);
  const candidates = [
    { account: account({ weeklyReadAt: at(-1), isActiveInOrca: true }), attempt },
    { account: account({ weeklyReadAt: at(-3) }), attempt },
    { account: account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(0) }), attempt },
    { account: account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(1) }), attempt },
  ];
  assert.deepEqual(selectQuotaProbeCandidates(candidates, "force", now), candidates.slice(0, 3));
  assert.deepEqual(selectQuotaProbeCandidates(candidates, "passive", now), []);
});

test("passive probes a newly crossed reset even before the weekly refresh deadline", () => {
  const crossed = { account: account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(0) }) };
  assert.deepEqual(selectQuotaProbeCandidates([crossed], "passive", now), [crossed]);
});

test("an unrelated reset skips fresh short-window quota without a weekly reading", () => {
  const freshShortWindow = { fiveHour: { remainingPercent: 50, updatedAt: at(-1) } };
  const fresh = account({
    accountId: "fresh-short",
    lastKnownQuota: freshShortWindow,
    weeklyRemainingPercent: null,
    weeklyUsedPercent: null,
    weeklyResetsAt: null,
  });
  const crossed = {
    account: account({ accountId: "crossed", weeklyReadAt: at(-1), fiveHourResetsAt: at(0) }),
  };
  const staleWeekly = {
    account: account({
      accountId: "stale-weekly",
      lastKnownQuota: freshShortWindow,
      weeklyReadAt: at(-61),
    }),
  };
  const staleShort = {
    account: {
      ...fresh,
      accountId: "stale-short",
      lastKnownQuota: { fiveHour: { remainingPercent: 50, updatedAt: at(-2) } },
    },
  };

  assert.deepEqual(
    selectQuotaProbeCandidates(
      [crossed, { account: fresh }, staleWeekly, staleShort],
      "passive",
      now,
    ),
    [crossed, staleWeekly, staleShort],
  );
});

test("keep-warm probes stale accounts independently of fresher accounts and respects backoff", () => {
  const candidates = [
    { account: account({ weeklyReadAt: at(-5), isActiveInOrca: true }) },
    { account: account({ weeklyReadAt: at(-5), fiveHourResetsAt: at(5) }) },
    { account: account({ weeklyReadAt: at(-80) }) },
    { account: account({ weeklyReadAt: at(-5) }) },
    { account: account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(0) }) },
    { account: account({ weeklyReadAt: at(-80) }), attempt: quotaAttemptAfter(now, false) },
    {
      account: account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(0) }),
      attempt: quotaAttemptAfter(now, false),
    },
    { account: account({ weeklyReadAt: at(-1), isActiveInOrca: true }) },
    { account: account({ weeklyReadAt: at(-1), fiveHourResetsAt: at(5) }) },
  ];
  assert.deepEqual(
    selectQuotaProbeCandidates(candidates, "keep-warm", now),
    candidates.slice(0, 5),
  );
});

test("scheduler skips keep-warm outside active hours, near poll, during work, and after disposal", async () => {
  const base = new Date(2026, 0, 1, 12).getTime();
  let clock = base;
  let busy = false;
  let calls = 0;
  let finishWarm: () => void = () => {};
  const timers = new Map<number, () => void>();
  const settings = { ...defaults, activeHoursStart: "12:00", activeHoursEnd: "13:00" };
  const scheduler = new DynamicScheduler(settings, {
    now: () => clock,
    setIntervalFn: (fn, ms) => {
      timers.set(ms, fn);
      return ms;
    },
    clearIntervalFn: (ms) => {
      timers.delete(ms as number);
    },
    onDue: async () => "done",
    onPoll: async () => {},
    isKeepWarmBusy: () => busy,
    onKeepWarm: () => {
      calls++;
      return new Promise<void>((resolve) => {
        finishWarm = resolve;
      });
    },
  });
  scheduler.update(settings, []);
  const tick = timers.get(7.5 * 60_000);
  assert.ok(tick);
  clock = base - 60_000;
  tick();
  clock = base + 9.5 * 60_000;
  tick();
  clock = base + 7.5 * 60_000;
  busy = true;
  tick();
  assert.equal(calls, 0);
  busy = false;
  tick();
  tick();
  assert.equal(calls, 1);
  scheduler.stop();
  finishWarm();
  await Promise.resolve();
  tick();
  assert.equal(calls, 1);
  assert.equal(timers.size, 0);
});

test("Windows timed probe fixture", { skip: process.env.BLOOPIE_PROBE_BENCH !== "1" }, async () => {
  const candidates = [70, 75, 110, 90, 130, 95, 120, 100].map((duration, index) => ({
    duration,
    account: account({ isActiveInOrca: index === 1 }),
  }));
  const samples = new Map<1 | 3 | 4, number[][]>([
    [1, []],
    [3, []],
    [4, []],
  ]);
  for (let i = 0; i < 7; i++) {
    for (const [width, timings] of samples) {
      const start = performance.now();
      let active = 0;
      if (width === 1) {
        for (const candidate of candidates) {
          await delay(candidate.duration);
          if (candidate.account.isActiveInOrca) active = performance.now() - start;
        }
      } else {
        await runQuotaProbePool(candidates, {
          concurrency: width,
          now,
          run: async ({ duration }) => {
            await delay(duration);
            return true;
          },
          onSuccess: ({ account }) => {
            if (account.isActiveInOrca) active = performance.now() - start;
          },
        });
      }
      timings.push([active, performance.now() - start]);
    }
  }
  console.log(
    JSON.stringify(
      [...samples].map(([width, rows]) => ({
        width,
        samplesMs: rows.map((row) => row.map(Math.round)),
      })),
    ),
  );
});
