import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  formatLastReadAge,
  formatLocalReset,
  formatQuotaEstimate,
  needsAntigravitySwitch,
  resolveFiveHourTimerLabel,
  resolveWeeklyDisplay,
} from "../src/panel/components/AccountRow";
import { account, at, now } from "./fixtures";

test("quota estimates count down to each recorded reset", () => {
  const reading = { remainingPercent: 65, updatedAt: at(-39 * 60), resetsAt: at(1) };
  assert.deepEqual(formatQuotaEstimate(reading, now), {
    percent: "65%",
    age: "39h",
    countdown: "1m",
  });
  assert.deepEqual(formatQuotaEstimate(reading, now + 30_000), {
    percent: "65%",
    age: "39h",
    countdown: "<1m",
  });
  assert.deepEqual(formatQuotaEstimate({ ...reading, resetsAt: at(2 * 1440 + 19 * 60) }, now), {
    percent: "65%",
    age: "39h",
    countdown: "2d 19h",
  });
  assert.equal(formatQuotaEstimate(reading, now + 60_000), "Reset passed · awaiting reading");
  assert.equal(formatQuotaEstimate({ ...reading, resetsAt: undefined }, now), "Quota unverified");
  assert.equal(formatQuotaEstimate(undefined, now), "No reading yet");
});

test("inactive Antigravity needs a switch even when its 5h window is idle", () => {
  const idle = account({ provider: "antigravity", fiveHourUsedPercent: 0, fiveHourResetsAt: null });
  assert.equal(needsAntigravitySwitch(idle), true);
  assert.equal(needsAntigravitySwitch({ ...idle, isActiveInOrca: true }), false);
  assert.equal(needsAntigravitySwitch(account()), false);
});

test("a weekly countdown does not keep a reading fresh after an hour", () => {
  const acc = account({
    weeklyReadAt: at(-59),
    weeklyRemainingPercent: 8,
    weeklyResetsAt: at(1247),
  });
  assert.equal(resolveWeeklyDisplay(acc, now, true).kind, "fresh");
  assert.notEqual(resolveWeeklyDisplay(acc, now + 60_000, true).kind, "fresh");
});

test("resolveWeeklyDisplay shows countdown and local reset for fresh weekly window", () => {
  const resetsAt = at(2 * 1440 + 3 * 60);
  const acc = account({
    weeklyRemainingPercent: 74,
    weeklyResetsAt: resetsAt,
  });

  const display = resolveWeeklyDisplay(acc, now, true);
  assert.equal(display.kind, "fresh");
  assert.equal(display.percent, "74%");
  assert.equal(display.countdown, "2d 3h");
  assert.equal(display.resetsAt, resetsAt);
  assert.equal(display.localReset, formatLocalReset(resetsAt));
});

test("resolveWeeklyDisplay does not invent a reset when fresh weekly reset is missing", () => {
  const acc = account({
    weeklyRemainingPercent: 45,
    weeklyResetsAt: null,
  });

  const display = resolveWeeklyDisplay(acc, now, true);
  assert.equal(display.kind, "fresh");
  assert.equal(display.percent, "45%");
  assert.equal(display.countdown, "--");
  assert.equal(display.resetsAt, null);
  assert.equal(display.localReset, null);
});

test("resolveWeeklyDisplay shows countdown beside percent and Last read age for still-open history", () => {
  const resetsAt = at(1440 + 120);
  const updatedAt = at(-11 * 60);
  const acc = account({
    provider: "codex",
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: {
      weekly: {
        remainingPercent: 60,
        updatedAt,
        resetsAt,
      },
    },
  });

  const display = resolveWeeklyDisplay(acc, now, false);
  assert.equal(display.kind, "history");
  assert.equal(display.percent, "60%");
  assert.equal(display.countdown, "1d 2h");
  assert.equal(display.resetsAt, resetsAt);
  assert.equal(display.localReset, formatLocalReset(resetsAt));
  assert.equal(display.updatedAt, updatedAt);
  assert.equal(display.lastReadAge, "11h");
});

test("resolveWeeklyDisplay shows awaiting state after past known reset with no invented percent or reset", () => {
  const expiredReset = at(-30);
  const updatedAt = at(-12 * 60);

  const fromHistory = resolveWeeklyDisplay(
    account({
      provider: "antigravity",
      weeklyRemainingPercent: null,
      weeklyResetsAt: null,
      lastKnownQuota: {
        weekly: {
          remainingPercent: 8,
          updatedAt,
          resetsAt: expiredReset,
        },
      },
    }),
    now,
    false,
  );
  assert.equal(fromHistory.kind, "awaiting");
  assert.equal(fromHistory.pastResetAt, expiredReset);
  assert.equal(fromHistory.localReset, formatLocalReset(expiredReset));
  assert.equal(fromHistory.updatedAt, updatedAt);
  assert.equal(fromHistory.lastReadAge, "12h");

  const fromLastReset = resolveWeeklyDisplay(
    account({
      provider: "claude",
      weeklyRemainingPercent: 90,
      weeklyResetsAt: null,
      weeklyLastResetAt: expiredReset,
    }),
    now,
    false,
  );
  assert.equal(fromLastReset.kind, "awaiting");
  assert.equal(fromLastReset.pastResetAt, expiredReset);
  assert.equal(fromLastReset.updatedAt, null);
  assert.equal(fromLastReset.lastReadAge, null);

  const fromExpiredFresh = resolveWeeklyDisplay(
    account({
      provider: "codex",
      weeklyRemainingPercent: 25,
      weeklyResetsAt: expiredReset,
    }),
    now,
    false,
  );
  assert.equal(fromExpiredFresh.kind, "awaiting");
  assert.equal(fromExpiredFresh.pastResetAt, expiredReset);
});

test("resolveWeeklyDisplay falls back to unavailable when no reading or reset exists", () => {
  const display = resolveWeeklyDisplay(
    account({
      weeklyRemainingPercent: null,
      weeklyResetsAt: null,
      lastKnownQuota: {
        weekly: {
          remainingPercent: 55,
          updatedAt: at(-20),
        },
      },
    }),
    now,
    false,
  );
  assert.equal(display.kind, "unavailable");
  assert.equal(formatLastReadAge(at(-10), now), "<1h");
  assert.equal(formatLastReadAge("not-a-date", now), null);
});

test("resolveWeeklyDisplay keeps a known reset visible when percent is unavailable", () => {
  const resetsAt = at(170);
  const result = resolveWeeklyDisplay(
    account({ weeklyRemainingPercent: null, weeklyResetsAt: resetsAt }),
    now,
    false,
  );
  assert.equal(result.kind, "unavailable");
  assert.equal(result.resetsAt, resetsAt);
  assert.equal(result.countdown, "2h 50m");
});

test("resolveFiveHourTimerLabel marks genuine idle 5h distinctly from countdown, unknown, and expired", () => {
  const idleAcc = {
    provider: "antigravity" as const,
    status: "idle" as const,
    fiveHourUsedPercent: 0,
    fiveHourResetsAt: null,
  };
  assert.deepEqual(resolveFiveHourTimerLabel(idleAcc, now, true), {
    kind: "idle",
    text: "Window idle",
  });

  // Hidden when fresh display is disallowed (expired/read error).
  assert.equal(resolveFiveHourTimerLabel(idleAcc, now, false), null);

  // Active countdown takes precedence over idle.
  assert.deepEqual(
    resolveFiveHourTimerLabel({ ...idleAcc, fiveHourResetsAt: at(144) }, now, true),
    { kind: "countdown", text: "resets in 2h 24m" },
  );

  // Unknown usage, expired reset, or non-idle status never show Window idle.
  assert.equal(
    resolveFiveHourTimerLabel({ ...idleAcc, fiveHourUsedPercent: null }, now, true),
    null,
  );
  assert.equal(
    resolveFiveHourTimerLabel({ ...idleAcc, fiveHourResetsAt: at(-10) }, now, true),
    null,
  );
  assert.equal(resolveFiveHourTimerLabel({ ...idleAcc, status: "active" }, now, true), null);
  assert.equal(resolveFiveHourTimerLabel({ ...idleAcc, status: "unreadable" }, now, true), null);
});
