import { execFile } from "node:child_process";
import { constants, realpathSync, statSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  getOrcaDataRoot,
  isRecord,
  isSafeAccountId,
  mergeQuotaReadings,
  type RawAccountEntry,
  type RawAccountListResult,
  type RawProviderAccounts,
  type RawProviderRateLimit,
  type RawRateBucket,
  type RawRateWindow,
  readProviderSnapshots,
  readUsageReadings,
  storedQuotaReadings,
} from "./quota-store";
import { type BuildSnapshotsOptions, buildProviderSnapshots } from "./snapshot-builder";
import type { ProviderAdapter } from "./types";

export const DEFAULT_CLI_TIMEOUT_MS = 20_000;
export const DEFAULT_LIST_CACHE_TTL_MS = 5_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface CatalogModel {
  id: string;
  label?: string;
  efforts?: Array<{ value: string }>;
}

export interface RunCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function isVaultPath(targetPath: string): boolean {
  const segments = path.normalize(targetPath).split(/[\\/]+/);
  return segments.some((segment) => segment.toLowerCase() === "vault");
}

export function resolvePathInside(baseDir: string, ...segments: string[]): string | null {
  if (!baseDir || segments.some((s) => !s || s.includes("\0"))) return null;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return resolvedTarget;
}

export function verifyProfileDir(dir: string | undefined, allowedBaseDir?: string): string | null {
  if (!dir || typeof dir !== "string" || dir.includes("\0")) return null;
  if (!path.isAbsolute(dir)) return null;
  if (isVaultPath(dir)) return null;
  const resolved = path.resolve(dir);
  try {
    const real = realpathSync(resolved);
    if (isVaultPath(real) || !statSync(real).isDirectory()) return null;
    if (allowedBaseDir) {
      const relative = path.relative(realpathSync(allowedBaseDir), real);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    }
    return real;
  } catch {
    return null;
  }
}

export function resolveAccountProfileDir(
  provider: string,
  accountId: string,
  explicitProfileDir?: string,
  dataRoot: string = getOrcaDataRoot(),
): string | null {
  if (explicitProfileDir) {
    const verifiedExplicit = verifyProfileDir(explicitProfileDir);
    if (verifiedExplicit) return verifiedExplicit;
  }
  if (!isSafeAccountId(accountId)) return null;

  if (provider === "codex") {
    const base = path.join(dataRoot, "codex-accounts");
    const candidate = resolvePathInside(base, accountId, "home");
    return candidate ? verifyProfileDir(candidate, base) : null;
  }

  if (provider === "claude") {
    const base = path.join(dataRoot, "claude-accounts");
    const homeCandidate = resolvePathInside(base, accountId, "home");
    if (homeCandidate) {
      const verifiedHome = verifyProfileDir(homeCandidate, base);
      if (verifiedHome) return verifiedHome;
    }
    const directCandidate = resolvePathInside(base, accountId);
    return directCandidate ? verifyProfileDir(directCandidate, base) : null;
  }

  // Antigravity uses a vault directory by default; never read or expose vault paths.
  return null;
}

function parseRateLimit(limitValue: Record<string, unknown>): RawProviderRateLimit {
  const buckets: RawRateBucket[] = [];
  if (Array.isArray(limitValue.buckets)) {
    for (const item of limitValue.buckets) {
      if (!isRecord(item) || typeof item.id !== "string") continue;
      buckets.push({
        id: item.id,
        group: typeof item.group === "string" ? item.group : undefined,
        usedPercent: typeof item.usedPercent === "number" ? item.usedPercent : null,
        resetsAt: typeof item.resetsAt === "number" ? item.resetsAt : null,
        windowMinutes: typeof item.windowMinutes === "number" ? item.windowMinutes : null,
      });
    }
  }
  const usageMeta = isRecord(limitValue.usageMetadata) ? limitValue.usageMetadata : null;
  const readingAcc =
    usageMeta && isRecord(usageMeta.readingAccount) ? usageMeta.readingAccount : null;
  const activeIdentity = usageMeta && isRecord(usageMeta.account) ? usageMeta.account : null;
  const accountId = readingAcc?.accountId ?? activeIdentity?.id;

  return {
    session: isRecord(limitValue.session) ? (limitValue.session as RawRateWindow) : null,
    weekly: isRecord(limitValue.weekly) ? (limitValue.weekly as RawRateWindow) : null,
    updatedAt:
      typeof limitValue.updatedAt === "number" || typeof limitValue.updatedAt === "string"
        ? limitValue.updatedAt
        : null,
    error: typeof limitValue.error === "string" ? limitValue.error : null,
    status: typeof limitValue.status === "string" ? limitValue.status : null,
    usageMetadata:
      typeof accountId === "string"
        ? {
            readingAccount: {
              accountId,
            },
          }
        : null,
    buckets: buckets.length > 0 ? buckets : null,
  };
}

export function parseAccountListJson(raw: string): RawAccountListResult | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return null;
    const result = parsed.result;
    const providers: Record<string, RawProviderAccounts> = {};
    const rateLimits: Record<string, RawProviderRateLimit> = {};

    const rawRateLimits = isRecord(result.rateLimits) ? result.rateLimits : {};
    for (const [provider, limitValue] of Object.entries(rawRateLimits)) {
      if (isRecord(limitValue)) rateLimits[provider] = parseRateLimit(limitValue);
    }
    const accountRateLimits: NonNullable<RawAccountListResult["accountRateLimits"]> = {};
    for (const [provider, field] of Object.entries({
      codex: "inactiveCodexAccounts",
      claude: "inactiveClaudeAccounts",
      antigravity: "antigravityAccounts",
    })) {
      const rows = rawRateLimits[field];
      if (!Array.isArray(rows)) continue;
      const byAccount: Record<string, RawProviderRateLimit> = Object.create(null);
      for (const row of rows) {
        if (
          !isRecord(row) ||
          typeof row.accountId !== "string" ||
          !isSafeAccountId(row.accountId) ||
          !isRecord(row.rateLimits)
        )
          continue;
        const reading = parseRateLimit(row.rateLimits);
        const identity = reading.usageMetadata?.readingAccount?.accountId;
        if (identity && identity !== row.accountId) continue;
        // Orca explicitly scopes these cached rows to a managed account. Never assign an explicitly mismatched identity.
        byAccount[row.accountId] = {
          ...reading,
          usageMetadata: { readingAccount: { accountId: row.accountId } },
        };
      }
      accountRateLimits[provider] = byAccount;
    }

    for (const [key, value] of Object.entries(result)) {
      if (key === "rateLimits" || !isRecord(value) || !Array.isArray(value.accounts)) continue;
      const accounts: RawAccountEntry[] = [];
      for (const item of value.accounts) {
        if (!isRecord(item) || typeof item.id !== "string" || !isSafeAccountId(item.id)) continue;
        accounts.push({
          id: item.id,
          email: typeof item.email === "string" ? item.email : undefined,
          managedHomeRuntime:
            typeof item.managedHomeRuntime === "string" ? item.managedHomeRuntime : undefined,
          workspaceLabel: typeof item.workspaceLabel === "string" ? item.workspaceLabel : undefined,
          workspaceAccountId:
            typeof item.workspaceAccountId === "string" ? item.workspaceAccountId : undefined,
          profileDir: typeof item.profileDir === "string" ? item.profileDir : undefined,
        });
      }
      providers[key] = {
        accounts,
        activeAccountId: typeof value.activeAccountId === "string" ? value.activeAccountId : null,
        selectedAccountId:
          typeof value.selectedAccountId === "string" ? value.selectedAccountId : null,
      };
    }

    return { providers, rateLimits, accountRateLimits };
  } catch {
    return null;
  }
}

export function parseModelsJson(raw: string): CatalogModel[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return [];
    const rawModels = parsed.result.models;
    if (!Array.isArray(rawModels)) return [];
    const models: CatalogModel[] = [];
    for (const item of rawModels) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
      const efforts: Array<{ value: string }> = [];
      if (Array.isArray(item.efforts)) {
        for (const effort of item.efforts) {
          if (isRecord(effort) && typeof effort.value === "string" && effort.value.trim()) {
            efforts.push({ value: effort.value });
          }
        }
      }
      models.push({
        id: item.id,
        label: typeof item.label === "string" ? item.label : undefined,
        efforts: efforts.length > 0 ? efforts : undefined,
      });
    }
    return models;
  } catch {
    return [];
  }
}

export function mapCatalogModelToCli(
  modelId: string,
  models: CatalogModel[],
  preferredEffort = "low",
): string {
  const match = models.find((model) => model.id === modelId);
  if (!match?.efforts || match.efforts.length === 0) return modelId;
  if (modelId.endsWith(`-${preferredEffort}`)) return modelId;
  const chosen =
    match.efforts.find((effort) => effort.value === preferredEffort) ?? match.efforts[0];
  return chosen ? `${modelId}-${chosen.value}` : modelId;
}

const LIGHT_MODEL_HINTS = [
  "flash-lite",
  "flash",
  "mini",
  "haiku",
  "helium",
  "nano",
  "lite",
  "small",
];

export function pickLightestModel(models: CatalogModel[], provider: string): string | undefined {
  if (models.length === 0) return undefined;
  const normalized = models.map((model) => ({
    id: model.id,
    lower: model.id.toLowerCase(),
  }));
  for (const hint of LIGHT_MODEL_HINTS) {
    const found = normalized.find((model) => model.lower.includes(hint));
    if (found) {
      return provider === "antigravity" ? mapCatalogModelToCli(found.id, models, "low") : found.id;
    }
  }
  const fallback = models[0].id;
  return provider === "antigravity" ? mapCatalogModelToCli(fallback, models, "low") : fallback;
}

export function sanitizeExtraArgs(extraArgs: string[] | undefined): string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  return extraArgs.filter((arg) => typeof arg === "string" && !arg.includes("\0"));
}

type CliInvocation = { executable: string; prefix: string[] };

function newResolutionCache(key: string) {
  return {
    key,
    revision: 0,
    executables: new Map<string, string>(),
    invocations: new Map<string, CliInvocation>(),
  };
}

let resolutionCache = newResolutionCache("");

function getResolutionCache() {
  const key = JSON.stringify([
    process.env.PATH,
    process.env.ORCA_CLI_COMMAND,
    process.cwd(),
    ...(process.platform === "linux" ? [os.homedir(), getOrcaDataRoot()] : []),
  ]);
  if (resolutionCache.key !== key) resolutionCache = newResolutionCache(key);
  return resolutionCache;
}

export function invalidateCliInvocation(command: string): void {
  const { executables, invocations } = getResolutionCache();
  const executable = invocations.get(command)?.executable ?? executables.get(command);
  resolutionCache.revision++;
  executables.delete(command);
  invocations.delete(command);
  if (!executable) return;
  for (const [alias, resolved] of executables) {
    if (resolved === executable) executables.delete(alias);
  }
  for (const [alias, invocation] of invocations) {
    if (invocation.executable === executable) invocations.delete(alias);
  }
}

export async function resolveExecutable(command: string): Promise<string | null> {
  const cache = getResolutionCache();
  const cached = cache.executables.get(command);
  if (cached) return cached;
  const revision = cache.revision;
  const executable = await findExecutable(command);
  if (executable && cache.revision === revision) cache.executables.set(command, executable);
  return executable;
}

async function findExecutable(command: string): Promise<string | null> {
  if (command.includes(path.sep) || command.includes("/")) {
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const extensions =
    process.platform === "win32" && !/\.(exe|com)$/i.test(command) ? [".exe", ".com"] : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

async function resolveOrcaExecutable(): Promise<string | null> {
  const configured = process.env.ORCA_CLI_COMMAND;
  if (configured) {
    const isLinuxShim =
      process.platform === "linux" &&
      path.basename(configured) === "orca" &&
      path.basename(path.dirname(configured)) === "linux-orca-cli-shim";
    if (!isLinuxShim) {
      const executable = await resolveExecutable(configured);
      if (executable) return executable;
    }
  }
  if (process.platform === "linux") {
    // The desktop worker does not inherit the terminal shim. /usr/bin/orca is GNOME's screen reader.
    for (const candidate of [
      path.join(os.homedir(), ".local", "bin", "orca-ide"),
      "orca-ide",
      path.join(getOrcaDataRoot(), "linux-orca-cli-shim", "orca"),
    ]) {
      const executable = await resolveExecutable(candidate);
      if (executable) return executable;
    }
    return null;
  }
  return (await resolveExecutable("orca-ide")) ?? (await resolveExecutable("orca"));
}

export async function resolveCliInvocation(command: string): Promise<CliInvocation | null> {
  const cache = getResolutionCache();
  const cached = cache.invocations.get(command);
  if (cached) return { executable: cached.executable, prefix: [...cached.prefix] };
  const revision = cache.revision;
  const invocation = await findCliInvocation(command);
  if (invocation && cache.revision === revision) {
    cache.invocations.set(command, {
      executable: invocation.executable,
      prefix: [...invocation.prefix],
    });
  }
  return invocation;
}

async function findCliInvocation(command: string): Promise<CliInvocation | null> {
  const executable =
    command === "orca" ? await resolveOrcaExecutable() : await resolveExecutable(command);
  if (executable) return { executable, prefix: [] };
  if (process.platform !== "win32") return null;
  // npm's Windows launchers are .cmd files. Execute the known JS entry point with Node,
  // preserving raw arguments and avoiding cmd.exe expansion of prompts or account paths.
  const packageEntry =
    command === "codex"
      ? ["@openai", "codex", "bin", "codex.js"]
      : command === "claude"
        ? ["@anthropic-ai", "claude-code", "cli.js"]
        : null;
  if (!packageEntry) return null;
  const node = await resolveExecutable("node");
  if (!node) return null;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const entry = path.join(directory, "node_modules", ...packageEntry);
    try {
      if (statSync(entry).isFile()) return { executable: node, prefix: [entry] };
    } catch {
      /* try the next npm bin directory */
    }
  }
  return null;
}

export async function isCommandInstalled(command: string): Promise<boolean> {
  return (await resolveCliInvocation(command)) !== null;
}

export async function runCli(command: string, args: string[], options: RunCliOptions = {}) {
  const invocation = await resolveCliInvocation(command);
  if (options.signal?.aborted) return { ok: false, stdout: "", error: "Cancelled" };
  if (!invocation) return { ok: false, stdout: "", error: `${command} CLI missing from PATH` };
  const { executable, prefix } = invocation;
  const childEnv =
    command === "orca"
      ? { ...process.env, ...options.env, ORCA_CLI_COMMAND: undefined, ORCA_CLI_HANDOFF: undefined }
      : options.env;
  return new Promise<{ ok: boolean; stdout: string; error?: string }>((resolve) => {
    const child = execFile(
      executable,
      [...prefix, ...args],
      {
        ...options,
        ...(childEnv ? { env: childEnv } : {}),
        timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") invalidateCliInvocation(command);
        resolve(
          error
            ? {
                ok: false,
                stdout: "",
                error: error.killed
                  ? `${command} timed out`
                  : `${command} failed (${error.code ?? "unknown"})${
                      stderr?.trim() ? `: ${stderr.trim().slice(0, 400)}` : ""
                    }`,
              }
            : { ok: true, stdout },
        );
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
  });
}

export async function withTempCwd<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bloopie-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type AccountListResponse = { data: RawAccountListResult | null; rawJson?: string; error?: string };

let cachedList: { at: number; result: AccountListResponse } | null = null;
let inFlightList: { at: number; request: Promise<AccountListResponse> } | null = null;

export function invalidateAccountList(): void {
  cachedList = null;
  inFlightList = null;
}

export { invalidateAccountList as invalidateAccountListCache };

export async function fetchOrcaAccountList(options?: {
  forceRefresh?: boolean;
  independent?: boolean;
  timeoutMs?: number;
}): Promise<AccountListResponse> {
  const now = Date.now();
  if (!options?.forceRefresh && !options?.independent) {
    if (cachedList && now - cachedList.at < DEFAULT_LIST_CACHE_TTL_MS) return cachedList.result;
    if (inFlightList && now - inFlightList.at < DEFAULT_LIST_CACHE_TTL_MS) {
      return inFlightList.request;
    }
  }

  const request = (async () => {
    const list = () =>
      runCli("orca", ["account", "list", "--json"], {
        timeoutMs: options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
      });
    let res = await list();
    if (!res.ok && res.error && /failed \(\d+\)$/.test(res.error)) {
      await delay(300);
      res = await list();
    }
    if (!res.ok) {
      return { data: null, error: res.error || "Failed to list Orca accounts" };
    }
    const parsed = parseAccountListJson(res.stdout);
    if (!parsed) {
      return { data: null, error: "Invalid JSON from orca account list --json" };
    }
    return { data: parsed, rawJson: res.stdout };
  })();

  const flight = { at: now, request };
  inFlightList = flight;
  try {
    const result = await request;
    if (result.data && inFlightList === flight) cachedList = { at: now, result };
    return result;
  } finally {
    if (inFlightList === flight) {
      inFlightList = null;
    }
  }
}

export async function fetchOrcaModelCatalog(
  agentId: string,
  timeoutMs: number = DEFAULT_CLI_TIMEOUT_MS,
): Promise<CatalogModel[]> {
  if (!/^[a-z][a-z0-9-]*$/.test(agentId)) return [];
  const res = await runCli("orca", ["agent", "models", "--agent", agentId, "--json"], {
    timeoutMs,
  });
  if (!res.ok) return [];
  return parseModelsJson(res.stdout);
}

export async function selectOrcaAccount(
  agentId: string,
  accountId: string,
  timeoutMs: number = DEFAULT_CLI_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  if (!/^[a-z][a-z0-9-]*$/.test(agentId)) {
    return { ok: false, error: `Invalid provider id: ${agentId}` };
  }
  if (!isSafeAccountId(accountId)) {
    return { ok: false, error: "Invalid account id" };
  }
  if (agentId === "antigravity" || agentId === "claude" || agentId === "codex") {
    const { data } = await fetchOrcaAccountList({ forceRefresh: true, timeoutMs });
    if (data) await readProviderSnapshots(agentId, data).catch(() => undefined);
  }
  const res = await runCli(
    "orca",
    ["account", "select", "--agent", agentId, "--account", accountId],
    { timeoutMs },
  );
  invalidateAccountList();
  if (!res.ok) {
    return { ok: false, error: res.error || "Failed to switch account in Orca" };
  }
  return { ok: true };
}

export function createAdapter(
  id: string,
  displayName: string,
  command: string,
  args: (prompt: string, model: string | undefined, extra: string[]) => string[],
  profileEnv?: string,
  buildModelPools?: BuildSnapshotsOptions["buildModelPools"],
): ProviderAdapter {
  let catalog: CatalogModel[] = [];
  let loading: Promise<string[]> | undefined;
  let catalogReadAt = 0;
  function listAvailableModels() {
    if (Date.now() - catalogReadAt < (catalog.length ? 5 : 1) * 60_000)
      return Promise.resolve(catalog.map((model) => model.id));
    loading ??= fetchOrcaModelCatalog(id)
      .then((models) => {
        if (models.length) catalog = models;
        catalogReadAt = Date.now();
        return catalog.map((model) => model.id);
      })
      .finally(() => {
        loading = undefined;
      });
    return loading;
  }
  return {
    id,
    displayName,
    listAvailableModels,
    isInstalled: () => isCommandInstalled(command),
    supportsIsolatedProfile: () => Boolean(profileEnv),
    switchAccount: (accountId) => selectOrcaAccount(id, accountId),
    async fetchAccounts(options) {
      const [list, readings, availableModels] = await Promise.all([
        options?.accountList ?? fetchOrcaAccountList(),
        options?.readings ?? readUsageReadings(),
        options?.availableModels ?? listAvailableModels(),
      ]);
      const listResult = list.data;
      if (!listResult) throw new Error(list.error ?? "Unable to list Orca accounts");
      const snapshots = await readProviderSnapshots(
        id,
        listResult,
        undefined,
        undefined,
        options?.persistQuota,
      ).catch(() => {
        console.warn(`Bloopie could not save the ${id} quota snapshot`);
        return storedQuotaReadings(id);
      });
      const quotaReadings = mergeQuotaReadings(readings, snapshots);
      return buildProviderSnapshots({
        provider: id,
        listResult,
        readings: quotaReadings,
        availableModels,
        buildModelPools,
        resolveProfileDir: (account) =>
          profileEnv && account.managedHomeRuntime !== "wsl"
            ? (resolveAccountProfileDir(id, account.id, account.profileDir) ?? undefined)
            : undefined,
      });
    },
    async sendBoop(account, options) {
      const start = Date.now();
      const base = {
        provider: id,
        accountId: account.accountId,
        executedAt: new Date(start).toISOString(),
      };
      const env = { ...process.env };
      if (profileEnv) {
        const dir = verifyProfileDir(account.profileDir);
        if (!dir)
          return { ...base, status: "skipped", reason: "no_verified_profile", durationMs: 0 };
        const authKeys = new Set([
          "OPENAI_API_KEY",
          "CODEX_API_KEY",
          "OPENAI_BASE_URL",
          "OPENAI_API_BASE",
          "OPENAI_ORG_ID",
          "OPENAI_ORGANIZATION",
          "OPENAI_PROJECT_ID",
          "OPENAI_PROJECT",
          "CODEX_AUTH_TOKEN",
          "CHATGPT_ACCESS_TOKEN",
          "AZURE_OPENAI_API_KEY",
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
        ]);
        for (const name of Object.keys(env)) {
          const normalized = process.platform === "win32" ? name.toUpperCase() : name;
          if (authKeys.has(normalized) || normalized === profileEnv) delete env[name];
        }
        env[profileEnv] = dir;
      } else {
        const { data } = await fetchOrcaAccountList({ forceRefresh: true });
        if (!account.isActiveInOrca || data?.providers[id]?.activeAccountId !== account.accountId)
          return { ...base, status: "skipped", reason: "no_verified_profile", durationMs: 0 };
      }
      const chosen =
        options.model && options.model !== "auto-lightest"
          ? options.model
          : id === "claude"
            ? "haiku"
            : pickLightestModel(catalog, id);
      const model = chosen?.startsWith("custom:")
        ? chosen.slice(7)
        : chosen && id === "antigravity"
          ? mapCatalogModelToCli(chosen, catalog)
          : chosen;
      const result = await withTempCwd((cwd) =>
        runCli(command, args(options.prompt, model, sanitizeExtraArgs(options.extraArgs)), {
          cwd,
          env,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
        }),
      );
      if (id === "antigravity") invalidateAccountList();
      return {
        ...base,
        status: result.ok ? "booped" : "failed",
        reason: result.error,
        modelUsed: model,
        durationMs: Date.now() - start,
      };
    },
  };
}
