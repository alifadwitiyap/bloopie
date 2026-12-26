import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { readAntigravityQuota } from "../src/providers/antigravity";
import { readCodexQuota } from "../src/providers/codex-quota";
import {
  type fetchOrcaAccountList,
  parseAccountListJson,
  resolveCliInvocation,
  withTempCwd,
} from "../src/providers/orca-cli";

const account = { accountId: "fixture", email: "fixture@example.test", isActiveInOrca: true };
const rawJson = JSON.stringify({
  ok: true,
  result: {
    antigravity: {
      activeAccountId: account.accountId,
      currentAccount: { identityKnown: true, email: account.email },
      accounts: [{ id: account.accountId, email: account.email }],
    },
  },
});

const afterOptions = { forceRefresh: true, independent: true };
const completeUsage = usage("gemini-5h", "gemini-weekly");
const unavailable = { ok: false, stdout: "" };

function usage(...keys: string[]) {
  return {
    ok: true,
    stdout: JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: { groups: [{ buckets: keys.map((id) => ({ id, remaining_fraction: 0.5 })) }] },
      },
    }),
  };
}

function probe(
  replies: ReturnType<typeof usage>[],
  lists: (string | undefined)[] = [rawJson, rawJson, rawJson],
) {
  const calls: (Parameters<typeof fetchOrcaAccountList>[0] | "usage")[] = [];
  const result = readAntigravityQuota(account, {
    fetchAccountList: async (options) => {
      calls.push(options);
      assert.notEqual(lists.length, 0);
      const identityJson = lists.shift();
      return { data: parseAccountListJson(identityJson ?? rawJson), rawJson: identityJson };
    },
    readUsage: async () => {
      calls.push("usage");
      const next = replies.shift();
      assert.ok(next);
      return next;
    },
  });
  return { calls, result };
}

test("Antigravity uses a passive pre-check and an independent post-check for complete quota", async () => {
  const { calls, result } = probe([completeUsage]);
  assert.deepEqual(Object.keys((await result) ?? {}), ["gemini-5h", "gemini-weekly"]);
  assert.deepEqual(calls, [undefined, "usage", afterOptions]);
});

test("Antigravity verifies each attempt and retries a partial response only once", async () => {
  const { calls, result } = probe([usage("gemini-5h"), usage("gemini-weekly")]);
  assert.deepEqual(Object.keys((await result) ?? {}), ["gemini-5h", "gemini-weekly"]);
  assert.deepEqual(calls, [undefined, "usage", afterOptions, "usage", afterOptions]);

  const partial = probe([usage("gemini-5h"), usage("gemini-5h")]);
  assert.deepEqual(Object.keys((await partial.result) ?? {}), ["gemini-5h"]);
  assert.deepEqual(partial.calls, calls);
});

test("Antigravity checks identity but does not retry failed, malformed or empty usage", async () => {
  for (const response of [unavailable, { ok: true, stdout: "invalid" }, usage()]) {
    const { calls, result } = probe([response]);
    assert.equal(await result, null);
    assert.deepEqual(calls, [undefined, "usage", afterOptions]);
  }
});

test("Antigravity rejects missing or mismatched identity before publishing quota", async () => {
  const mismatch = rawJson.replace('"activeAccountId":"fixture"', '"activeAccountId":"other"');
  const missing = '{"ok":true,"result":{}}';
  for (const list of [undefined, missing, mismatch]) {
    const initial = probe([], [list]);
    assert.equal(await initial.result, null);
    assert.deepEqual(initial.calls, [undefined]);

    const full = probe([completeUsage], [rawJson, list]);
    assert.equal(await full.result, null);
    assert.deepEqual(full.calls, [undefined, "usage", afterOptions]);

    const partial = probe([usage("gemini-5h")], [rawJson, list]);
    assert.equal(await partial.result, null);
    assert.deepEqual(partial.calls, [undefined, "usage", afterOptions]);

    const retry = probe([usage("gemini-5h"), usage("gemini-weekly")], [rawJson, rawJson, list]);
    assert.equal(await retry.result, null);
    assert.deepEqual(retry.calls, [undefined, "usage", afterOptions, "usage", afterOptions]);
  }
});

test("Codex drops a cached CLI invocation when the resolved executable disappears", async () => {
  await withTempCwd(async (profileDir) => {
    const command = path.join(profileDir, "fixture-codex.exe");
    await writeFile(command, "", { mode: 0o700 });
    assert.ok(await resolveCliInvocation(command));
    await unlink(command);
    assert.ok(await resolveCliInvocation(command), "invocation must still be cached before spawn");

    assert.equal(await readCodexQuota({ ...account, profileDir }, { command }), null);
    assert.equal(await resolveCliInvocation(command), null);
  });
});
