import assert from "node:assert/strict";
import childProcess, { execFile, execFileSync } from "node:child_process";
import fs, { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import type { OrcaWorkerApi } from "orca/worker";
import { explore } from "../src/core/explore";
import { shouldBoop as checkBoop, isReadableQuota } from "../src/core/guard";
import {
  buildCronLine,
  buildLaunchdPlist,
  buildWindowsTaskArgs,
  isOsScheduleEnabled,
  syncOsSchedule,
  updateCrontab,
} from "../src/core/os-scheduler";
import { MODEL_CATALOG_TTL_MS, savePanelCache } from "../src/core/panel-cache";
import { rankAccount } from "../src/core/priority";
import { quotaAttemptAfter, quotaRefreshAt } from "../src/core/quota-refresh";
import { computeRolloverPlan } from "../src/core/rollover";
import {
  appendActivity,
  claimCronPoll,
  createSerializer,
  defaultPersistedState,
  getStateDir,
  withDiskLock,
} from "../src/core/state";
import { evaluateAutoSwitch } from "../src/core/switcher";
import activate, { deactivate, formatStatusBar, selectForAutoSwitch } from "../src/main";
import { computeProviderHeroes } from "../src/panel/app";
import { antigravity, parseAntigravityPools } from "../src/providers/antigravity";
import { claude } from "../src/providers/claude";
import { codex } from "../src/providers/codex";
import {
  buildProviderSnapshots,
  getOrcaDataRoot,
  isSafeAccountId,
  lookupFallbackWindow,
  mergeQuotaReadings,
  parseAccountListJson,
  parseUsageReadingsJson,
  type RawAccountListResult,
  readAntigravitySnapshots,
  runCli,
  saveQuotaProbe,
} from "../src/providers/orca-accounts";
import {
  type Action,
  createPanelSnapshot,
  defaultView,
  type PanelState,
  parsePanelSnapshot,
} from "../src/shared/protocol";
import { defaults, parseSettings, settingsSchema } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

function setFixtureEnv(t: TestContext, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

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

test("Orca scalar settings and provider maps round trip and reject malformed values", () => {
  const host = Object.fromEntries(settingsSchema.map((s) => [s.key, s.default]));
  assert.deepEqual(parseSettings(host), defaults);
  assert.equal(
    parseSettings({ ...host, antigravityStealthRefreshIntervalMinutes: 5 })
      .antigravityStealthRefreshIntervalMinutes,
    10,
  );
  assert.equal(Object.keys(host).length, Object.keys(defaults).length);
  assert.deepEqual(parseSettings({ providerModels: '{"codex":"mini"}' }).providerModels, {
    codex: "mini",
  });
  assert.equal(parseSettings({}).recommendationQuotaThresholdPercent, 5);
  assert.deepEqual(
    parseSettings({ providerStrategies: '{"codex":{"mode":"rollover","manualGapMinutes":90}}' })
      .providerStrategies,
    { codex: { mode: "rollover", manualGapMinutes: 90 } },
  );
  for (const raw of [
    { recommendationQuotaThresholdPercent: -1 },
    { sharedMinRemainingPercent: -1 },
    { sharedMinRemainingPercent: 101 },
    { sharedMinRemainingPercent: 15.5 },
    { weeklyPaceGuardThresholdPercent: -1 },
    { weeklyPaceGuardThresholdPercent: 101 },
    { weeklyPaceGuardThresholdPercent: 20.5 },
    { staggeredBoopMinutes: -1 },
    { staggeredBoopMinutes: 0.5 },
    { recommendationQuotaThresholdPercent: 101 },
    { recommendationQuotaThresholdPercent: 2.5 },
    { pollIntervalMinutes: 1 },
    { pollIntervalMinutes: 61 },
    { autoBoopEnabled: "false" },
    { activeHoursStart: "24:00" },
    { providerCustomArgs: { claude: "--args" } },
    { providerStrategies: { Codex: { mode: "instant" } } },
    { providerStrategies: { codex: { mode: "unknown" } } },
    { providerStrategies: { codex: { mode: "rollover", manualGapMinutes: 181 } } },
    { providerStrategies: { codex: { mode: "rollover", manualGapMinutes: 1.5 } } },
  ])
    assert.throws(() => parseSettings(raw));
});

test("panel cache validates optional Rollover eligibility and queue time", () => {
  const state: PanelState = {
    accounts: [{ ...account(), rolloverEligible: false, rolloverQueuedUntil: now + 60_000 }],
    settings: defaults,
    uiViewState: defaultView,
    activity: [],
    models: {},
    osScheduled: false,
  };
  const snapshot = createPanelSnapshot(state, now);
  const read = parsePanelSnapshot(snapshot, now);
  assert.equal(read?.accounts[0]?.rolloverQueuedUntil, now + 60_000);
  assert.equal(read?.accounts[0]?.rolloverEligible, false);
  const [cached] = snapshot.accounts;
  assert.ok(cached);
  assert.equal(
    parsePanelSnapshot({ ...snapshot, accounts: [{ ...cached, rolloverEligible: "false" }] }, now),
    null,
  );
  delete cached.rolloverEligible;
  assert.ok(parsePanelSnapshot(snapshot, now));
  cached.rolloverQueuedUntil = Infinity;
  assert.equal(parsePanelSnapshot(snapshot, now), null);
});

test("palette and panel batches share Rollover scheduling, with guarded panel override", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-rollover-"));
  setFixtureEnv(t, { PATH: dir, BLOOPIE_STATE_DIR: dir });
  t.after(async () => {
    await deactivate();
    await rm(dir, { recursive: true, force: true });
  });
  const time = Date.now();
  const future = (minutes: number) => new Date(time + minutes * 60_000).toISOString();
  const active = account({
    accountId: "active",
    fiveHourResetsAt: future(270),
    weeklyResetsAt: future(3000),
  });
  const idle = account({
    profileDir: "private",
    accountId: "idle",
    fiveHourUsedPercent: 0,
    fiveHourResetsAt: null,
    weeklyResetsAt: future(3000),
  });
  const cooldown = { ...idle, accountId: "cooldown" };
  const low = {
    ...idle,
    accountId: "low",
    weeklyRemainingPercent: 20,
    weeklyResetsAt: future(6000),
  };
  const noProfile = {
    ...idle,
    accountId: "no-profile",
    profileDir: undefined,
    weeklyResetsAt: future(600),
  };
  const excluded = { ...idle, accountId: "excluded" };
  const exhausted = { ...idle, accountId: "exhausted", weeklyRemainingPercent: 0 };
  let snapshots = [idle, low, noProfile];
  const state = defaultPersistedState();
  state.meta["claude:excluded"] = { isShared: false, excludedFromAutoBoop: true };
  state.ledger["claude:cooldown"] = { lastBoopAt: time, lastCycleKey: "idle" };
  await writeFile(join(dir, "state.json"), JSON.stringify(state));
  for (const adapter of [claude, codex, antigravity]) {
    t.mock.method(adapter, "isInstalled", async () => adapter === claude);
    t.mock.method(adapter, "fetchAccounts", async () => (adapter === claude ? snapshots : []));
    t.mock.method(adapter, "listAvailableModels", async () => []);
  }
  const booped: string[] = [];
  t.mock.method(claude, "sendBoop", async (target: { accountId: string }) => {
    booped.push(target.accountId);
    return { status: "booped" };
  });
  let request!: (action: Action) => Promise<PanelState>;
  let palette!: () => Promise<string>;
  const noop = () => ({ dispose() {} });
  await activate(
    {
      host: { call: async () => ({}) },
      events: { on: noop },
      commands: {
        register(key: string, callback: typeof palette) {
          if (key === "boop.boopAll") palette = callback;
          return noop();
        },
      },
      storage: { get: async () => undefined, set: async () => {} },
      settings: {
        get: async () => ({ autoBoopEnabled: false }),
        set: async () => {},
        onDidChange: noop,
      },
      panels: {
        handle(_: string, fn: typeof request) {
          request = fn;
          return noop();
        },
        post: noop,
      },
      log: noop,
    } as unknown as OrcaWorkerApi,
    async () => false,
  );
  const instant = await request({ type: "state" });
  assert.deepEqual(instant.settings.providerStrategies, {});
  const pair = instant.accounts.filter(
    ({ accountId }) => accountId === "idle" || accountId === "no-profile",
  );
  assert.equal(pair.length, 2);
  assert.ok(pair.every((item) => !Object.hasOwn(item, "profileDir")));
  const draft = parseSettings({
    ...instant.settings,
    providerStrategies: { claude: { mode: "rollover" } },
  });
  const preview = computeRolloverPlan("claude", pair, draft, {}, Date.now());
  assert.equal(preview.eligibleCount, 1);
  assert.equal(preview.gapMinutes, 0);
  const strict = { ...draft, autoBoopMinWeeklyPercent: 30 };
  const checkPreview = (state: PanelState, settings: typeof draft, count: number, gap: number) => {
    const snapshot = parsePanelSnapshot(createPanelSnapshot(state, time), time);
    assert.ok(snapshot);
    const plan = computeRolloverPlan("claude", snapshot.accounts, settings, {}, time);
    assert.deepEqual([plan.eligibleCount, plan.gapMinutes], [count, gap]);
  };
  checkPreview(instant, strict, 1, 0);
  checkPreview(instant, draft, 2, 150);
  const saved = await request({ type: "settings", patch: { autoBoopMinWeeklyPercent: 30 } });
  checkPreview(saved, draft, 2, 150);
  checkPreview(saved, { ...draft, weeklyPaceGuardThresholdPercent: 30 }, 1, 0);
  snapshots = [active, idle, cooldown, excluded, exhausted, noProfile];
  await request({
    type: "settings",
    patch: { providerStrategies: { claude: { mode: "rollover", manualGapMinutes: 90 } } },
  });
  assert.match(await palette(), /1 queued by Rollover/);
  assert.deepEqual(booped, []);
  const queued = await request({ type: "boopAll" });
  const publicAccounts = createPanelSnapshot(queued, time).accounts;
  const afterCooldown = computeRolloverPlan(
    "claude",
    publicAccounts,
    queued.settings,
    {},
    time + 16 * 60_000,
  );
  assert.equal(afterCooldown.entries.has("claude:cooldown"), false);
  assert.equal(afterCooldown.entries.get("claude:idle")?.nextBoopAt, time + 90 * 60_000);
  assert.equal(
    queued.accounts.find((item) => item.accountId === "idle")?.rolloverQueuedUntil,
    time + 90 * 60_000,
  );
  assert.deepEqual(booped, []);
  await request({ type: "boopAll", bypassRollover: true });
  assert.deepEqual(booped, ["idle"]);
});

test("the headless cron pass defers a Rollover slot and boops a Shared account", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-rollover-cron-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const time = Date.now();
  const idle = account({
    accountId: "idle",
    profileDir: "private",
    fiveHourUsedPercent: 0,
    fiveHourResetsAt: null,
    weeklyResetsAt: new Date(time + 2 * 86_400_000).toISOString(),
  });
  const snapshots = [
    {
      ...idle,
      accountId: "running",
      fiveHourUsedPercent: 50,
      fiveHourResetsAt: new Date(time + 270 * 60_000).toISOString(),
    },
    idle,
    { ...idle, accountId: "shared" },
  ];
  const state = defaultPersistedState();
  state.meta["claude:shared"] = { isShared: true, excludedFromAutoBoop: false };
  await writeFile(join(dir, "state.json"), JSON.stringify(state));
  await writeFile(
    join(dir, "settings.json"),
    JSON.stringify({
      autoBoopEnabled: true,
      providerStrategies: { claude: { mode: "rollover", manualGapMinutes: 90 } },
    }),
  );
  const cli = join(dir, "fixture-cron.mjs");
  await build({
    stdin: {
      contents: `
        import { claude } from './src/providers/claude';
        import { codex } from './src/providers/codex';
        import { antigravity } from './src/providers/antigravity';
        claude.isInstalled = async () => true;
        codex.isInstalled = antigravity.isInstalled = async () => false;
        claude.fetchAccounts = async () => ${JSON.stringify(snapshots)};
        claude.sendBoop = async (account) => {
          process.stdout.write(account.accountId + '\\n');
          return { status: 'booped' };
        };
        await import('./src/cli-boop');
      `,
      resolveDir: process.cwd(),
    },
    outfile: cli,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "fixture-session-state",
        setup(plugin) {
          plugin.onResolve({ filter: /^\.\/core\/switcher$/ }, () => ({
            path: "session",
            namespace: "fixture",
          }));
          plugin.onLoad({ filter: /^session$/, namespace: "fixture" }, () => ({
            contents: "export async function detectProviderActive() { return false; }",
          }));
        },
      },
    ],
  });
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "--cron"], {
    env: { ...process.env, BLOOPIE_STATE_DIR: dir },
    timeout: 10_000,
  });
  assert.equal(stdout.trim(), "shared\ncli-boop: 1 booped, 0 failed");
  const saved = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
  assert.deepEqual(Object.keys(saved.ledger), ["claude:shared"]);
  assert.ok(
    saved.activity.some(({ message }: { message: string }) =>
      message.includes("claude:idle: rollover queued"),
    ),
  );
});

test("CLI invocation preserves special characters without a shell", async () => {
  const value = 'space & % ! " ^ $ (hello)';
  const result = await runCli(process.execPath, [
    "-e",
    "process.stdout.write(process.argv[1])",
    value,
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, value);
});

test("Windows npm provider launchers run their JS entry through Node", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "boop npm space-"));
  const entry = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "process.stdout.write(process.argv[2]);");
  const previousPath = process.env.PATH;
  process.env.PATH = [dir, dirname(process.execPath)].join(delimiter);
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(dir, { recursive: true, force: true });
  });
  const result = await runCli("codex", ["hello & %PATH% !"]);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "hello & %PATH% !");
});

test("Linux uses the actual Orca data directory and honors host overrides", () => {
  assert.equal(
    getOrcaDataRoot("linux", { XDG_CONFIG_HOME: "/config" }, "/home/user"),
    join("/config", "orca"),
  );
  assert.equal(
    getOrcaDataRoot("linux", { ORCA_USER_DATA_PATH: "/custom/orca" }, "/home/user"),
    "/custom/orca",
  );
});

test("Managed account IDs cannot escape Windows or Linux profile directories", () => {
  for (const invalid of [
    "..",
    "../a",
    "a/b",
    "a\\b",
    "a:stream",
    "a|b",
    "CON",
    "NUL.txt",
    "trailing.",
    "trailing ",
  ])
    assert.equal(isSafeAccountId(invalid), false);
  assert.equal(isSafeAccountId("65f5e246-7636-4c49-a0ba-70540e04a3a2"), true);
});

test("Orca native per-account readings are scoped to the correct account", () => {
  const reading = {
    updatedAt: now,
    status: "ok",
    session: { usedPercent: 20 },
    weekly: { usedPercent: 40 },
  };
  const listResult = parseAccountListJson(
    JSON.stringify({
      ok: true,
      result: {
        codex: { accounts: [{ id: "a" }, { id: "b" }, { id: "c" }], activeAccountId: "a" },
        antigravity: { accounts: [{ id: "g" }], activeAccountId: "g" },
        rateLimits: {
          codex: { ...reading, usageMetadata: { readingAccount: { accountId: "a" } } },
          inactiveCodexAccounts: [
            {
              accountId: "b",
              rateLimits: { ...reading, usageMetadata: { readingAccount: { accountId: "b" } } },
            },
            {
              accountId: "c",
              rateLimits: { ...reading, usageMetadata: { readingAccount: { accountId: "b" } } },
            },
          ],
          antigravityAccounts: [{ accountId: "g", rateLimits: reading }],
        },
      },
    }),
  );
  const snapshots = (provider: string) =>
    buildProviderSnapshots({
      provider,
      listResult,
      readings: null,
      availableModels: [],
      nowMs: now,
      resolveProfileDir: () => undefined,
    });
  assert.deepEqual(
    snapshots("codex").map((a) => a.weeklyRemainingPercent),
    [60, 60, null],
  );
  assert.equal(snapshots("antigravity")[0].weeklyRemainingPercent, 60);
});

test("Only the reading account gets live quota. History is scoped, in seconds, and expires", () => {
  const listResult = parseAccountListJson(
    JSON.stringify({
      ok: true,
      result: {
        codex: {
          accounts: [
            { id: "a", workspaceAccountId: "verified-workspace" },
            { id: "b" },
            { id: "c" },
          ],
          activeAccountId: "b",
        },
        rateLimits: {
          codex: {
            updatedAt: now,
            usageMetadata: { readingAccount: { accountId: "a" } },
            session: { usedPercent: 2, resetsAt: now + 600000 },
            weekly: { usedPercent: 82 },
          },
        },
      },
    }),
  );
  const readings = parseUsageReadingsJson(
    JSON.stringify({
      version: 1,
      series: { "local|codex|b|session": { points: [[now / 1000, 45, now / 1000 + 30]] } },
    }),
  );
  const [a, b, c] = buildProviderSnapshots({
    provider: "codex",
    listResult,
    readings,
    availableModels: [],
    nowMs: now,
    resolveProfileDir: () => undefined,
  });
  assert.deepEqual(
    [
      a.effectiveRemainingPercent,
      a.isActiveInOrca,
      b.fiveHourUsedPercent,
      b.isActiveInOrca,
      c.fiveHourUsedPercent,
    ],
    [18, false, 45, true, null],
  );
  assert.ok(c.readError);
  assert.equal(a.workspaceAccountId, "verified-workspace");
  assert.equal(lookupFallbackWindow(readings, "codex", "b", "session", now + 30001), null);
  assert.equal(parseAccountListJson("not JSON"), null);
  const pools = parseAntigravityPools(
    {
      buckets: [
        { id: "gemini-5h", usedPercent: 22 },
        { id: "3p-weekly", usedPercent: 100 },
      ],
    },
    () => null,
    ["gemini-4", "claude-sonnet"],
    now,
  );
  assert.deepEqual(
    pools?.map((p) => [p.poolId, p.fiveHourRemainingPercent, p.weeklyRemainingPercent]),
    [
      ["gemini", 78, null],
      ["claude-gpt", null, 0],
    ],
  );
});

test("Antigravity recommends a running zero-use window and ignores cached idle placeholders", () => {
  const source = now - 60 * 60_000;
  const [active, running, sleepy] = buildProviderSnapshots({
    provider: "antigravity",
    listResult: {
      providers: {
        antigravity: {
          activeAccountId: "active",
          accounts: [{ id: "active" }, { id: "running" }, { id: "sleepy" }],
        },
      },
      rateLimits: {
        antigravity: {
          updatedAt: source,
          usageMetadata: { readingAccount: { accountId: "active" } },
          buckets: [{ id: "gemini-5h", usedPercent: 10, resetsAt: now + 10 * 60_000 }],
        },
      },
    },
    readings: {
      version: 1,
      series: {
        "local|antigravity|running|gemini-5h": { points: [[source / 1000, 0, now / 1000 + 3600]] },
        "local|antigravity|sleepy|gemini-5h": {
          points: [[source / 1000, 0, source / 1000 + 17_999]],
        },
      },
    },
    nowMs: now,
    availableModels: [],
    resolveProfileDir: () => undefined,
    buildModelPools: ({ matchingRateLimit, lookupFallback }) =>
      parseAntigravityPools(matchingRateLimit, lookupFallback, [], now),
  }).map(account);

  assert.equal(rankAccount(running, defaults, now).status, "active");
  assert.equal(shouldBoop(running, defaults, now).reason, "not_idle");
  assert.equal(sleepy.fiveHourResetsAt, null);
  assert.equal(rankAccount(sleepy, defaults, now).status, "idle");
  const { heroes, ranks } = computeProviderHeroes([active, running, sleepy], defaults, now);
  assert.equal(heroes[0].king?.accountId, "active");
  assert.equal(heroes[0].next?.accountId, "running");
  assert.equal(ranks.size, 2);
});

test("Codex exposes old weekly readings for display only while their reset is still ahead", () => {
  const inSeconds = now / 1000;
  const lastRead = inSeconds - 8 * 3600;
  const reset = inSeconds + 24 * 3600;
  const [team, expired, fresh] = buildProviderSnapshots({
    provider: "codex",
    listResult: {
      providers: { codex: { accounts: [{ id: "team" }, { id: "expired" }, { id: "fresh" }] } },
      rateLimits: {},
    },
    readings: {
      version: 1,
      series: {
        "local|codex|team|session": { points: [[inSeconds, 1, inSeconds + 3600]] },
        "local|codex|team|weekly": { points: [[lastRead, 40, reset]] },
        "local|codex|expired|weekly": { points: [[lastRead, 60, inSeconds - 60]] },
        "local|codex|fresh|weekly": { points: [[inSeconds, 25, reset]] },
      },
    },
    availableModels: [],
    nowMs: now,
    resolveProfileDir: () => undefined,
  });
  assert.equal(team.fiveHourRemainingPercent, 99);
  assert.equal(team.effectiveRemainingPercent, 99);
  assert.equal(team.weeklyRemainingPercent, null);
  assert.equal(team.weeklyResetsAt, null);
  assert.equal(team.readError, undefined);
  assert.deepEqual(team.lastKnownQuota?.weekly, {
    remainingPercent: 60,
    updatedAt: new Date(lastRead * 1000).toISOString(),
    resetsAt: new Date(reset * 1000).toISOString(),
  });
  assert.equal(expired.lastKnownQuota, undefined);
  assert.equal(expired.weeklyLastResetAt, new Date((inSeconds - 60) * 1000).toISOString());
  assert.equal(fresh.weeklyRemainingPercent, 75);
  assert.equal(fresh.lastKnownQuota, undefined);
});

test("Claude account refresh preserves the source timestamp and honors the weekly freshness limit", () => {
  const observed = now - 61 * 60_000;
  const reset = now + 24 * 3600_000;
  const timings = {
    updatedAt: observed,
    session: { usedPercent: 0 },
    weekly: { usedPercent: 98, resetsAt: reset },
    usageMetadata: { readingAccount: { accountId: "work" } },
  };
  const [work, personal] = buildProviderSnapshots({
    provider: "claude",
    listResult: {
      providers: { claude: { accounts: [{ id: "work" }, { id: "personal" }] } },
      rateLimits: { claude: timings },
    },
    readings: {
      version: 1,
      series: { "local|claude|work|weekly": { points: [[observed / 1000, 98, reset / 1000]] } },
    },
    availableModels: [],
    resolveProfileDir: () => undefined,
    nowMs: now,
  });
  assert.equal(work.fetchedAt, new Date(now).toISOString());
  assert.equal(work.weeklyRemainingPercent, null);
  assert.equal(work.lastKnownQuota?.weekly?.updatedAt, new Date(observed).toISOString());
  assert.equal(work.lastKnownQuota?.weekly?.resetsAt, new Date(reset).toISOString());
  assert.equal(shouldBoop(account(work), defaults, now).reason, "unreadable_quota");
  assert.equal(personal.lastKnownQuota, undefined);
});

test("concurrent quota saves retain each account and only accept newer readings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orca-boop-quota-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = { provider: "codex", accountId: "team" };
  const observed = now / 1000;
  await Promise.all([
    saveQuotaProbe(target, { weekly: [observed, 40, observed + 3600] }, dir),
    saveQuotaProbe(target, { weekly: [observed - 1, 80, observed + 3600] }, dir),
    saveQuotaProbe({ ...target, accountId: "personal" }, { session: [observed, 20, null] }, dir),
  ]);
  const history = parseUsageReadingsJson(await readFile(join(dir, "quota", "codex.json"), "utf8"));
  assert.equal(lookupFallbackWindow(history, "codex", "team", "weekly", now)?.remainingPercent, 60);
  assert.equal(
    lookupFallbackWindow(history, "codex", "personal", "session", now)?.remainingPercent,
    80,
  );
  assert.equal(lookupFallbackWindow(history, "codex", "personal", "weekly", now), null);
  assert.equal(lookupFallbackWindow(history, "claude", "team", "weekly", now), null);
});

test("weekly refresh is due at one hour or reset, with longer backoff after repeated misses", () => {
  const reset = now + 15 * 60_000;
  const reading = {
    weeklyReadAt: new Date(now).toISOString(),
    weeklyResetsAt: new Date(reset).toISOString(),
  };
  assert.equal(quotaRefreshAt(reading), reset);
  assert.equal(quotaRefreshAt({ ...reading, weeklyResetsAt: null }), now + 60 * 60_000);
  const firstFailure = quotaAttemptAfter(now, false);
  assert.equal(quotaRefreshAt(reading, firstFailure), now + 30 * 60_000);
  const secondFailure = quotaAttemptAfter(firstFailure.retryAt, false, firstFailure);
  assert.equal(secondFailure.retryAt, firstFailure.retryAt + 120 * 60_000);
  assert.equal(quotaAttemptAfter(secondFailure.retryAt, true, secondFailure).failures, 0);
});

test("Antigravity keeps weekly quota in its own pool after the five-hour reading expires", () => {
  const [snapshot] = buildProviderSnapshots({
    provider: "antigravity",
    listResult: { providers: { antigravity: { accounts: [{ id: "a" }] } }, rateLimits: {} },
    readings: {
      version: 1,
      series: {
        "local|antigravity|a|gemini-5h": { points: [[now / 1000 - 60, 1, now / 1000 - 1]] },
        "local|antigravity|a|gemini-weekly": { points: [[now / 1000 - 60, 36, now / 1000 + 3600]] },
        "local|antigravity|a|3p-5h": { points: [[now / 1000 - 60, 0, null]] },
      },
    },
    availableModels: [],
    nowMs: now,
    resolveProfileDir: () => undefined,
    buildModelPools: ({ lookupFallback }) => parseAntigravityPools(null, lookupFallback, [], now),
  });
  assert.equal(snapshot.readError, undefined);
  assert.equal(snapshot.fiveHourRemainingPercent, null);
  assert.equal(snapshot.effectiveRemainingPercent, 64);
  assert.equal(snapshot.lastKnownQuota, undefined);
  assert.equal(isReadableQuota(snapshot), false);
});

test("Verified Antigravity snapshots survive a switch and reload until each window expires", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "boop-quota-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const updatedAt = now - 12_345;
  const list = (
    activeAccountId: string,
    readingAccountId: string,
    usedPercent: number,
    time = updatedAt,
  ): RawAccountListResult => ({
    providers: {
      antigravity: { accounts: ["a", "b", "c"].map((id) => ({ id })), activeAccountId },
    },
    rateLimits: {
      antigravity: {
        updatedAt: time,
        status: "ok",
        usageMetadata: { readingAccount: { accountId: readingAccountId } },
        buckets: [
          { id: "gemini-5h", usedPercent, resetsAt: now + 60_000 },
          { id: "gemini-weekly", usedPercent: usedPercent + 35, resetsAt: now + 8 * 3600_000 },
          { id: "3p-5h", usedPercent: 23, resetsAt: now + 90_000 },
        ],
      },
    },
  });
  await Promise.all([
    readAntigravitySnapshots(list("a", "a", 0), dir, now),
    readAntigravitySnapshots(list("b", "b", 4), dir, now),
  ]);
  await readAntigravitySnapshots(list("a", "a", 1, updatedAt - 1000), dir, now);
  const afterSwitch = list("c", "a", 50, now);
  const cached = await readAntigravitySnapshots(afterSwitch, dir, now);
  assert.equal(cached.series["local|antigravity|a|gemini-5h"].points[0][0], updatedAt / 1000);
  assert.equal(cached.series["local|antigravity|c|gemini-5h"], undefined);
  const history = {
    version: 1,
    series: {
      "local|antigravity|a|gemini-weekly": {
        points: [[(updatedAt - 1000) / 1000, 36, null] as [number, number, null]],
      },
    },
  };
  const read = (time: number) =>
    buildProviderSnapshots({
      provider: "antigravity",
      listResult: { ...afterSwitch, rateLimits: {} },
      readings: mergeQuotaReadings(history, cached),
      availableModels: [],
      nowMs: time,
      resolveProfileDir: () => undefined,
      buildModelPools: ({ matchingRateLimit, lookupFallback }) =>
        parseAntigravityPools(matchingRateLimit, lookupFallback, [], time),
    });
  const [a, b, c] = read(now);
  assert.deepEqual(
    [a.isActiveInOrca, a.fiveHourRemainingPercent, a.weeklyRemainingPercent],
    [false, 100, 65],
  );
  assert.equal(a.fiveHourResetsAt, new Date(now + 60_000).toISOString());
  assert.equal(a.modelPools?.[1].fiveHourRemainingPercent, 77);
  assert.deepEqual([b.fiveHourRemainingPercent, b.weeklyRemainingPercent], [96, 61]);
  assert.equal(c.fiveHourRemainingPercent, null);
  assert.equal(read(now + 60_000)[0].fiveHourRemainingPercent, null);
  const [expired] = read(updatedAt + 6 * 3600_000 + 1);
  assert.equal(expired.weeklyRemainingPercent, null);
  assert.deepEqual(expired.lastKnownQuota?.weekly, {
    remainingPercent: 65,
    updatedAt: new Date(updatedAt).toISOString(),
    resetsAt: new Date(now + 8 * 3600_000).toISOString(),
  });
  assert.equal(shouldBoop(account(expired), defaults, now).reason, "read_error");
});

test("Antigravity displays stale quota from one account and pool while live quota is unavailable", () => {
  const time = now / 1000;
  const read = (rateLimits: RawAccountListResult["rateLimits"] = {}) =>
    buildProviderSnapshots({
      provider: "antigravity",
      listResult: {
        providers: {
          antigravity: {
            accounts: ["a", "b", "c", "d"].map((id) => ({ id })),
            activeAccountId: rateLimits.antigravity ? "a" : undefined,
          },
        },
        rateLimits,
      },
      readings: {
        version: 1,
        series: {
          "local|antigravity|a|gemini-5h": {
            points: [
              [time - 60, 100, time - 1],
              [time - 120, 10, time - 1],
              [time + 180, 50, null],
            ],
          },
          "local|antigravity|a|gemini-weekly": {
            points: [[time - 420 * 60, 36, time + 3600]],
          },
          "local|antigravity|b|3p-5h": { points: [[time - 60, 75, time - 1]] },
          "local|antigravity|c|gemini-weekly": { points: [[time - 60, 23, time - 1]] },
          "local|antigravity|c|3p-5h": { points: [[time - 60, 90, time - 1]] },
          "local|codex|d|gemini-weekly": { points: [[time - 60, 21, time - 1]] },
        },
      },
      availableModels: [],
      nowMs: now,
      resolveProfileDir: () => undefined,
      buildModelPools: ({ matchingRateLimit, lookupFallback }) =>
        parseAntigravityPools(matchingRateLimit, lookupFallback, [], now),
    });

  const [stale, thirdParty, geminiOnly, missing] = read();
  assert.deepEqual(stale.lastKnownQuota, {
    poolLabel: "Gemini",
    fiveHour: {
      remainingPercent: 0,
      updatedAt: at(-1),
      resetsAt: new Date(now - 1000).toISOString(),
    },
    weekly: { remainingPercent: 64, updatedAt: at(-420), resetsAt: at(60) },
  });
  assert.equal(thirdParty.lastKnownQuota?.poolLabel, "Claude / GPT");
  assert.equal(thirdParty.lastKnownQuota?.fiveHour?.remainingPercent, 25);
  assert.equal(geminiOnly.lastKnownQuota?.poolLabel, "Gemini");
  assert.equal(geminiOnly.lastKnownQuota?.weekly?.remainingPercent, 77);
  assert.equal(geminiOnly.lastKnownQuota?.fiveHour, undefined);
  assert.equal(missing.lastKnownQuota, undefined);
  assert.deepEqual(stale.quotaEstimate, {
    fiveHour: stale.lastKnownQuota?.fiveHour,
    weekly: stale.lastKnownQuota?.weekly,
  });
  assert.equal(missing.quotaEstimate, undefined);
  assert.equal(thirdParty.quotaEstimate, undefined);
  assert.equal(stale.readError, "No fresh quota reading available");
  assert.deepEqual(
    [
      stale.fiveHourUsedPercent,
      stale.fiveHourRemainingPercent,
      stale.fiveHourResetsAt,
      stale.weeklyUsedPercent,
      stale.weeklyRemainingPercent,
      stale.weeklyResetsAt,
      stale.effectiveRemainingPercent,
    ],
    [null, null, null, null, null, null, null],
  );
  assert.equal(stale.modelPools, undefined);
  assert.equal(isReadableQuota(stale), false);
  assert.equal(shouldBoop(account(stale), defaults, now).reason, "read_error");
  assert.equal(rankAccount(account(stale), defaults, now).status, "unreadable");

  const [fresh, other] = read({
    antigravity: {
      updatedAt: now,
      usageMetadata: { readingAccount: { accountId: "a" } },
      buckets: [
        { id: "gemini-5h", usedPercent: 12, resetsAt: now + 60_000 },
        { id: "gemini-weekly", usedPercent: 14, resetsAt: now + 3_600_000 },
      ],
    },
  });
  assert.equal(fresh.lastKnownQuota, undefined);
  assert.equal(fresh.quotaEstimate, undefined);
  assert.equal(fresh.readError, undefined);
  assert.equal(fresh.effectiveRemainingPercent, 86);
  assert.equal(isReadableQuota(fresh), true);
  assert.deepEqual(other.lastKnownQuota, thirdParty.lastKnownQuota);
});

test("OS schedule uses quoted paths, removes only its entry and never overwrites unreadable crontabs", async () => {
  const opts = {
    scriptPath: "/dir with spaces/a&b.mjs",
    nodePath: "/bin/node",
    enabled: true,
    intervalMinutes: 10,
    logPath: "/tmp/boop.log",
  };
  const line = buildCronLine(opts);
  const existing = "# Keep this comment\n\n0 0 * * * run # orca-boop-other\n";
  assert.equal(updateCrontab(updateCrontab(existing, line), null), existing);
  assert.match(buildLaunchdPlist(opts), /a&amp;b/);
  assert.match(buildWindowsTaskArgs({ ...opts, wake: true }).args.join(" "), /WakeToRun/);
  const calls: string[] = [];
  const result = await syncOsSchedule(opts, {
    platform: "linux",
    async run(_, args) {
      calls.push(args[0]);
      throw Object.assign(new Error("permission denied"), {
        code: 1,
        stderr: "crontab: can't open 'root': Permission denied\n",
      });
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ["-l"]);
});

test("cron reads Vixie and BusyBox absence diagnostics before creating a job", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-empty-cron-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = {
    enabled: true,
    intervalMinutes: 35,
    nodePath: process.execPath,
    scriptPath: join(dir, "cli.mjs"),
    logPath: join(dir, "cli.log"),
    stateDir: dir,
  };
  for (const [code, stderr, absent] of [
    [1, "no crontab for root\n", true],
    [1, "crontab: can't open 'root': No such file or directory\n", true],
    [1, "crontab: unexpected read failure\n", false],
    [1, "no crontab for root\nPermission denied\n", false],
    [2, "no crontab for root\n", false],
  ] as const) {
    const writes: string[] = [];
    const result = await syncOsSchedule(options, {
      platform: "linux",
      async run(_file, args, options) {
        if (args[0] === "-l") throw Object.assign(new Error(stderr), { code, stderr });
        writes.push(options?.input ?? "");
        return "";
      },
    });
    assert.equal(result.ok, absent, result.error);
    assert.equal(writes.length, absent ? 1 : 0);
    if (absent) assert.match(writes[0], /^\* \* \* \* \* .* # bloopie\n$/);
  }
});

test("Linux cron uses a short launcher even with a long desktop PATH", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie cron 水 ' &-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const orca = join("relative folder", "orca-ide");
  const data = join("relative folder", "Orca 水");
  const desktopPath = Array(200).fill("directory with spaces").join(delimiter);
  setFixtureEnv(t, {
    PATH: desktopPath,
    BLOOPIE_STATE_DIR: relative(process.cwd(), dir),
    ORCA_BOOP_STATE_DIR: "legacy-state",
    ORCA_CLI_COMMAND: orca,
    ORCA_USER_DATA_PATH: data,
  });
  let crontab = "0 0 * * * existing\n*/5 * * * * legacy # orca-boop\n";
  const options = {
    enabled: true,
    nodePath: process.execPath,
    scriptPath: relative(process.cwd(), join(dir, "cli.mjs")),
    logPath: join(dir, "log"),
    intervalMinutes: 10,
  };
  const deps = {
    platform: "linux" as const,
    async run(_file: string, args: string[], options?: { input?: string }) {
      if (args[0] === "-l") return crontab;
      crontab = options?.input ?? "";
      return "";
    },
  };
  await writeFile(join(dir, "cron-launch.sh"), "legacy launcher\n");
  assert.equal(await isOsScheduleEnabled(deps), true);
  assert.equal((await syncOsSchedule(options, deps)).ok, true);
  assert.ok(crontab.length < 1000);
  assert.match(crontab, /cron-poll\.sh/);
  const launcher = await readFile(join(dir, "cron-poll.sh"), "utf8");
  assert.ok(
    launcher.includes(
      desktopPath
        .split(delimiter)
        .map((entry) => resolve(entry))
        .join(delimiter),
    ),
  );
  assert.match(launcher, / --cron\n$/);
  await assert.rejects(readFile(join(dir, "cron-launch.sh")), { code: "ENOENT" });
  if (process.platform === "linux") {
    await writeFile(
      join(dir, "cli.mjs"),
      `
      console.log(JSON.stringify([process.env.BLOOPIE_STATE_DIR, process.env.ORCA_CLI_COMMAND,
        process.env.ORCA_USER_DATA_PATH, process.argv[2]]));
    `,
    );
    const { stdout } = await promisify(execFile)("/bin/sh", [join(dir, "cron-poll.sh")], {
      cwd: dir,
      env: { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH },
    });
    assert.deepEqual(JSON.parse(stdout), [dir, resolve(orca), resolve(data), "--cron"]);
  }
  assert.equal(await isOsScheduleEnabled(deps), true);
  assert.equal((await syncOsSchedule({ ...options, enabled: false }, deps)).ok, true);
  assert.equal(crontab, "0 0 * * * existing\n");
  await assert.rejects(readFile(join(dir, "cron-poll.sh")));
});

test("both Windows task variants register absolute paths and an allowlisted runner config", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie task 水 &-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const orca = join("relative folder", "orca-ide.exe");
  const desktopPath = join("relative folder", "bin");
  const data = join("relative folder", "Orca 水");
  setFixtureEnv(t, {
    BLOOPIE_STATE_DIR: relative(process.cwd(), dir),
    ORCA_BOOP_STATE_DIR: "legacy-state",
    ORCA_CLI_COMMAND: orca,
    ORCA_USER_DATA_PATH: data,
    PATH: desktopPath,
    UNRELATED_TOKEN: "fixture",
  });
  assert.equal(
    getStateDir({ ORCA_BOOP_STATE_DIR: "legacy-state" }, "win32"),
    resolve("legacy-state"),
  );
  const script = join(dir, "fixture 水.mjs");
  const config = join(dir, "windows-schedule.json");
  const options = {
    enabled: true,
    intervalMinutes: 35,
    scriptPath: relative(process.cwd(), script),
  };
  for (const wake of [false, true]) {
    const calls: string[] = [];
    const result = await syncOsSchedule(
      { ...options, wake },
      {
        platform: "win32",
        async run(file, args, options) {
          calls.push(file);
          if (file === "schtasks") {
            assert.deepEqual(args, ["/Delete", "/F", "/TN", "OrcaBoop"]);
          } else {
            assert.equal(options?.env?.BLOOPIE_NODE, process.execPath);
            assert.equal(options?.env?.BLOOPIE_ARGS, `"${script}" --schedule-config="${config}"`);
            assert.equal(options?.env?.BLOOPIE_INTERVAL, "35");
            assert.equal(args.join(" ").includes("WakeToRun"), wake);
            assert.equal(args.join(" ").includes(dir), false);
          }
          return "";
        },
      },
    );
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(calls, ["powershell.exe", "schtasks"]);
    assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {
      BLOOPIE_STATE_DIR: dir,
      ORCA_CLI_COMMAND: resolve(orca),
      ORCA_USER_DATA_PATH: resolve(data),
      PATH: resolve(desktopPath),
    });
  }
  const calls: string[] = [];
  const failed = await syncOsSchedule(options, {
    platform: "win32",
    async run(file) {
      calls.push(file);
      throw new Error("Task Scheduler denied registration");
    },
  });
  assert.deepEqual(failed, { ok: false, error: "Task Scheduler denied registration" });
  assert.deepEqual(calls, ["powershell.exe"]);
  const removed: string[] = [];
  const uninstall = await syncOsSchedule(
    { ...options, enabled: false },
    {
      platform: "win32",
      async run(file, args) {
        assert.equal(file, "schtasks");
        assert.deepEqual(args.slice(0, 3), ["/Delete", "/F", "/TN"]);
        removed.push(args[3]);
        return "";
      },
    },
  );
  assert.equal(uninstall.ok, true, uninstall.error);
  assert.deepEqual(removed, ["OrcaBoop", "Bloopie"]);
  await assert.rejects(readFile(config), { code: "ENOENT" });
});

test("Windows runner creates and removes a native Task Scheduler job", {
  skip: process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "boop schedule space-"));
  const options = {
    enabled: true,
    nodePath: process.execPath,
    scriptPath: join(dir, "noop.mjs"),
    intervalMinutes: 60,
  };
  await writeFile(options.scriptPath, "// no-op test job");
  t.after(async () => {
    await syncOsSchedule({ ...options, enabled: false });
    await rm(dir, { recursive: true, force: true });
  });
  const created = await syncOsSchedule(options);
  assert.equal(created.ok, true, created.error);
  assert.equal(await isOsScheduleEnabled(), true);
  const removed = await syncOsSchedule({ ...options, enabled: false });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(await isOsScheduleEnabled(), false);
});

test("worker serves cached quota before the live list and never switches from cache alone", {
  timeout: 8000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-cache-runtime-"));
  setFixtureEnv(t, {
    BLOOPIE_STATE_DIR: dir,
    ORCA_USER_DATA_PATH: dir,
    PATH: dir,
    ORCA_CLI_COMMAND: process.execPath,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signedOut = false;
  const realExec = execFile;
  const mockExec = t.mock.method(
    childProcess,
    "execFile",
    (
      command: string,
      args: string[],
      options: object,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (command === process.execPath && args[0] === "account") {
        callback(
          null,
          signedOut
            ? JSON.stringify({
                ok: true,
                result: { claude: { accounts: [], activeAccountId: null } },
              })
            : "unavailable",
          "",
        );
        return {};
      }
      return Reflect.apply(realExec, childProcess, [command, args, options, callback]);
    },
  );
  syncBuiltinESMExports();
  t.after(async () => {
    release();
    await deactivate();
    mockExec.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });
  const cached = account({
    accountId: "cache-only",
    profileDir: "private",
    fiveHourRemainingPercent: 88,
  });
  await savePanelCache(
    dir,
    createPanelSnapshot({
      accounts: [cached],
      models: { claude: ["cached-model"] },
      settings: defaults,
      activity: [],
      osScheduled: false,
      uiViewState: defaultView,
    }),
  );
  for (const provider of [antigravity, claude, codex]) {
    t.mock.method(provider, "fetchAccounts", async () => {
      await gate;
      return [];
    });
    t.mock.method(provider, "listAvailableModels", async () => []);
  }
  const switchAccount = t.mock.method(claude, "switchAccount", async () => ({ ok: true }));
  let request!: (action: Action) => Promise<PanelState>;
  const noop = () => ({ dispose() {} });
  await activate(
    {
      host: { call: async () => ({}) },
      events: { on: noop },
      commands: { register: noop },
      storage: { get: async () => undefined, set: async () => {} },
      settings: { get: async () => ({ autoBoopEnabled: false }), onDidChange: noop },
      panels: {
        handle(_: string, fn: typeof request) {
          request = fn;
          return noop();
        },
        post: noop,
      },
      log: noop,
    } as unknown as OrcaWorkerApi,
    async () => false,
  );
  try {
    const state = await Promise.race([
      request({ type: "state" }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("State waited for live account listing")), 400).unref();
      }),
    ]);
    assert.equal(state.accounts[0]?.fiveHourRemainingPercent, 88);
    assert.equal(state.accounts[0]?.profileDir, undefined);
  } finally {
    release();
  }
  await assert.rejects(request({ type: "switch", key: "claude:cache-only" }), /Account not found/);
  assert.equal(switchAccount.mock.calls.length, 0);
  assert.equal((await request({ type: "state" })).accounts[0]?.fiveHourRemainingPercent, 88);
  signedOut = true;
  let state = await request({ type: "refresh", force: true });
  const deadline = performance.now() + 2000;
  while (state.quotaRefreshing) {
    assert.ok(performance.now() < deadline);
    await new Promise((resolve) => setTimeout(resolve, 5));
    state = await request({ type: "state" });
  }
  assert.deepEqual(state.accounts, []);
  await deactivate();
  assert.deepEqual(JSON.parse(await readFile(join(dir, "panel-cache.json"), "utf8")).accounts, []);
});

test("worker reuses fresh catalogs and keeps model requests out of keep-warm and quota refresh", {
  timeout: 8000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-warm-runtime-"));
  setFixtureEnv(t, {
    BLOOPIE_STATE_DIR: dir,
    ORCA_USER_DATA_PATH: dir,
    PATH: dir,
    ORCA_CLI_COMMAND: "",
  });
  let currentTime = Date.now();
  t.mock.method(Date, "now", () => currentTime);
  let warm!: () => void;
  const realInterval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (callback: () => void, delay: number) => {
    if (delay === 450_000) warm = callback;
    return realInterval(callback, delay);
  });
  let releaseModels!: () => void;
  const modelGate = new Promise<void>((resolve) => {
    releaseModels = resolve;
  });
  t.after(async () => {
    releaseModels();
    await deactivate();
    await rm(dir, { recursive: true, force: true });
  });
  const providers = [antigravity, claude, codex];
  const fresh = account({
    weeklyReadAt: new Date(currentTime).toISOString(),
    fetchedAt: new Date(currentTime).toISOString(),
    weeklyResetsAt: new Date(currentTime + 24 * 60 * 60_000).toISOString(),
    fiveHourResetsAt: new Date(currentTime + 24 * 60 * 60_000).toISOString(),
  });
  const models = Object.fromEntries(providers.map(({ id }) => [id, ["fixture-model"]]));
  await savePanelCache(
    dir,
    createPanelSnapshot({
      accounts: [fresh],
      models,
      settings: defaults,
      activity: [],
      osScheduled: false,
      uiViewState: defaultView,
    }),
    Object.fromEntries(
      providers.map(({ id }) => [id, currentTime - MODEL_CATALOG_TTL_MS + 60_000]),
    ),
  );
  const fetches = providers.map((provider) =>
    t.mock.method(provider, "fetchAccounts", async () => (provider === claude ? [fresh] : [])),
  );
  const catalogs = providers.map((provider) =>
    t.mock.method(provider, "listAvailableModels", async () => {
      await modelGate;
      return ["new-model"];
    }),
  );
  let request!: (action: Action) => Promise<PanelState>;
  let startupDone = false;
  const noop = () => ({ dispose() {} });
  await activate(
    {
      host: { call: async () => ({}) },
      events: { on: noop },
      commands: { register: noop },
      storage: {
        get: async () => undefined,
        set: async () => {
          startupDone = true;
        },
      },
      settings: {
        get: async () => ({ autoBoopEnabled: false, pollIntervalMinutes: 60 }),
        onDidChange: noop,
      },
      panels: {
        handle(_: string, fn: typeof request) {
          request = fn;
          return noop();
        },
        post: noop,
      },
      log: noop,
    } as unknown as OrcaWorkerApi,
    async () => false,
  );
  async function waitFor(ready: () => boolean | Promise<boolean>) {
    const deadline = performance.now() + 2000;
    while (!(await ready())) {
      assert.ok(performance.now() < deadline, "Worker did not reach the expected stage");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  await waitFor(() => startupDone);
  await withDiskLock(dir, async () => {});
  assert.deepEqual(
    fetches.map((fetch) => fetch.mock.calls.length),
    [1, 1, 1],
  );
  assert.deepEqual(
    catalogs.map((catalog) => catalog.mock.calls.length),
    [0, 0, 0],
  );

  const passive = await request({ type: "refresh" });
  assert.equal(passive.quotaRefreshing, undefined);
  assert.deepEqual(
    fetches.map((fetch) => fetch.mock.calls.length),
    [1, 1, 1],
  );
  currentTime += 450_000;
  const warmStarted = performance.now();
  warm();
  warm();
  await waitFor(
    async () =>
      fetches[0].mock.calls.length === 2 && !(await request({ type: "state" })).quotaRefreshing,
  );
  if (process.env.BLOOPIE_PERF_LOG === "1") {
    console.log(
      "Fixture keep-warm completion ms",
      Math.round((performance.now() - warmStarted) * 100) / 100,
    );
  }
  assert.deepEqual(
    fetches.map((fetch) => fetch.mock.calls.length),
    [2, 2, 2],
  );
  assert.deepEqual(
    catalogs.map((catalog) => catalog.mock.calls.length),
    [0, 0, 0],
  );

  const force = await Promise.all([
    request({ type: "refresh", force: true }),
    request({ type: "refresh", force: true }),
  ]);
  assert.ok(force.every((state) => state.quotaRefreshing));
  await waitFor(async () => !(await request({ type: "state" })).quotaRefreshing);
  assert.deepEqual(
    fetches.map((fetch) => fetch.mock.calls.length),
    [3, 3, 3],
  );
  assert.deepEqual(
    catalogs.map((catalog) => catalog.mock.calls.length),
    [1, 1, 1],
  );
  assert.deepEqual((await request({ type: "state" })).models.claude, ["fixture-model"]);
  releaseModels();
  await waitFor(async () => (await request({ type: "state" })).models.claude[0] === "new-model");
});

test("worker RPC persists view and metadata, blocks duplicate boops, and refreshes after switch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orca-boop-test-"));
  setFixtureEnv(t, { PATH: dir });
  const old = process.env.ORCA_BOOP_STATE_DIR;
  process.env.ORCA_BOOP_STATE_DIR = dir;
  t.after(async () => {
    await deactivate();
    if (old) process.env.ORCA_BOOP_STATE_DIR = old;
    else delete process.env.ORCA_BOOP_STATE_DIR;
    await rm(dir, { recursive: true, force: true });
  });
  for (const provider of [antigravity, claude, codex]) {
    t.mock.method(provider, "isInstalled", async () => provider === claude);
    if (provider !== claude) {
      t.mock.method(provider, "fetchAccounts", async () => []);
      t.mock.method(provider, "listAvailableModels", async () => []);
    }
  }
  let switched = false;
  let failFetch = false;
  let includeUnverifiedProbe = false;
  t.mock.method(antigravity, "fetchAccounts", async () =>
    includeUnverifiedProbe
      ? [
          account({
            provider: "antigravity",
            accountId: "unverified-probe",
            email: "fixture@example.invalid",
            isActiveInOrca: true,
          }),
        ]
      : [],
  );
  const send = t.mock.method(
    claude,
    "sendBoop",
    async (_account: unknown, _options: { model?: string }) => ({ status: "booped" }),
  );
  t.mock.method(claude, "fetchAccounts", async () => {
    if (failFetch) throw Error("Orca temporarily unavailable");
    return [
      account({
        profileDir: "private",
        workspaceAccountId: "private-workspace",
        readError: undefined,
        availableModels: ["haiku"],
        fiveHourUsedPercent: 0,
        fiveHourResetsAt: null,
        isActiveInOrca: switched,
      }),
    ];
  });
  t.mock.method(claude, "listAvailableModels", async () => ["haiku"]);
  t.mock.method(claude, "switchAccount", async () => {
    switched = true;
    return { ok: true };
  });
  let request!: (action: Action) => Promise<PanelState>;
  const writes: Record<string, unknown> = {};
  const noop = () => ({ dispose() {} });
  await withDiskLock(dir, async () => {
    await activate(
      {
        host: { call: async () => ({}) },
        events: { on: noop },
        commands: { register: noop },
        storage: { get: async () => undefined, set: async () => {} },
        settings: {
          set: async (k: string, v: unknown) => {
            writes[k] = v;
          },
          get: async () => ({ autoBoopEnabled: false }),
          onDidChange: noop,
        },
        panels: {
          handle(_: string, fn: typeof request) {
            request = fn;
            return noop();
          },
          post: noop,
        },
        log: noop,
      } as unknown as OrcaWorkerApi,
      async () => false,
    );
    assert.equal((await request({ type: "state" })).accounts.length, 1);
    failFetch = true;
    const degraded = await refresh();
    assert.equal(degraded.accounts.length, 1);
    assert.ok(degraded.accounts[0].readError && degraded.accountLoadError);
    failFetch = false;
    assert.equal((await refresh()).accountLoadError, undefined);
  });
  async function refresh() {
    let state = await request({ type: "refresh", force: true });
    const deadline = Date.now() + 3000;
    while (state.quotaRefreshing && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = await request({ type: "state" });
    }
    assert.equal(state.quotaRefreshing, undefined);
    return state;
  }
  const key = "claude:a";
  const state = await refresh();
  assert.deepEqual(state, JSON.parse(JSON.stringify(state)));
  assert.equal(state.accounts[0].workspaceAccountId, undefined);
  assert.equal(state.accounts[0].profileDir, undefined);
  await request({ type: "view", view: { ...defaultView, search: "alpha" } });
  await request({ type: "meta", key, patch: { isShared: true } });
  assert.equal(send.mock.calls.length, 0);
  await request({
    type: "settings",
    patch: {
      recommendationQuotaThresholdPercent: 12,
      providerModels: { claude: "gone" },
      providerCustomArgs: { claude: ["--max-turns", "1"] },
    },
  });
  assert.equal(writes.providerModels, '{"claude":"gone"}');
  assert.equal(writes.providerCustomArgs, '{"claude":["--max-turns","1"]}');
  assert.equal(writes.recommendationQuotaThresholdPercent, 12);
  assert.equal(
    JSON.parse(await readFile(join(dir, "settings.json"), "utf8"))
      .recommendationQuotaThresholdPercent,
    12,
  );
  await Promise.all([request({ type: "boopAll" }), request({ type: "boopAll" })]);
  assert.equal(send.mock.calls.length, 1);
  assert.equal(send.mock.calls[0].arguments[1].model, undefined);
  assert.ok(
    (await request({ type: "state" })).activity.some((a) => a.message.includes("unavailable")),
  );
  await request({ type: "settings", patch: { providerModels: { claude: "haiku" } } });
  await request({ type: "boop", key, force: true });
  assert.equal(send.mock.calls[1].arguments[1].model, "haiku");
  const after = await request({ type: "switch", key });
  assert.ok(after.accounts[0].isActiveInOrca && after.accounts[0].isShared);
  assert.equal(
    JSON.parse(await readFile(join(dir, "state.json"), "utf8")).uiViewState.search,
    "alpha",
  );
  includeUnverifiedProbe = true;
  const failedProbe = await refresh();
  assert.ok(failedProbe.refreshError);
  assert.equal(
    failedProbe.accounts.find(({ provider }) => provider === "antigravity")?.weeklyRemainingPercent,
    80,
  );
});
test("disk lock recovers immediately after its owner exits and respects a live owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "boop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, "boop.lock");
  const deadPid = Number(
    execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }),
  );
  await writeFile(lock, JSON.stringify({ token: "orphan", pid: deadPid }));
  assert.equal(await withDiskLock(dir, async () => "recovered", { timeoutMs: 1000 }), "recovered");
  const live = JSON.stringify({ token: "live", pid: process.pid });
  await writeFile(lock, live);
  await assert.rejects(
    withDiskLock(dir, async () => assert.fail("Entered a live lock"), { timeoutMs: 5, pollMs: 1 }),
    /Timed out waiting for lock/,
  );
  assert.equal(await readFile(lock, "utf8"), live);
});

test("orphaned partial locks recover across processes only after the legacy publication grace period", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, "boop.lock");
  await writeFile(lock, "");
  await assert.rejects(
    withDiskLock(dir, async () => assert.fail("Reaped a fresh legacy lock"), {
      timeoutMs: 15,
      pollMs: 1,
    }),
    /Timed out waiting for lock/,
  );
  const old = new Date(Date.now() - 120_000);
  await utimes(lock, old, old);
  await withDiskLock(dir, async () => {
    assert.equal(JSON.parse(await readFile(lock, "utf8")).pid, process.pid);
  });
  await writeFile(lock, '{"token":');
  await utimes(lock, old, old);

  const module = join(dir, "state.mjs");
  await build({
    entryPoints: ["src/core/state.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: module,
  });
  const deadPid = Number(
    execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }),
  );
  const gate = join(dir, "boop.lock.d");
  await mkdir(gate);
  await writeFile(join(gate, `owner-${deadPid}-00000000-0000-4000-8000-000000000000`), "");
  const worker = join(dir, "worker.mjs");
  await writeFile(
    worker,
    `
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { readFile, unlink, writeFile } from "node:fs/promises";
    import { setTimeout } from "node:timers/promises";
    import { withDiskLock } from "./state.mjs";
    await writeFile("ready-" + process.argv[2], "");
    while (!existsSync("start")) await setTimeout(2);
    for (let attempt = 0; attempt < 4; attempt++) {
      await withDiskLock(process.cwd(), async () => {
        assert.equal(JSON.parse(await readFile("boop.lock", "utf8")).pid, process.pid);
        await writeFile("active", "", { flag: "wx" });
        await setTimeout(8);
        await unlink("active");
      }, { pollMs: 1 });
    }
  `,
  );
  const execute = promisify(execFile);
  const workers = Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      execute(process.execPath, [worker, String(index)], { cwd: dir, timeout: 10_000 }),
    ),
  );
  await Promise.race([
    workers,
    (async () => {
      const deadline = performance.now() + 8_000;
      while ((await readdir(dir)).filter((name) => name.startsWith("ready-")).length < 4) {
        assert.ok(performance.now() < deadline, "Workers did not reach the start barrier");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await writeFile(join(dir, "start"), "");
    })(),
  ]);
  await workers;
  await assert.rejects(readFile(lock), { code: "ENOENT" });
});

test("Windows lock cleanup retries sharing errors and reports persistent access denial", {
  skip: process.platform !== "win32",
  timeout: 5000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-lock-denied-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gate = join(dir, "boop.lock.d");
  const rmdir = fs.rmdir;
  const denied = Object.assign(new Error("fixture directory access denied"), { code: "EPERM" });
  let attempts = 0;
  let persistent = false;
  const remove = t.mock.method(fs, "rmdir", async (target: Parameters<typeof rmdir>[0]) => {
    if (target === gate && (++attempts === 1 || persistent)) throw denied;
    return rmdir(target);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await withDiskLock(dir, async () => "released"), "released");
    assert.equal(attempts, 2);
    await assert.rejects(readdir(gate), { code: "ENOENT" });

    await mkdir(gate);
    persistent = true;
    attempts = 0;
    await assert.rejects(
      withDiskLock(dir, async () => assert.fail("Entered an inaccessible lock")),
      denied,
    );
    assert.ok(attempts > 1);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
});

test("cron cadence persists all supported intervals across hours and resets after clock rollback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie-cadence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const minuteMs = 60_000;
  const start = Date.UTC(2026, 0, 1, 5, 59);
  for (let interval = 2; interval <= 60; interval++) {
    const stateDir = join(dir, String(interval));
    const tick = (minutes: number, jitter = 0) =>
      withDiskLock(stateDir, () =>
        claimCronPoll(stateDir, start + minutes * minuteMs + jitter, interval),
      );
    assert.equal(await tick(0, 3_000), true, `interval ${interval}`);
    assert.equal(await tick(interval - 1, 4_000), false, `interval ${interval}`);
    assert.equal(await tick(interval), true, `interval ${interval}`);
    assert.equal(await tick(interval), false, `interval ${interval}`);
    assert.equal(await tick(-1), true, `interval ${interval}`);
    assert.equal(await tick(interval - 2), false, `interval ${interval}`);
  }
});

test("scheduled CLI loads the registered state from another cwd and cron skips ahead of provider state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bloopie runner 水-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "custom state");
  await mkdir(stateDir);
  const config = join(dir, "schedule.json");
  const cli = join(dir, "cli.mjs");
  await build({
    entryPoints: ["src/cli-boop.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: cli,
  });
  const settings = JSON.stringify({ ...defaults, autoBoopEnabled: true, pollIntervalMinutes: 35 });
  await writeFile(join(stateDir, "settings.json"), settings);
  await writeFile(join(stateDir, "state.json"), "invalid JSON");
  await writeFile(join(stateDir, "cron-last-poll.json"), String(Math.floor(Date.now() / 60_000)));
  await writeFile(
    config,
    JSON.stringify({
      BLOOPIE_STATE_DIR: stateDir,
      ORCA_CLI_COMMAND: "",
      ORCA_USER_DATA_PATH: join(dir, "orca"),
      PATH: "",
    }),
  );
  const execute = promisify(execFile);
  const options = { cwd: dir, env: { ...process.env, BLOOPIE_STATE_DIR: join(dir, "wrong") } };
  const flags = [cli, `--schedule-config=${config}`];
  const skipped = await execute(process.execPath, [...flags, "--cron"], options);
  assert.equal(skipped.stdout, "");
  assert.equal(await readFile(join(stateDir, "settings.json"), "utf8"), settings);
  await assert.rejects(execute(process.execPath, flags, options), /cli-boop fatal.*JSON/);
  await assert.rejects(
    execute(process.execPath, [cli], {
      cwd: dir,
      env: { ...options.env, BLOOPIE_STATE_DIR: stateDir },
    }),
    /cli-boop fatal.*JSON/,
  );
});

test("worker and runner serialize disk writes and recover after a rejected operation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "boop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sequence: number[] = [];
  const serialize = createSerializer();
  await assert.rejects(
    serialize(async () => {
      throw Error("test");
    }),
  );
  await serialize(() =>
    Promise.all(
      [1, 2].map((n) =>
        withDiskLock(
          dir,
          async () => {
            sequence.push(n);
            await new Promise((r) => setTimeout(r, 10));
            sequence.push(n);
          },
          { pollMs: 1 },
        ),
      ),
    ),
  );
  assert.equal(sequence[0], sequence[1]);
  assert.equal(sequence[2], sequence[3]);
  let log: PanelState["activity"] = [];
  for (let n = 0; n < 21; n++) log = appendActivity(log, String(n), "info", n);
  assert.equal(log.length, 20);
  assert.equal(log[0].message, "1");
});

test("hero, status bar and automatic switch identify the same recommendation", () => {
  const accounts = [
    account({ accountId: "current", label: "Current", isActiveInOrca: true }),
    account({ accountId: "shared", label: "Harbor Unique", isShared: true }),
  ];
  const settings = { ...defaults, autoSwitchEnabled: true };
  const hero = explore(accounts, defaultView, settings, now).best;
  const decision = evaluateAutoSwitch({
    provider: "claude",
    accounts,
    settings,
    now,
    providerActive: false,
  });
  assert.equal(hero?.accountId, "shared");
  assert.equal(decision.to?.accountId, hero?.accountId);
  const status = formatStatusBar(accounts, settings, now);
  assert.equal(status.tooltip, "Recommended for claude: Harbor Unique");
  assert.equal(status.tone, "warning");
  const sticky = formatStatusBar([{ ...accounts[0], isShared: true }, accounts[1]], settings, now);
  assert.notEqual(sticky.tone, "warning");
});

test("auto-switch selection requests refresh for resets at or before now", () => {
  for (const reset of [at(-1), at(0)]) {
    const calls: string[][] = [];
    const selection = selectForAutoSwitch(
      [account({ accountId: "stale", fiveHourResetsAt: reset }), account({ accountId: "fresh" })],
      "claude",
      defaults,
      now,
      (keys) => calls.push(keys),
    );
    assert.equal(selection.best?.accountId, "fresh");
    assert.deepEqual(calls, [selection.staleKeys]);
    assert.ok(calls[0].length > 0);
  }
});
