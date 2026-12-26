import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { antigravity } from "../src/providers/antigravity";
import { claude } from "../src/providers/claude";
import { codex } from "../src/providers/codex";
import {
  fetchOrcaAccountList,
  invalidateAccountListCache,
  withTempCwd,
} from "../src/providers/orca-accounts";

test("provider fetches share the supplied list and skip model CLI calls for supplied models", async (t) => {
  await withTempCwd(async (directory) => {
    const stateDir = path.join(directory, "state");
    const env = {
      ORCA_CLI_COMMAND: process.execPath,
      BLOOPIE_STATE_DIR: stateDir,
      ORCA_USER_DATA_PATH: directory,
    };
    const previous = Object.entries(env).map(([key, value]) => {
      const old = process.env[key];
      process.env[key] = value;
      return [key, old] as const;
    });
    const adapters = [antigravity, claude, codex];
    const providers = Object.fromEntries(
      adapters.map(({ id }) => [
        id,
        { accounts: [{ id: "fixture" }, { id: "../invalid" }], activeAccountId: "fixture" },
      ]),
    );
    const list = {
      ...providers,
      rateLimits: {
        codex: {
          updatedAt: Date.now(),
          weekly: { usedPercent: 20 },
          usageMetadata: { readingAccount: { accountId: "fixture" } },
        },
      },
    };
    const calls: string[][] = [];
    const mock = t.mock.method(
      childProcess,
      "execFile",
      (
        _command: string,
        args: string[],
        _options: unknown,
        callback: (error: null, stdout: string, stderr: string) => void,
      ) => {
        calls.push(args);
        const result = args[0] === "account" ? list : { models: [{ id: "fixture-model" }] };
        queueMicrotask(() => callback(null, JSON.stringify({ ok: true, result }), ""));
        return {};
      },
    );
    syncBuiltinESMExports();
    invalidateAccountListCache();
    try {
      const accountList = fetchOrcaAccountList({ forceRefresh: true, independent: true });
      await accountList;
      invalidateAccountListCache();
      const readings = Promise.resolve(null);
      const snapshots = await Promise.all(
        adapters.map((adapter, index) =>
          adapter.fetchAccounts({
            accountList,
            availableModels: index === 0 ? [] : ["supplied-model"],
            persistQuota: false,
            readings,
          }),
        ),
      );

      assert.deepEqual(calls, [["account", "list", "--json"]]);
      for (const [index, accounts] of snapshots.entries()) {
        assert.equal(accounts.length, 1);
        assert.equal(accounts[0].accountId, "fixture");
        assert.equal(accounts[0].isActiveInOrca, true);
        assert.deepEqual(accounts[0].availableModels, index === 0 ? [] : ["supplied-model"]);
      }
      await assert.rejects(readdir(stateDir), { code: "ENOENT" });

      await assert.rejects(
        codex.fetchAccounts({
          accountList: Promise.resolve({ data: null, error: "fixture list unavailable" }),
          availableModels: [],
          persistQuota: false,
          readings,
        }),
        /fixture list unavailable/,
      );
      assert.equal(calls.length, 1);

      const [fallback] = await codex.fetchAccounts({ persistQuota: false, readings });
      assert.deepEqual(fallback.availableModels, ["fixture-model"]);
      assert.equal(calls.filter(([group]) => group === "account").length, 2);
      assert.equal(calls.filter(([group]) => group === "agent").length, 1);
    } finally {
      invalidateAccountListCache();
      mock.mock.restore();
      syncBuiltinESMExports();
      for (const [key, old] of previous) {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      }
    }
  });
});
