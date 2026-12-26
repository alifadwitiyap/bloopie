import { strict as assert } from "node:assert";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadPanelCache, MODEL_CATALOG_TTL_MS, savePanelCache } from "../src/core/panel-cache";
import {
  type Account,
  createPanelSnapshot,
  defaultView,
  type PanelState,
  parsePanelSnapshot,
} from "../src/shared/protocol";
import { defaults } from "../src/shared/settings";

const now = Date.UTC(2026, 0, 1);
const day = 24 * 60 * 60 * 1000;
const fetchedAt = new Date(now).toISOString();
const quota = {
  fiveHourRemainingPercent: 80,
  fiveHourResetsAt: null,
  weeklyRemainingPercent: 70,
  weeklyResetsAt: null,
};
const account: Account = {
  ...quota,
  provider: "codex",
  accountId: "test-account",
  label: "Test account",
  isActiveInOrca: true,
  isShared: false,
  excludedFromAutoBoop: false,
  fiveHourUsedPercent: 20,
  weeklyUsedPercent: 30,
  effectiveRemainingPercent: 70,
  availableModels: ["sample"],
  fetchedAt,
  modelPools: [{ ...quota, poolId: "sample", label: "Sample", models: ["sample"] }],
  lastKnownQuota: { weekly: { remainingPercent: 70, updatedAt: fetchedAt } },
  quotaEstimate: { fiveHour: { remainingPercent: 80, updatedAt: fetchedAt } },
};
const state: PanelState = {
  accounts: [account],
  models: { codex: ["sample"], claude: ["another"] },
  uiViewState: { ...defaultView, statuses: ["active"], providers: ["codex"] },
  settings: defaults,
  activity: [],
  osScheduled: false,
  refreshing: true,
  refreshError: "transient issue",
};

test("panel snapshot copies only public fields, including inside quota objects", () => {
  const privateFields = { profileDir: "private-path", workspaceAccountId: "private-id" };
  const extended = {
    ...account,
    ...privateFields,
    readError: undefined,
    modelPools: account.modelPools?.map((pool) => ({ ...pool, ...privateFields })),
    lastKnownQuota: {
      ...privateFields,
      weekly: {
        ...account.lastKnownQuota?.weekly,
        remainingPercent: 70,
        updatedAt: fetchedAt,
        ...privateFields,
      },
    },
    quotaEstimate: {
      ...privateFields,
      fiveHour: { remainingPercent: 80, updatedAt: fetchedAt, ...privateFields },
    },
  };
  const dirty = {
    ...state,
    ...privateFields,
    accounts: [extended],
    models: { ...state.models, profileDir: ["private-path"], workspaceAccountId: ["private-id"] },
    uiViewState: { ...state.uiViewState, ...privateFields },
  };
  const expected = {
    version: 1,
    savedAt: now,
    accounts: state.accounts,
    models: state.models,
    uiViewState: state.uiViewState,
  };
  assert.deepEqual(createPanelSnapshot(dirty, now), expected);
  assert.deepEqual(parsePanelSnapshot({ ...dirty, version: 1, savedAt: now }, now), expected);
  const clean = createPanelSnapshot(state, now);
  clean.accounts[0].modelPools?.[0].models.push("new");
  assert.deepEqual(account.modelPools?.[0].models, ["sample"]);
});

test("panel snapshot rejects invalid data, unsupported versions and invalid ages", () => {
  const snapshot = createPanelSnapshot(state, now);
  assert.deepEqual(parsePanelSnapshot(snapshot, now + day - 1), snapshot);
  assert.equal(parsePanelSnapshot(snapshot, now + day), null);
  assert.equal(parsePanelSnapshot(snapshot, now - 1), null);
  for (const invalid of [
    null,
    { ...snapshot, version: 2 },
    { ...snapshot, savedAt: Infinity },
    { ...snapshot, models: { codex: [42] } },
    { ...snapshot, uiViewState: { ...defaultView, statuses: ["missing-status"] } },
    { ...snapshot, accounts: [{ ...account, fetchedAt: "bad-date" }] },
    { ...snapshot, accounts: [{ ...account, fetchedAt: "January 1, 2026" }] },
    { ...snapshot, accounts: [{ ...account, availableModels: [undefined] }] },
    {
      ...snapshot,
      accounts: [
        { ...account, modelPools: [{ ...account.modelPools?.[0], weeklyRemainingPercent: 101 }] },
      ],
    },
    {
      ...snapshot,
      accounts: [{ ...account, lastKnownQuota: { weekly: { remainingPercent: 40 } } }],
    },
  ]) {
    assert.equal(parsePanelSnapshot(invalid, now), null);
  }
});

test("disk cache round trips atomically and preserves independent catalog ages", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "bloopie-panel-cache-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const stateFile = path.join(stateDir, "state.json");
  const cacheFile = path.join(stateDir, "panel-cache.json");
  await writeFile(stateFile, "unrelated state");
  assert.equal(await loadPanelCache(stateDir, now), null);
  const snapshot = createPanelSnapshot(state, now);
  const modelFetchedAt = {
    codex: now - MODEL_CATALOG_TTL_MS,
    claude: now - MODEL_CATALOG_TTL_MS + 1,
    orphan: now,
    profileDir: now,
  };
  const dirty = {
    ...snapshot,
    accounts: snapshot.accounts.map((a) => ({ ...a, profileDir: "private-path" })),
  };
  await Promise.all([
    savePanelCache(stateDir, snapshot, modelFetchedAt),
    savePanelCache(stateDir, dirty, modelFetchedAt),
  ]);
  const raw = await readFile(cacheFile, "utf8");
  assert.doesNotMatch(raw, /profileDir|workspaceAccountId|private-path/);
  assert.deepEqual(await loadPanelCache(stateDir, now), {
    ...snapshot,
    modelFetchedAt: { claude: modelFetchedAt.claude },
  });
  assert.deepEqual((await loadPanelCache(stateDir, now + 1))?.modelFetchedAt, {});
  assert.equal(await loadPanelCache(stateDir, now + day), null);
  await assert.rejects(
    savePanelCache(stateDir, { ...snapshot, accounts: [{ ...account, fetchedAt: "" }] }),
    { message: "Invalid panel snapshot" },
  );
  assert.equal(await readFile(cacheFile, "utf8"), raw);
  assert.equal(await readFile(stateFile, "utf8"), "unrelated state");
  assert.deepEqual((await readdir(stateDir)).sort(), ["panel-cache.json", "state.json"]);
  await writeFile(
    cacheFile,
    JSON.stringify({ ...snapshot, modelFetchedAt: { codex: now + 1, claude: "invalid" } }),
  );
  assert.deepEqual((await loadPanelCache(stateDir, now + 2))?.modelFetchedAt, {});
  await writeFile(cacheFile, "{corrupt");
  assert.equal(await loadPanelCache(stateDir, now), null);
});

test("overlapping saves leave the last queued snapshot on disk", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "bloopie-panel-cache-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const snapshots = Array.from({ length: 8 }, (_, i) =>
    createPanelSnapshot({ ...state, uiViewState: { ...defaultView, search: String(i) } }, now),
  );
  const writes = snapshots.map((snapshot) => savePanelCache(stateDir, snapshot));
  assert.deepEqual(
    (await Promise.allSettled(writes)).map((result) => result.status),
    snapshots.map(() => "fulfilled"),
  );
  assert.deepEqual(await loadPanelCache(stateDir, now), {
    ...snapshots[7],
    modelFetchedAt: {},
  });
});
