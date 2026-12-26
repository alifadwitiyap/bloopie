import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  compareRanked,
  computeEffectiveRemaining,
  rankAccount,
  rankAccounts,
} from "../src/core/priority";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("weekly pressure leads Tier 1B and balances five-hour urgency in Tier 3A", () => {
  const input = [
    account({ accountId: "urgent", fiveHourResetsAt: at(30) }),
    account({ accountId: "weekly-low", weeklyRemainingPercent: 25, weeklyResetsAt: at(1080) }),
    account({ accountId: "weekly-high", weeklyRemainingPercent: 80, weeklyResetsAt: at(1200) }),
    account({ accountId: "normal-late", weeklyResetsAt: at(8640), fiveHourResetsAt: at(100) }),
    account({ accountId: "normal-pressure", weeklyResetsAt: at(1500), fiveHourResetsAt: at(220) }),
    account({
      accountId: "normal-no-weekly",
      weeklyRemainingPercent: null,
      weeklyResetsAt: null,
      fiveHourResetsAt: at(80),
    }),
  ];
  for (const ordering of [input, [...input].reverse()]) {
    assert.deepEqual(
      rankAccounts(ordering, defaults, now).map((item) => item.accountId),
      ["urgent", "weekly-high", "weekly-low", "normal-pressure", "normal-late", "normal-no-weekly"],
    );
  }
});

test("Tier 3A comparisons are transitive across mixed known and null weekly quota", () => {
  const best = account({
    accountId: "pressure",
    weeklyResetsAt: at(1500),
    fiveHourResetsAt: at(220),
  });
  const middle = account({
    accountId: "missing",
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    fiveHourResetsAt: at(70),
  });
  const worst = account({ accountId: "late", weeklyResetsAt: at(8640), fiveHourResetsAt: at(180) });
  const [a, b, c] = [best, middle, worst].map((item) => rankAccount(item, defaults, now));
  assert.deepEqual([a.tier, b.tier, c.tier], ["3A", "3A", "3A"]);
  assert.ok(compareRanked(a, b, now) < 0);
  assert.ok(compareRanked(b, c, now) < 0);
  assert.ok(compareRanked(a, c, now) < 0);
  for (const order of [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ]) {
    assert.deepEqual(
      order.sort((x, y) => compareRanked(x, y, now)),
      [a, b, c],
    );
  }
});

test("all tiers rank in specified order and weekly limits urgent priority", () => {
  const input = [
    account({ accountId: "idle", fiveHourUsedPercent: 0 }),
    account({ accountId: "low", weeklyRemainingPercent: 8, fiveHourResetsAt: at(20) }),
    account({ accountId: "healthy" }),
    account({ accountId: "shared", isShared: true }),
    account({ accountId: "weekly", weeklyResetsAt: at(1440) }),
    account({ accountId: "urgent", fiveHourResetsAt: at(45), fiveHourRemainingPercent: 15 }),
  ];
  assert.deepEqual(
    rankAccounts(input, defaults, now).map((a) => a.tier),
    ["1A", "1B", "2", "3A", "3B", "4"],
  );
  assert.equal(computeEffectiveRemaining(80, 8), 8);
  assert.equal(computeEffectiveRemaining(Number.NaN, 40), 40);
});

test("tier boundaries, unavailable status and ordering", () => {
  const values = [
    account({ accountId: "past", fiveHourResetsAt: at(-1) }),
    account({ accountId: "weekly-low", weeklyRemainingPercent: 10 }),
    account({ accountId: "shared-low", isShared: true, weeklyRemainingPercent: 5 }),
    account({ accountId: "limit", weeklyRemainingPercent: 0 }),
    account({ accountId: "unreadable", readError: "timeout" }),
    account({ accountId: "check", needsCheck: true }),
    account({ accountId: "idle", fiveHourUsedPercent: 0 }),
    account({ accountId: "soon", weeklyRemainingPercent: 8, weeklyResetsAt: at(1200) }),
  ];
  const ranked = rankAccounts(values, defaults, now);
  const byId = Object.fromEntries(ranked.map((a) => [a.accountId, a]));
  assert.equal(byId.past.tier, "4");
  assert.equal(byId.past.status, "needs_check");
  assert.equal(byId["weekly-low"].tier, "3B");
  assert.equal(byId["shared-low"].tier, "2");
  assert.equal(byId.soon.tier, "3A");
  assert.deepEqual(
    ranked.filter((a) => a.tier === "4").map((a) => a.status),
    ["idle", "needs_check", "unreadable", "limit", "needs_check"],
  );
});

test("tier boundaries and deterministic urgent tie breaks", () => {
  const candidates = [
    account({ accountId: "z", fiveHourResetsAt: at(45), fiveHourRemainingPercent: 15 }),
    account({
      accountId: "b",
      fiveHourResetsAt: at(45),
      fiveHourRemainingPercent: 60,
      isShared: true,
    }),
    account({ accountId: "a", fiveHourResetsAt: at(45), fiveHourRemainingPercent: 60 }),
    account({ accountId: "below", fiveHourResetsAt: at(45), fiveHourRemainingPercent: 14 }),
    account({ accountId: "weekly25", weeklyRemainingPercent: 25, weeklyResetsAt: at(1440) }),
    account({ accountId: "weekly24", weeklyRemainingPercent: 24, weeklyResetsAt: at(1440) }),
  ];
  const ranked = rankAccounts(candidates, defaults, now);
  const byId = Object.fromEntries(ranked.map((a) => [a.accountId, a]));
  assert.deepEqual(
    ranked.filter((a) => a.tier === "1A").map((a) => a.accountId),
    ["b", "a", "z"],
  );
  assert.equal(byId.below.tier, "3A");
  assert.equal(byId.weekly25.tier, "1B");
  assert.equal(byId.weekly24.tier, "3A");
});

test("expired resets sort behind fresh accounts even after ranking and within tier four", () => {
  const earlier = now - 60_000;
  const stale = rankAccount(
    account({ accountId: "stale", fiveHourResetsAt: at(0) }),
    defaults,
    earlier,
  );
  const fresh = rankAccount(
    account({ accountId: "fresh", fiveHourResetsAt: at(1) }),
    defaults,
    earlier,
  );
  assert.ok(compareRanked(stale, fresh, now) > 0);
  const staleTier4 = rankAccount(
    account({ accountId: "stale4", fiveHourUsedPercent: 0, fiveHourResetsAt: at(0) }),
    defaults,
    earlier,
  );
  const freshTier4 = rankAccount(
    account({ accountId: "fresh4", fiveHourUsedPercent: 0, fiveHourResetsAt: at(1) }),
    defaults,
    earlier,
  );
  assert.ok(compareRanked(staleTier4, freshTier4, now) > 0);
});
