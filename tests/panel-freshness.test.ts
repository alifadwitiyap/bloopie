import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  mergePanelState,
  newestReading,
  readCachedPanel,
  shouldRefreshForStale,
} from "../src/panel/app";
import { resolveWeeklyDisplay } from "../src/panel/components/AccountRow";
import { defaultView, type PanelState } from "../src/shared/protocol";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

const previous: PanelState = {
  accounts: [account()],
  activity: [],
  models: { claude: ["fixture-model"] },
  osScheduled: false,
  settings: defaults,
  uiViewState: { ...defaultView, providers: ["claude"] },
};

test("hydrates a valid cached panel and tolerates denied or malformed storage", () => {
  const raw = JSON.stringify({
    version: 1,
    savedAt: now,
    accounts: previous.accounts,
    models: previous.models,
    uiViewState: previous.uiViewState,
  });
  assert.deepEqual(readCachedPanel(() => raw, now)?.accounts, previous.accounts);
  assert.deepEqual(readCachedPanel(() => raw, now)?.uiViewState, previous.uiViewState);
  assert.equal(
    readCachedPanel(() => raw, now + 25 * 60 * 60_000),
    null,
  );
  assert.equal(
    readCachedPanel(() => "{bad json", now),
    null,
  );
  assert.equal(
    readCachedPanel(() => {
      throw new Error("Storage denied");
    }, now),
    null,
  );
});

test("authoritative empty startup purges cached cards while failed or pending empties retain them", () => {
  const empty = { ...previous, accounts: [], models: {}, uiViewState: defaultView };
  assert.deepEqual(mergePanelState(previous, empty, true).accounts, []);
  assert.deepEqual(
    mergePanelState(previous, { ...empty, refreshError: "Failed" }, true).accounts,
    previous.accounts,
  );
  assert.deepEqual(
    mergePanelState(previous, { ...empty, refreshing: true }).models,
    previous.models,
  );
  assert.deepEqual(
    mergePanelState(previous, { ...empty, accountLoadError: "Failed" }).accounts,
    previous.accounts,
  );
  assert.deepEqual(mergePanelState(previous, empty).accounts, []);
});

test("quota age uses reading timestamps instead of list assembly times", () => {
  const oldReading = account({ fetchedAt: at(0), weeklyReadAt: at(-12) });
  const noSource = account({ fetchedAt: at(0), weeklyReadAt: undefined });
  assert.equal(newestReading([oldReading, noSource]), Date.parse(at(-12)));
  assert.equal(newestReading([noSource]), 0);
});

test("failed readings preserve numbers and reset times as same-account history", () => {
  const failed = account({
    readError: "Failed",
    fetchedAt: at(5),
    fiveHourRemainingPercent: null,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
  });
  const merged = mergePanelState(previous, {
    ...previous,
    accounts: [failed, { ...failed, provider: "codex" }, { ...failed, accountId: "b" }],
  }).accounts;
  assert.equal(merged[0].readError, "Failed");
  assert.deepEqual(merged[0].lastKnownQuota?.fiveHour, {
    remainingPercent: 50,
    resetsAt: at(120),
    updatedAt: new Date(0).toISOString(),
  });
  assert.equal(merged[0].lastKnownQuota?.weekly?.resetsAt, at(3000));
  assert.equal(newestReading([merged[0]]), 0);
  assert.equal(merged[1].lastKnownQuota, undefined);
  assert.equal(merged[2].lastKnownQuota, undefined);
});

test("an older response preserves newer readings while applying current account metadata", () => {
  const merged = mergePanelState(previous, {
    ...previous,
    accounts: [account({ fetchedAt: at(-1), label: "Renamed", fiveHourRemainingPercent: 20 })],
  }).accounts[0];
  assert.equal(merged.label, "Renamed");
  assert.equal(merged.fiveHourRemainingPercent, 50);
  assert.equal(merged.fetchedAt, at(0));
});

test("a failed update cannot replace newer displayed values with older history", () => {
  const observed = {
    ...previous,
    accounts: [
      account({
        lastKnownQuota: { fiveHour: { remainingPercent: 50, updatedAt: at(0), resetsAt: at(120) } },
      }),
    ],
  };
  const failed = account({
    readError: "Failed",
    fetchedAt: at(5),
    lastKnownQuota: {
      fiveHour: { remainingPercent: 30, updatedAt: at(-5), resetsAt: at(120) },
      weekly: { remainingPercent: 70, updatedAt: at(1), resetsAt: at(3000) },
    },
  });
  const [merged] = mergePanelState(observed, { ...previous, accounts: [failed] }).accounts;
  assert.equal(merged.lastKnownQuota?.fiveHour?.remainingPercent, 50);
  assert.equal(merged.lastKnownQuota?.weekly?.remainingPercent, 70);
});

test("failed weekly readings keep last-known percentages with only verified reset information", () => {
  const history = { remainingPercent: 62, updatedAt: at(-20) };
  const failed = account({
    readError: "Failed",
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: { weekly: history },
  });
  const withoutReset = resolveWeeklyDisplay(failed, now, false);
  assert.equal(withoutReset.kind, "history");
  assert.equal(withoutReset.percent, "62%");
  assert.equal(withoutReset.resetsAt, null);
  assert.equal(withoutReset.countdown, "--");

  const withKnownReset = {
    ...failed,
    lastKnownQuota: { weekly: { ...history, resetsAt: at(1) } },
  };
  const beforeReset = resolveWeeklyDisplay(withKnownReset, now, false);
  assert.equal(beforeReset.kind, "history");
  assert.equal(beforeReset.percent, "62%");
  assert.equal(beforeReset.countdown, "1m");

  const expired = resolveWeeklyDisplay(withKnownReset, now + 60_000, false);
  assert.equal(expired.kind, "awaiting");
  assert.equal(expired.lastPercent, "62%");
  assert.equal(expired.pastResetAt, at(1));
});

test("passive refresh uses the newest reading and refreshes at the two-minute boundary", () => {
  const old = account({ fetchedAt: at(-10) });
  assert.equal(shouldRefreshForStale([old, account({ fetchedAt: at(-1) })], now), false);
  assert.equal(shouldRefreshForStale([old, account({ fetchedAt: at(-2) })], now), true);
  assert.equal(
    shouldRefreshForStale([old, account({ fetchedAt: at(0), readError: "Failed" })], now),
    true,
  );
});
