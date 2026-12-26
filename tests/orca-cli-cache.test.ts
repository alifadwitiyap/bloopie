import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import * as cli from "../src/providers/orca-cli";

function setEnv(t: TestContext, name: string, value: string) {
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

async function tempDir(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "bloopie-cli-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function mockExec(t: TestContext) {
  type Callback = (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void;
  const spawned = new EventEmitter();
  const calls: Array<{ executable: string; callback: Callback }> = [];
  const mock = t.mock.method(
    childProcess,
    "execFile",
    (executable: string, _args: string[], _options: unknown, callback: Callback) => {
      calls.push({ executable, callback });
      spawned.emit("call");
      return {};
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    calls,
    async call(number: number) {
      while (calls.length < number) await once(spawned, "call");
      return calls[number - 1];
    },
    async respond(number: number, account: string) {
      const { callback } = await this.call(number);
      callback(
        null,
        JSON.stringify({
          ok: true,
          result: { codex: { accounts: [{ id: account }], activeAccountId: account } },
        }),
        "",
      );
    },
  };
}

async function activeAccount(request: ReturnType<typeof cli.fetchOrcaAccountList>) {
  return (await request).data?.providers.codex.activeAccountId;
}

test("successful PATH resolutions are memoized per environment and misses are retried", async (t) => {
  const first = await tempDir(t);
  const second = await tempDir(t);
  const name = process.platform === "win32" ? "cache-fixture.exe" : "cache-fixture";
  const firstBin = join(first, name);
  const secondBin = join(second, name);
  setEnv(t, "PATH", `${first}${delimiter}${second}`);
  assert.equal(await cli.resolveExecutable("cache-fixture"), null);
  await writeFile(firstBin, "", { mode: 0o755 });
  await writeFile(secondBin, "", { mode: 0o755 });
  assert.equal(await cli.resolveExecutable("cache-fixture"), firstBin);
  assert.equal((await cli.resolveCliInvocation("cache-fixture"))?.executable, firstBin);
  await rename(firstBin, join(first, "moved"));
  assert.equal(await cli.resolveExecutable("cache-fixture"), firstBin);
  process.env.PATH = `${second}${delimiter}${first}`;
  assert.equal((await cli.resolveCliInvocation("cache-fixture"))?.executable, secondBin);
});

test("ENOENT and external invalidation refresh executable aliases and invocation results", async (t) => {
  const directory = await tempDir(t);
  const first = join(directory, "first");
  const second = join(directory, "second");
  await writeFile(first, "", { mode: 0o755 });
  await writeFile(second, "", { mode: 0o755 });
  setEnv(t, "ORCA_CLI_COMMAND", first);
  assert.equal((await cli.resolveCliInvocation("orca"))?.executable, first);
  process.env.ORCA_CLI_COMMAND = second;
  assert.equal((await cli.resolveCliInvocation("orca"))?.executable, second);

  const exec = mockExec(t);
  await rename(second, join(directory, "moved"));
  const failed = cli.runCli("orca", []);
  const { executable, callback } = await exec.call(1);
  assert.equal(executable, second);
  callback(Object.assign(new Error("spawn failed"), { code: "ENOENT" }), "", "");
  assert.equal((await failed).ok, false);
  assert.equal(await cli.resolveExecutable(second), null);

  await writeFile(second, "", { mode: 0o755 });
  assert.equal((await cli.resolveCliInvocation("orca"))?.executable, second);
  await rename(second, join(directory, "moved-again"));
  cli.invalidateCliInvocation("orca");
  assert.equal(await cli.resolveExecutable(second), null);
});

test("passive lists deduplicate and expire at 5000 ms from request start", async (t) => {
  assert.equal(cli.DEFAULT_LIST_CACHE_TTL_MS, 5000);
  setEnv(t, "ORCA_CLI_COMMAND", process.execPath);
  const exec = mockExec(t);
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const first = cli.fetchOrcaAccountList();
  const joined = cli.fetchOrcaAccountList();
  await exec.call(1);
  now += 3500;
  await exec.respond(1, "first");
  assert.equal(await activeAccount(first), "first");
  assert.equal(await activeAccount(joined), "first");
  now = 5999;
  assert.equal(await activeAccount(cli.fetchOrcaAccountList()), "first");
  assert.equal(exec.calls.length, 1);
  now = 6000;
  const expired = cli.fetchOrcaAccountList();
  await exec.respond(2, "second");
  assert.equal(await activeAccount(expired), "second");
});

test("forced and independent lists skip the cached result and older responses cannot replace them", async (t) => {
  cli.invalidateAccountList();
  setEnv(t, "ORCA_CLI_COMMAND", process.execPath);
  const exec = mockExec(t);
  const initial = cli.fetchOrcaAccountList();
  await exec.respond(1, "initial");
  await initial;
  const forced = cli.fetchOrcaAccountList({ forceRefresh: true });
  await exec.call(2);
  const independent = cli.fetchOrcaAccountList({ independent: true });
  await exec.respond(3, "new");
  assert.equal(await activeAccount(independent), "new");
  await exec.respond(2, "old");
  assert.equal(await activeAccount(forced), "old");
  assert.equal(await activeAccount(cli.fetchOrcaAccountList()), "new");
  assert.equal(exec.calls.length, 3);
});

test("passive lists start a new request once an in-flight list reaches 5000 ms", async (t) => {
  cli.invalidateAccountList();
  setEnv(t, "ORCA_CLI_COMMAND", process.execPath);
  const exec = mockExec(t);
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const old = cli.fetchOrcaAccountList();
  await exec.call(1);

  now = 5999;
  const joined = cli.fetchOrcaAccountList();
  now = 6000;
  const newer = cli.fetchOrcaAccountList();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(exec.calls.length, 2);

  await exec.respond(2, "new");
  assert.equal(await activeAccount(newer), "new");
  await exec.respond(1, "old");
  assert.equal(await activeAccount(old), "old");
  assert.equal(await activeAccount(joined), "old");
  assert.equal(await activeAccount(cli.fetchOrcaAccountList()), "new");
  assert.equal(exec.calls.length, 2);
});

test("mutation invalidation detaches in-flight lists and prevents them from repopulating the cache", async (t) => {
  cli.invalidateAccountList();
  setEnv(t, "ORCA_CLI_COMMAND", process.execPath);
  const exec = mockExec(t);
  const beforeMutation = cli.fetchOrcaAccountList();
  await exec.call(1);
  cli.invalidateAccountList();
  await exec.respond(1, "before");
  assert.equal(await activeAccount(beforeMutation), "before");
  const afterMutation = cli.fetchOrcaAccountList();
  await exec.respond(2, "after");
  assert.equal(await activeAccount(afterMutation), "after");
});

test("list results expose exact validated stdout and never cache invalid responses", async (t) => {
  cli.invalidateAccountList();
  setEnv(t, "ORCA_CLI_COMMAND", process.execPath);
  const exec = mockExec(t);
  const malformed = cli.fetchOrcaAccountList();
  (await exec.call(1)).callback(null, "{", "");
  assert.equal((await malformed).rawJson, undefined);

  const valid = cli.fetchOrcaAccountList();
  const stdout = ' { "ok": true, "result": {} }\r\n';
  (await exec.call(2)).callback(null, stdout, "");
  assert.equal((await valid).rawJson, stdout);
  assert.equal((await cli.fetchOrcaAccountList()).rawJson, stdout);
});
