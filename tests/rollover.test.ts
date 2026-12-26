import assert from "node:assert/strict";
import test from "node:test";
import {
  computeRolloverPlan,
  computeWeeklyPressure,
  resolveProviderStrategy,
} from "../src/core/rollover";
import { defaults, parseSettings } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

const settings = parseSettings({ providerStrategies: { claude: { mode: "rollover" } } });

test("Rollover counts runnable Personal accounts and anchors manual usage", () => {
  const active = account({ accountId: "active", fiveHourResetsAt: at(270) });
  const idle = account({ accountId: "idle", fiveHourUsedPercent: 0 });
  const plan = computeRolloverPlan(
    "claude",
    [
      active,
      idle,
      { ...idle, accountId: "shared", isShared: true },
      { ...idle, accountId: "excluded", excludedFromAutoBoop: true },
      { ...idle, accountId: "exhausted", weeklyRemainingPercent: 0 },
      { ...idle, accountId: "low", weeklyRemainingPercent: 4 },
      { ...idle, accountId: "paced", weeklyRemainingPercent: 15, weeklyResetsAt: at(5000) },
      { ...idle, accountId: "check", needsCheck: true },
    ],
    settings,
    {},
    now,
  );
  assert.equal(plan.eligibleCount, 2);
  assert.equal(plan.gapMinutes, 150);
  assert.deepEqual(
    [...plan.entries.values()],
    [{ key: "claude:idle", status: "queued", gapMinutes: 150, nextBoopAt: now + 120 * 60_000 }],
  );
});

test("Rollover orders by weekly pressure and retains an absolute slot as time advances", () => {
  const urgent = account({ accountId: "urgent", fiveHourUsedPercent: 0, weeklyResetsAt: at(1200) });
  const other = account({
    accountId: "other",
    fiveHourUsedPercent: 0,
    weeklyResetsAt: at(1080),
    weeklyRemainingPercent: 25,
  });
  const incomplete = account({
    accountId: "incomplete",
    fiveHourUsedPercent: 0,
    fiveHourResetsAt: null,
  });
  const accounts = [other, incomplete, urgent];
  const ledger = { "claude:incomplete": { lastBoopAt: now, lastCycleKey: "idle" } };
  const expected = [
    ["claude:urgent", now + 100 * 60_000],
    ["claude:other", now + 200 * 60_000],
  ];
  for (const elapsed of [0, 1, 30, 99]) {
    const plan = computeRolloverPlan("claude", accounts, settings, ledger, now + elapsed * 60_000);
    assert.deepEqual(
      [...plan.entries.values()].map((entry) => [entry.key, entry.nextBoopAt]),
      expected,
    );
  }
  const afterSleep = computeRolloverPlan("claude", accounts, settings, ledger, now + 200 * 60_000);
  assert.equal(afterSleep.entries.get("claude:urgent")?.status, "ready");
  assert.equal(afterSleep.entries.get("claude:other")?.status, "queued");
});

test("Rollover yields to explicit settings and deactivates spacing for a single account", () => {
  assert.deepEqual(resolveProviderStrategy("claude", defaults), { mode: "instant" });
  const legacy = parseSettings({
    staggeredBoopMinutes: 90,
    providerStrategies: { codex: { mode: "instant" } },
  });
  assert.deepEqual(resolveProviderStrategy("claude", legacy), {
    mode: "rollover",
    manualGapMinutes: 90,
  });
  assert.deepEqual(resolveProviderStrategy("codex", legacy), { mode: "instant" });
  assert.equal(computeRolloverPlan("claude", [account()], legacy, {}, now).gapMinutes, 0);
  assert.equal(
    computeRolloverPlan("claude", [account(), account({ accountId: "b" })], legacy, {}, now)
      .gapMinutes,
    90,
  );
  assert.equal(computeWeeklyPressure(account({ weeklyResetsAt: at(1) }), now), 320);
  assert.equal(computeWeeklyPressure(account({ weeklyResetsAt: at(0) }), now), null);
});

test("Rollover reanchors from overlapping real windows and opens the slot after sleep", () => {
  const first = account({ accountId: "first", fiveHourResetsAt: at(260) });
  const second = account({ accountId: "second", fiveHourResetsAt: at(285) });
  const idle = account({ accountId: "idle", fiveHourUsedPercent: 0, fiveHourResetsAt: null });
  const key = "claude:idle";
  assert.equal(
    computeRolloverPlan("claude", [first, second, idle], settings, {}, now).entries.get(key)
      ?.nextBoopAt,
    now + 85 * 60_000,
  );
  const drifted = [first, { ...second, fiveHourResetsAt: at(296) }, idle];
  for (const elapsed of [0, 10, 50, 95]) {
    const plan = computeRolloverPlan("claude", drifted, settings, {}, now + elapsed * 60_000);
    assert.equal(plan.entries.get(key)?.nextBoopAt, now + 96 * 60_000);
  }
  const wakingAt = now + 120 * 60_000;
  const awake = computeRolloverPlan("claude", drifted, settings, {}, wakingAt);
  assert.equal(awake.entries.get(key)?.status, "ready");
  assert.equal(awake.entries.get(key)?.nextBoopAt, wakingAt);
});
