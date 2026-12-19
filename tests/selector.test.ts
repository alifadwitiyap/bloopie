import { strict as assert } from "node:assert";
import { test } from "node:test";
import { selectBestAccount } from "../src/core/selector";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("stale resets are ineligible at and before now", () => {
  for (const reset of [at(-1), at(0)]) {
    const result = selectBestAccount(
      [account({ accountId: "stale", fiveHourResetsAt: reset }), account({ accountId: "fresh" })],
      defaults,
      now,
    );
    assert.equal(result.best?.accountId, "fresh");
    assert.equal(result.candidates.find((a) => a.accountId === "stale")?.bucket, "ineligible");
    assert.equal(result.candidates.find((a) => a.accountId === "stale")?.staleReset, true);
    assert.ok(result.staleKeys.length);
  }
});

test("expiring overrides healthy shared and shared floor with deterministic ties", () => {
  const accounts = [
    account({ accountId: "personal", fiveHourRemainingPercent: 60, fiveHourResetsAt: at(20) }),
    account({
      accountId: "shared20",
      isShared: true,
      fiveHourRemainingPercent: 20,
      fiveHourResetsAt: at(15),
    }),
    account({
      accountId: "shared80",
      isShared: true,
      fiveHourRemainingPercent: 80,
      fiveHourResetsAt: at(45),
    }),
    account({
      accountId: "shared4",
      isShared: true,
      fiveHourRemainingPercent: 4,
      fiveHourResetsAt: at(10),
    }),
  ];
  const result = selectBestAccount(accounts, defaults, now);
  assert.deepEqual(
    result.candidates.map((a) => a.accountId),
    ["personal", "shared20", "shared80", "shared4"],
  );
  assert.equal(result.candidates[3].bucket, "low_quota_fallback");
  const ties = [account({ accountId: "z" }), account({ accountId: "a" })];
  assert.deepEqual(
    selectBestAccount(ties, defaults, now).candidates.map((a) => a.accountId),
    ["a", "z"],
  );
  assert.deepEqual(
    selectBestAccount(ties.reverse(), defaults, now).candidates.map((a) => a.accountId),
    ["a", "z"],
  );
});

test("configured model pool overrides aggregate quota", () => {
  const pooled = account({
    accountId: "pool",
    provider: "antigravity",
    modelPools: [
      {
        poolId: "gemini",
        label: "Gemini",
        models: ["gemini-pro"],
        fiveHourRemainingPercent: 0,
        fiveHourResetsAt: null,
        weeklyRemainingPercent: 80,
        weeklyResetsAt: null,
      },
    ],
  });
  const alternative = account({ accountId: "other", provider: "antigravity" });
  const result = selectBestAccount(
    [pooled, alternative],
    { ...defaults, providerModels: { antigravity: "gemini-pro" } },
    now,
    { projectConfiguredModel: true },
  );
  assert.equal(result.best?.accountId, "other");
  assert.equal(result.candidates.find((a) => a.accountId === "pool")?.bucket, "ineligible");
});
