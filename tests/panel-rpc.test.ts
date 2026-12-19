import { strict as assert } from "node:assert";
import { test } from "node:test";
import { requestPanelAction } from "../src/panel/app";
import { defaultView, type PanelState } from "../src/shared/protocol";
import { defaults } from "../src/shared/settings";

const disconnected = new Error("[plugin:local.orca-boop] worker disconnected before responding");
const state: PanelState = {
  accounts: [],
  settings: defaults,
  uiViewState: defaultView,
  activity: [],
  models: {},
  osScheduled: false,
};

test("panel reads recover across a worker replacement", async () => {
  const wait = test.mock.fn(async (_ms: number) => {});
  const errors = [disconnected, new Error("[plugin:local.orca-boop] worker is not running")];
  const request = test.mock.fn(async () => {
    const error = errors.shift();
    if (error) throw error;
    return state;
  });

  assert.equal(await requestPanelAction("refresh", request, wait), state);
  assert.equal(request.mock.callCount(), 3);
  assert.deepEqual(
    wait.mock.calls.map(({ arguments: args }) => args[0]),
    [250, 1000],
  );
});

test("panel worker retries are bounded and never replay actions that change state", async () => {
  for (const [type, error, attempts] of [
    ["state", disconnected, 3],
    ["state", new Error("Account not found"), 1],
    ["boopAll", disconnected, 1],
    ["switch", disconnected, 1],
  ] as const) {
    const request = test.mock.fn(async () => {
      throw error;
    });
    await assert.rejects(
      requestPanelAction(type, request, async () => {}),
      error,
    );
    assert.equal(request.mock.callCount(), attempts);
  }
});
