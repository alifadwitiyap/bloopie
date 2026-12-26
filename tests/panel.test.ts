import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  computeProviderHeroes,
  countQueuedRolloverAccounts,
  findCrossedResets,
  getBoopAllConfirmation,
  nextClockDelayMs,
  STALE_FETCH_MS,
  sanitizeView,
  scheduleAdaptiveClock,
  shouldRefreshForStale,
} from "../src/panel/app";
import { formatRolloverQueuedHint } from "../src/panel/components/AccountRow";
import {
  formatStrategicPreview,
  validateManualGapInput,
} from "../src/panel/components/SettingsDrawer";
import { isExpired } from "../src/panel/format";
import { accountKey, defaultView, type ViewState } from "../src/shared/protocol";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("sanitizeView keeps single provider, clears model, and sanitizes invalid fields", () => {
  const dirty = {
    providers: ["codex", "claude"],
    model: "gpt-5",
    statuses: ["idle", "idle", "not-a-status", "shared"],
    search: "alpha",
    groupBy: "model",
    sortBy: "bogus",
  } as unknown as ViewState;

  assert.deepEqual(sanitizeView(dirty), {
    providers: ["codex"],
    model: "",
    statuses: ["idle", "shared"],
    search: "alpha",
    groupBy: "none",
    sortBy: "priority",
  });

  const nonStringSearch = sanitizeView({
    ...defaultView,
    providers: [],
    model: "claude-sonnet",
    search: 42 as unknown as string,
    groupBy: "provider",
    sortBy: "effective",
  });
  assert.deepEqual(nonStringSearch, {
    providers: [],
    model: "",
    statuses: [],
    search: "",
    groupBy: "provider",
    sortBy: "effective",
  });
});

test("computeProviderHeroes ranks independently per provider and identifies optimal active account", () => {
  const accounts = [
    account({
      provider: "codex",
      accountId: "cx-active",
      isActiveInOrca: true,
      fiveHourResetsAt: at(180),
      fiveHourRemainingPercent: 70,
      weeklyRemainingPercent: 80,
    }),
    account({
      provider: "codex",
      accountId: "cx-better",
      fiveHourResetsAt: at(30),
      fiveHourRemainingPercent: 40,
      weeklyRemainingPercent: 80,
    }),
    account({
      provider: "claude",
      accountId: "cl-optimal",
      isActiveInOrca: true,
      fiveHourResetsAt: at(25),
      fiveHourRemainingPercent: 50,
      weeklyRemainingPercent: 90,
    }),
    account({
      provider: "claude",
      accountId: "cl-backup",
      fiveHourResetsAt: at(120),
      fiveHourRemainingPercent: 60,
      weeklyRemainingPercent: 90,
    }),
  ];

  const { heroes, ranks } = computeProviderHeroes(accounts, defaults, now);
  assert.deepEqual(
    heroes.map((h) => h.provider),
    ["claude", "codex"],
  );

  const claude = heroes[0];
  assert.equal(claude.active?.accountId, "cl-optimal");
  assert.equal(claude.king?.accountId, "cl-optimal");
  assert.equal(claude.next?.accountId, "cl-backup");
  assert.equal(ranks.get(accountKey(accounts[2])), 1);
  assert.equal(ranks.get(accountKey(accounts[3])), 2);

  const codex = heroes[1];
  assert.equal(codex.active?.accountId, "cx-active");
  assert.equal(codex.king?.accountId, "cx-better");
  assert.equal(codex.next?.accountId, "cx-active");
  assert.equal(ranks.get(accountKey(accounts[1])), 1);
  assert.equal(ranks.get(accountKey(accounts[0])), 2);
});

test("computeProviderHeroes excludes accounts at/below quota threshold, unreadable, expired, or idle", () => {
  const settings = { ...defaults, recommendationQuotaThresholdPercent: 10 };
  const accounts = [
    account({
      provider: "codex",
      accountId: "at-threshold",
      fiveHourRemainingPercent: 10,
      weeklyRemainingPercent: 80,
      fiveHourResetsAt: at(20),
    }),
    account({
      provider: "codex",
      accountId: "above-threshold",
      fiveHourRemainingPercent: 11,
      weeklyRemainingPercent: 80,
      fiveHourResetsAt: at(120),
    }),
    account({
      provider: "codex",
      accountId: "read-error",
      readError: "timeout",
      fiveHourRemainingPercent: 90,
      weeklyRemainingPercent: 90,
      fiveHourResetsAt: at(10),
    }),
    account({
      provider: "codex",
      accountId: "expired",
      fiveHourRemainingPercent: 90,
      weeklyRemainingPercent: 90,
      fiveHourResetsAt: at(-1),
    }),
    account({
      provider: "codex",
      accountId: "idle",
      fiveHourUsedPercent: 0,
      fiveHourRemainingPercent: 100,
      weeklyRemainingPercent: 100,
      fiveHourResetsAt: null,
    }),
  ];

  const { heroes, ranks } = computeProviderHeroes(accounts, settings, now);
  const codex = heroes[0];
  assert.equal(codex.king?.accountId, "above-threshold");
  assert.equal(codex.next, undefined);
  assert.equal(ranks.size, 1);
  assert.equal(ranks.get(accountKey(accounts[1])), 1);
  assert.equal(ranks.has(accountKey(accounts[0])), false);
});

test("Antigravity shows an idle manual backup without using weekly history or ranking it", () => {
  const active = account({ provider: "antigravity", isActiveInOrca: true });
  const idle = account({
    provider: "antigravity",
    accountId: "backup",
    fiveHourUsedPercent: 0,
    fiveHourRemainingPercent: 100,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: { weekly: { remainingPercent: 8, updatedAt: at(-120) } },
  });
  const low = { ...idle, accountId: "low", weeklyRemainingPercent: 3, isShared: true };
  const verified = { ...idle, accountId: "verified", weeklyRemainingPercent: 55 };
  const run = (accounts: (typeof active)[]) => computeProviderHeroes(accounts, defaults, now);

  const { heroes, ranks } = run([active, low, idle]);
  assert.equal(heroes[0].king?.accountId, active.accountId);
  assert.equal(heroes[0].next?.accountId, idle.accountId);
  assert.equal(heroes[0].next?.status, "idle");
  assert.equal(ranks.has(accountKey(idle)), false);
  assert.equal(run([active, low]).heroes[0].next, undefined);
  assert.equal(run([active, idle, verified]).heroes[0].next?.accountId, verified.accountId);
});

test("computeProviderHeroes ranks healthy accounts ahead of low Shared accounts", () => {
  const low = account({
    accountId: "low",
    isShared: true,
    fiveHourRemainingPercent: 7,
    weeklyRemainingPercent: 70,
  });
  const healthy = account({ accountId: "healthy" });
  const { heroes, ranks } = computeProviderHeroes([low, healthy], defaults, now);
  assert.equal(heroes[0].king?.accountId, "healthy");
  assert.equal(heroes[0].next?.accountId, "low");
  assert.equal(ranks.get(accountKey(healthy)), 1);
  assert.equal(ranks.get(accountKey(low)), 2);
});

test("shouldRefreshForStale and isExpired detect stale, missing, and expired quota windows", () => {
  assert.equal(shouldRefreshForStale([], now), false);

  const fresh = account({ fetchedAt: at(0), fiveHourResetsAt: at(60), weeklyResetsAt: at(3000) });
  assert.equal(shouldRefreshForStale([fresh], now + STALE_FETCH_MS - 1), false);
  assert.equal(shouldRefreshForStale([fresh], now + STALE_FETCH_MS), true);
  assert.equal(shouldRefreshForStale([account({ fetchedAt: "" })], now), true);

  assert.equal(isExpired(fresh, now), false);
  assert.equal(
    isExpired(account({ fiveHourResetsAt: at(0), weeklyResetsAt: at(3000) }), now),
    true,
  );
  assert.equal(isExpired(account({ fiveHourResetsAt: at(60), weeklyResetsAt: at(-5) }), now), true);
  assert.equal(isExpired(account({ fiveHourResetsAt: null, weeklyResetsAt: null }), now), false);
});

test("findCrossedResets deduplicates triggered reset tokens and emits new reset windows", () => {
  const acc = account({
    provider: "codex",
    accountId: "cx-1",
    fiveHourResetsAt: at(-1),
    weeklyResetsAt: at(0),
  });
  const key = accountKey(acc);
  const first = findCrossedResets([acc], now, new Set());
  assert.deepEqual(first, [`${key}:5h:${at(-1)}`, `${key}:7d:${at(0)}`]);

  const seen = new Set(first);
  assert.deepEqual(findCrossedResets([acc], now + 10_000, seen), []);

  const rolled = account({
    ...acc,
    fiveHourResetsAt: at(10),
    weeklyResetsAt: at(0),
  });
  assert.deepEqual(findCrossedResets([rolled], now + 11 * 60_000, seen), [`${key}:5h:${at(10)}`]);
});

test("expired quota stays visible on the active account and ineligible for recommendation", () => {
  const expired = account({
    isActiveInOrca: true,
    fetchedAt: at(-5),
    fiveHourResetsAt: at(0),
  });
  const { heroes, ranks } = computeProviderHeroes([expired], defaults, now);
  assert.equal(heroes[0].active?.fiveHourRemainingPercent, expired.fiveHourRemainingPercent);
  assert.equal(heroes[0].king, undefined);
  assert.equal(ranks.size, 0);
});

test("adaptive clock picks nearest future reset/cooldown, caps at 60s, and pauses when hidden", () => {
  const accounts = [
    account({
      accountId: "past",
      fiveHourResetsAt: at(-1),
      weeklyResetsAt: at(10),
    }),
    account({
      accountId: "soon-cooldown",
      fiveHourResetsAt: at(5),
      weeklyResetsAt: at(10),
      cooldownUntil: now + 12_500,
    }),
  ];

  assert.equal(nextClockDelayMs([], now), 60_000);
  assert.equal(nextClockDelayMs([accounts[0]], now), 60_000);
  assert.equal(nextClockDelayMs(accounts, now), 12_500);
  assert.equal(
    nextClockDelayMs(
      [
        account({
          quotaEstimate: {
            weekly: { remainingPercent: 65, updatedAt: at(-300), resetsAt: at(0.5) },
          },
        }),
      ],
      now,
    ),
    30_000,
  );

  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  const scheduler = {
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      cleared.push(id);
      timers.delete(id);
    },
  };

  let ticks = 0;
  const hiddenCancel = scheduleAdaptiveClock(
    accounts,
    now,
    false,
    () => {
      ticks += 1;
    },
    scheduler,
  );
  assert.equal(hiddenCancel, null);
  assert.equal(timers.size, 0);

  const visibleCancel = scheduleAdaptiveClock(
    accounts,
    now,
    true,
    () => {
      ticks += 1;
    },
    scheduler,
  );
  assert.equal(timers.size, 1);
  const [[id, entry]] = Array.from(timers.entries());
  assert.equal(entry.ms, 12_500);

  // Cancelling before firing clears the timer and suppresses late callbacks.
  visibleCancel?.();
  assert.deepEqual(cleared, [id]);
  assert.equal(timers.size, 0);
  entry.fn();
  assert.equal(ticks, 0);

  // Active timer fires once and ignores subsequent cancel.
  const secondCancel = scheduleAdaptiveClock(
    accounts,
    now,
    true,
    () => {
      ticks += 1;
    },
    scheduler,
  );
  const [[secondId, secondEntry]] = Array.from(timers.entries());
  secondEntry.fn();
  assert.equal(ticks, 1);
  secondCancel?.();
  assert.deepEqual(cleared, [id]);
  assert.equal(timers.has(secondId), true);
});

test("countQueuedRolloverAccounts counts only active rollover queues across providers and respects legacy stagger", () => {
  const settings = {
    ...defaults,
    providerStrategies: {
      codex: { mode: "rollover" as const },
      claude: { mode: "instant" as const },
    },
    staggeredBoopMinutes: 30,
  };
  const accounts = [
    account({ provider: "codex", accountId: "cx-queued", rolloverQueuedUntil: now + 90_000 }),
    account({ provider: "codex", accountId: "cx-past", rolloverQueuedUntil: now }),
    account({ provider: "codex", accountId: "cx-ready" }),
    account({ provider: "claude", accountId: "cl-ignored", rolloverQueuedUntil: now + 90_000 }),
    account({ provider: "antigravity", accountId: "ag-legacy", rolloverQueuedUntil: now + 60_000 }),
  ];

  assert.equal(countQueuedRolloverAccounts(accounts, settings, now), 2);
  assert.equal(nextClockDelayMs([accounts[4]], now), 60_000);
  assert.equal(nextClockDelayMs([account({ rolloverQueuedUntil: now + 8_500 })], now), 8_500);
});

test("Boop All confirmation shows the global idle count when a rollover account is queued", () => {
  const settings = { ...defaults, providerStrategies: { codex: { mode: "rollover" as const } } };
  const idle = { fiveHourResetsAt: null, fiveHourUsedPercent: 0, fiveHourRemainingPercent: 100 };
  const accounts = [
    account({ ...idle, provider: "codex", accountId: "queued", rolloverQueuedUntil: now + 60_000 }),
    account({ ...idle, provider: "codex", accountId: "ready" }),
    account({ ...idle, provider: "claude", accountId: "other-provider" }),
  ];

  const { totalIdleCount } = computeProviderHeroes(accounts, settings, now);
  const queuedCount = countQueuedRolloverAccounts(accounts, settings, now);
  assert.equal(totalIdleCount, 3);
  assert.equal(queuedCount, 1);
  assert.equal(
    getBoopAllConfirmation(totalIdleCount, queuedCount),
    "Rollover aktif. Dari 3 akun idle, hanya akun yang memenuhi syarat yang akan di-boop sekarang.",
  );
  assert.equal(getBoopAllConfirmation(totalIdleCount, 0), null);
});

test("formatRolloverQueuedHint formats live countdowns and omits expired timestamps", () => {
  assert.equal(formatRolloverQueuedHint(undefined, now), null);
  assert.equal(formatRolloverQueuedHint(Number.NaN, now), null);
  assert.equal(formatRolloverQueuedHint(now, now), null);
  assert.equal(formatRolloverQueuedHint(now - 5_000, now), null);
  assert.equal(formatRolloverQueuedHint(now + 10_000, now), "Queued · ~1m");
  assert.equal(formatRolloverQueuedHint(now + 61_000, now), "Queued · ~2m");
  assert.equal(formatRolloverQueuedHint(now + 100 * 60_000, now), "Queued · ~100m");
});

test("validateManualGapInput accepts empty Auto or integers 1..180 and rejects invalid input", () => {
  assert.deepEqual(validateManualGapInput(""), { ok: true });
  assert.deepEqual(validateManualGapInput("   "), { ok: true });
  assert.deepEqual(validateManualGapInput("1"), { ok: true, value: 1 });
  assert.deepEqual(validateManualGapInput("180"), { ok: true, value: 180 });
  assert.equal(validateManualGapInput("0").ok, false);
  assert.equal(validateManualGapInput("181").ok, false);
  assert.equal(validateManualGapInput("-5").ok, false);
  assert.equal(validateManualGapInput("12.5").ok, false);
  assert.equal(validateManualGapInput("abc").ok, false);
});

test("formatStrategicPreview computes Auto-Space, manual override, and runnable Personal counts", () => {
  const accounts = [
    account({ provider: "codex", accountId: "p1", fiveHourResetsAt: at(120) }),
    account({ provider: "codex", accountId: "p2", fiveHourResetsAt: at(220) }),
    account({
      provider: "codex",
      accountId: "p3",
      fiveHourUsedPercent: 0,
      fiveHourRemainingPercent: 100,
      fiveHourResetsAt: null,
    }),
    account({ provider: "codex", accountId: "shared", isShared: true }),
    account({ provider: "codex", accountId: "excluded", excludedFromAutoBoop: true }),
  ];

  assert.equal(formatStrategicPreview("codex", accounts, defaults, now).mode, "instant");

  const rolloverAuto = formatStrategicPreview(
    "codex",
    accounts,
    { ...defaults, providerStrategies: { codex: { mode: "rollover" } } },
    now,
  );
  assert.equal(rolloverAuto.eligibleCount, 3);
  assert.equal(rolloverAuto.gapMinutes, 100);
  assert.equal(rolloverAuto.label, "Auto · ~100m gap (3 accounts)");

  const rolloverManual = formatStrategicPreview(
    "codex",
    accounts,
    { ...defaults, providerStrategies: { codex: { mode: "rollover", manualGapMinutes: 45 } } },
    now,
  );
  assert.equal(rolloverManual.gapMinutes, 45);
  assert.equal(rolloverManual.label, "Manual · 45m gap (3 accounts)");

  const singlePersonal = formatStrategicPreview(
    "codex",
    [accounts[0], accounts[3], accounts[4]],
    { ...defaults, providerStrategies: { codex: { mode: "rollover" } } },
    now,
  );
  assert.equal(singlePersonal.eligibleCount, 1);
  assert.equal(singlePersonal.gapMinutes, 0);
  assert.equal(singlePersonal.label, "Needs 2+ Personal accounts");
});
