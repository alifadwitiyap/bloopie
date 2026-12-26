import { strict as assert } from "node:assert";
import { test } from "node:test";
import { boopQuota, explore } from "../src/core/explore";
import { selectBestAccount } from "../src/core/selector";
import { defaultView, groups } from "../src/shared/protocol";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("excluded accounts always form the last collapsed group without duplicating Swimming Now", () => {
  const accounts = [
    account(),
    account({ accountId: "parked", excludedFromAutoBoop: true }),
    account({ accountId: "current", excludedFromAutoBoop: true, isActiveInOrca: true }),
  ];
  for (const groupBy of groups) {
    const result = explore(accounts, { ...defaultView, groupBy }, defaults, now);
    assert.equal(result.matched, 2);
    assert.equal(result.active?.accountId, "current");
    assert.deepEqual(
      result.groups.at(-1)?.accounts.map((entry) => entry.accountId),
      ["parked"],
    );
    assert.equal(result.groups.at(-1)?.label, "Excluded");
    assert.equal(result.groups.at(-1)?.defaultCollapsed, true);
  }
});

test("filters compose while hero ignores search and status", () => {
  const accounts = [
    account({ accountId: "a", isActiveInOrca: true, availableModels: ["m"] }),
    account({ accountId: "b", provider: "codex", availableModels: ["m"] }),
    account({ accountId: "c", availableModels: ["m"] }),
  ];
  const result = explore(
    accounts,
    { ...defaultView, providers: ["claude"], model: "m", statuses: ["idle"], search: "missing" },
    defaults,
    now,
  );
  assert.equal(result.matched, 0);
  assert.equal(result.best?.accountId, "c");
  assert.equal(result.active?.accountId, "a");
});
test("all grouping modes accept a large account set", () => {
  const accounts = Array.from({ length: 100 }, (_, i) =>
    account({ accountId: String(i), isShared: i % 2 === 0 }),
  );
  for (const groupBy of groups)
    assert.equal(explore(accounts, { ...defaultView, groupBy }, defaults, now).matched, 100);
});

test("model pools project quota and provider/model scope hero", () => {
  const pooled = account({
    accountId: "pool",
    provider: "antigravity",
    modelPools: [
      {
        poolId: "gemini",
        label: "Gemini",
        models: ["gemini-pro"],
        fiveHourRemainingPercent: 80,
        fiveHourResetsAt: null,
        weeklyRemainingPercent: 8,
        weeklyResetsAt: null,
      },
    ],
  });
  const other = account({ accountId: "other", availableModels: ["gemini-pro"] });
  for (const model of ["gemini", "gemini-pro"]) {
    const result = explore(
      [pooled, other],
      { ...defaultView, providers: ["antigravity"], model },
      defaults,
      now,
    );
    assert.equal(result.matched, 1);
    assert.equal(result.best?.effectiveRemainingPercent, 8);
    assert.equal(result.best?.tier, "3B");
  }
  const grouped = explore([pooled, other], { ...defaultView, groupBy: "model" }, defaults, now);
  assert.deepEqual(
    grouped.groups.map((g) => g.label),
    ["All Models", "Gemini"],
  );
});
test("search and status filters compose with OR statuses", () => {
  const accounts = [
    account({ accountId: "shared", label: "Alpha", isShared: true }),
    account({ accountId: "idle", label: "ALPHA", fiveHourUsedPercent: 0 }),
    account({ accountId: "other", label: "Beta" }),
  ];
  const result = explore(
    accounts,
    { ...defaultView, statuses: ["shared", "idle"], search: "alpha" },
    defaults,
    now,
  );
  assert.deepEqual(result.groups.flatMap((g) => g.accounts.map((a) => a.accountId)).sort(), [
    "idle",
    "shared",
  ]);
});

test("sort modes place missing metrics last and ownership groups shared first", () => {
  const accounts = [
    account({
      accountId: "missing",
      fiveHourResetsAt: null,
      weeklyResetsAt: null,
      fiveHourRemainingPercent: null,
      weeklyRemainingPercent: null,
    }),
    account({
      accountId: "late",
      fiveHourResetsAt: at(120),
      weeklyResetsAt: at(3000),
      fiveHourRemainingPercent: 30,
      isShared: true,
    }),
    account({
      accountId: "early",
      fiveHourResetsAt: at(60),
      weeklyResetsAt: at(2000),
      fiveHourRemainingPercent: 70,
    }),
  ];
  for (const sortBy of ["fiveHour", "weekly", "effective"] as const) {
    const sorted = explore(accounts, { ...defaultView, sortBy }, defaults, now).groups[0].accounts;
    assert.deepEqual(
      sorted.map((a) => a.accountId),
      ["early", "late", "missing"],
    );
  }
  assert.deepEqual(
    explore(accounts, { ...defaultView, groupBy: "ownership" }, defaults, now).groups.map(
      (g) => g.label,
    ),
    ["Shared", "Personal"],
  );
});

test("provider and tier grouping respect sorted scoped accounts", () => {
  const accounts = [
    account({ accountId: "urgent", provider: "codex", fiveHourResetsAt: at(20) }),
    account({ accountId: "shared", provider: "claude", isShared: true }),
    account({ accountId: "idle", provider: "claude", fiveHourUsedPercent: 0 }),
  ];
  assert.deepEqual(
    explore(accounts, { ...defaultView, groupBy: "provider" }, defaults, now).groups.map(
      (g) => g.label,
    ),
    ["claude", "codex"],
  );
  const tiers = explore(accounts, { ...defaultView, groupBy: "tier" }, defaults, now).groups.map(
    (g) => g.accounts[0].tier,
  );
  assert.deepEqual(tiers, ["1A", "2", "4"]);
  const scoped = explore(accounts, { ...defaultView, providers: ["claude"] }, defaults, now);
  assert.equal(scoped.best?.accountId, "shared");
});
test("all tier-four accounts leave best unset but retain active account", () => {
  const result = explore(
    [account({ fiveHourUsedPercent: 0, isActiveInOrca: true })],
    defaultView,
    defaults,
    now,
  );
  assert.equal(result.best, undefined);
  assert.equal(result.active?.accountId, "a");
  assert.equal(result.matched, 0);
});

test("recommendations skip near-exhausted Shared accounts and hide current accounts from every group", () => {
  const current = account({ accountId: "current", isActiveInOrca: true, isShared: true });
  const low = account({
    accountId: "low",
    isShared: true,
    fiveHourUsedPercent: 98,
    fiveHourRemainingPercent: 2,
    weeklyRemainingPercent: 35,
  });
  const healthy = account({ accountId: "healthy" });
  for (const groupBy of groups) {
    const result = explore([current, low, healthy], { ...defaultView, groupBy }, defaults, now);
    assert.equal(result.best?.accountId, "healthy");
    assert.equal(result.active?.accountId, "current");
    assert.equal(result.matched, 2);
    assert.ok(result.groups.every((group) => group.accounts.every((row) => !row.isActiveInOrca)));
    if (groupBy === "none") assert.equal(result.groups[0].accounts[0].accountId, "healthy");
  }
  for (const remaining of [0, 2, 5]) {
    const onlyLow = { ...low, fiveHourRemainingPercent: remaining };
    const result = explore([current, onlyLow], defaultView, defaults, now);
    assert.equal(result.best?.accountId, remaining === 0 ? undefined : "low");
    assert.equal(result.matched, 1);
  }
  const changed = explore(
    [current, low, healthy],
    defaultView,
    { ...defaults, recommendationQuotaThresholdPercent: 1, autoSwitchThresholdPercent: 80 },
    now,
  );
  assert.equal(changed.best?.accountId, "healthy");
  assert.equal(
    explore(
      [current, low],
      defaultView,
      { ...defaults, recommendationQuotaThresholdPercent: 1 },
      now,
    ).best?.accountId,
    "low",
  );
});

test("priority order puts healthy accounts ahead of Shared accounts with low effective quota", () => {
  const healthy = account({ accountId: "healthy", fiveHourRemainingPercent: 21 });
  const lowFiveHour = account({
    accountId: "low-5h",
    isShared: true,
    fiveHourRemainingPercent: 7,
  });
  const lowWeekly = account({
    accountId: "low-weekly",
    isShared: true,
    weeklyRemainingPercent: 20,
  });
  const result = explore([lowFiveHour, healthy, lowWeekly], defaultView, defaults, now);
  assert.equal(result.best?.accountId, "low-weekly");
  assert.deepEqual(
    result.groups[0].accounts.map((account) => account.accountId),
    ["low-weekly", "healthy", "low-5h"],
  );
});
test("configured boop model uses its own weekly pool", () => {
  const a = account({
    provider: "antigravity",
    weeklyRemainingPercent: 88,
    modelPools: [
      {
        poolId: "claude-gpt",
        label: "Claude / GPT",
        models: ["sonnet"],
        fiveHourRemainingPercent: 100,
        fiveHourResetsAt: null,
        weeklyRemainingPercent: 0,
        weeklyResetsAt: at(2400),
      },
    ],
  });
  const selected = boopQuota(a, { ...defaults, providerModels: { antigravity: "sonnet" } });
  assert.equal(selected.weeklyRemainingPercent, 0);
  assert.equal(selected.fiveHourUsedPercent, 0);
  assert.equal(boopQuota(a, defaults).weeklyRemainingPercent, 88);
});

test("hero recommendation agrees with the unified selection engine", () => {
  const accounts = [
    account({ accountId: "current", isActiveInOrca: true }),
    account({ accountId: "shared", isShared: true, fiveHourResetsAt: at(40) }),
    account({ accountId: "personal", fiveHourResetsAt: at(20) }),
  ];
  const result = explore(accounts, defaultView, defaults, now);
  assert.equal(
    result.best?.accountId,
    selectBestAccount(accounts, defaults, now, { excludeActive: true }).best?.accountId,
  );
});
