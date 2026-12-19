import { execFile } from "node:child_process";
import { constants, existsSync, statSync } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { IDLE_RESET_THRESHOLD_MS, parseMs } from "../core/guard";
import { computeEffectiveRemaining } from "../core/priority";
import { atomicWriteJson, getStateDir, withDiskLock } from "../core/state";
import { WEEKLY_READING_MAX_AGE_MS } from "../shared/protocol";
import type { AccountQuotaSnapshot, ModelQuotaPool, ProviderAdapter } from "./types";

export const DEFAULT_CLI_TIMEOUT_MS = 20_000;
export const DEFAULT_READING_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export { WEEKLY_READING_MAX_AGE_MS };
export const DEFAULT_LIST_CACHE_TTL_MS = 2_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface RawAccountEntry {
  id: string;
  email?: string;
  managedHomeRuntime?: string;
  workspaceLabel?: string;
  workspaceAccountId?: string;
  profileDir?: string;
}

export interface RawProviderAccounts {
  accounts: RawAccountEntry[];
  activeAccountId?: string | null;
  selectedAccountId?: string | null;
}

export interface RawRateWindow {
  usedPercent?: number | null;
  resetsAt?: number | null;
  windowMinutes?: number | null;
}

export interface RawRateBucket {
  id: string;
  group?: string;
  usedPercent?: number | null;
  resetsAt?: number | null;
  windowMinutes?: number | null;
}

export interface RawProviderRateLimit {
  session?: RawRateWindow | null;
  weekly?: RawRateWindow | null;
  updatedAt?: number | string | null;
  error?: string | null;
  status?: string | null;
  usageMetadata?: {
    readingAccount?: {
      accountId?: string | null;
    } | null;
  } | null;
  buckets?: RawRateBucket[] | null;
}

export interface RawAccountListResult {
  providers: Record<string, RawProviderAccounts>;
  rateLimits: Record<string, RawProviderRateLimit>;
}

export type UsageReadingTuple = [
  timestampSeconds: number,
  usedPercent: number,
  resetEpochSeconds: number | null,
];

export interface UsageReadingSeries {
  windowMinutes?: number;
  points: UsageReadingTuple[];
}

export interface UsageReadingsFile {
  version: number;
  series: Record<string, UsageReadingSeries>;
}

export interface ParsedWindow {
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  updatedAtMs: number | null;
}

export interface CatalogModel {
  id: string;
  label?: string;
  efforts?: Array<{ value: string }>;
}

export interface RunCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface BuildSnapshotsOptions {
  provider: string;
  listResult: RawAccountListResult | null;
  listError?: string;
  readings: UsageReadingsFile | null;
  availableModels: string[];
  resolveProfileDir: (account: RawAccountEntry) => string | undefined;
  buildModelPools?: (context: {
    account: RawAccountEntry;
    matchingRateLimit: RawProviderRateLimit | null;
    lookupFallback: (windowName: string) => ParsedWindow | null;
    availableModels: string[];
    defaultFiveHour: ParsedWindow;
    defaultWeekly: ParsedWindow;
  }) => ModelQuotaPool[] | undefined;
  nowMs?: number;
  maxReadingAgeMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeUsedPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value >= 0 && value <= 100 ? value : null;
}

export function computePercentPair(usedPercent: number | null): {
  usedPercent: number | null;
  remainingPercent: number | null;
} {
  const normalized = normalizeUsedPercent(usedPercent);
  if (normalized === null) {
    return { usedPercent: null, remainingPercent: null };
  }
  return {
    usedPercent: normalized,
    remainingPercent: roundPercent(100 - normalized),
  };
}

export function epochToIso(value: unknown, unit: "ms" | "s"): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const ms = unit === "s" ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseUpdatedAtMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export function getOrcaDataRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === "win32") {
    return env.APPDATA
      ? path.join(env.APPDATA, "Orca")
      : path.join(homeDir, "AppData", "Roaming", "Orca");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Orca");
  }
  return env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, "Orca")
    : path.join(homeDir, ".config", "Orca");
}

export function isSafeAccountId(accountId: string): boolean {
  if (!accountId || accountId.length > 200) return false;
  if (accountId.startsWith("-")) return false;
  if (accountId.includes("\0") || accountId.includes("/") || accountId.includes("\\")) return false;
  if (accountId === "." || accountId === ".." || accountId.includes("..")) return false;
  return true;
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
  if (allowedBaseDir) {
    const resolvedBase = path.resolve(allowedBaseDir);
    const relative = path.relative(resolvedBase, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  }
  try {
    return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : null;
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

export function parseUsageReadingsJson(raw: string): UsageReadingsFile | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.series)) return null;
    const series: Record<string, UsageReadingSeries> = {};
    for (const [key, entry] of Object.entries(parsed.series)) {
      if (!isRecord(entry) || !Array.isArray(entry.points)) continue;
      const points: UsageReadingTuple[] = [];
      for (const tuple of entry.points) {
        if (!Array.isArray(tuple) || tuple.length < 2) continue;
        const ts = tuple[0];
        const used = tuple[1];
        const reset = tuple.length >= 3 ? tuple[2] : null;
        if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
        if (typeof used !== "number" || !Number.isFinite(used)) continue;
        if (reset !== null && (typeof reset !== "number" || !Number.isFinite(reset))) continue;
        points.push([ts, used, reset]);
      }
      if (points.length === 0) continue;
      series[key] = {
        windowMinutes:
          typeof entry.windowMinutes === "number" && Number.isFinite(entry.windowMinutes)
            ? entry.windowMinutes
            : undefined,
        points,
      };
    }
    return { version: 1, series };
  } catch {
    return null;
  }
}

export function lookupFallbackWindow(
  readings: UsageReadingsFile | null,
  provider: string,
  accountId: string,
  windowName: string,
  nowMs: number,
  maxAgeMs: number = DEFAULT_READING_MAX_AGE_MS,
): ParsedWindow | null {
  if (!readings) return null;
  const key = `local|${provider}|${accountId}|${windowName}`;
  const entry = readings.series[key];
  if (!entry || entry.points.length === 0) return null;

  const last = entry.points[entry.points.length - 1];
  const [timestampSeconds, usedRaw, resetEpochSeconds] = last;
  const updatedAtMs = timestampSeconds * 1000;
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return null;
  if (updatedAtMs > nowMs + 120000 || nowMs - updatedAtMs > maxAgeMs) return null;
  if (resetEpochSeconds !== null && resetEpochSeconds * 1000 <= nowMs) return null;

  const { usedPercent, remainingPercent } = computePercentPair(usedRaw);
  const isAntigravitySession =
    provider === "antigravity" && (windowName === "session" || windowName.endsWith("-5h"));
  const resetsAt = resetEpochSeconds !== null ? epochToIso(resetEpochSeconds, "s") : null;
  return {
    usedPercent,
    remainingPercent,
    resetsAt: isAntigravitySession
      ? antigravitySessionReset(usedPercent, resetsAt, updatedAtMs)
      : resetsAt,
    updatedAtMs,
  };
}

function lookupAntigravityHistory(
  readings: UsageReadingsFile | null,
  accountId: string,
  nowMs: number,
): AccountQuotaSnapshot["lastKnownQuota"] {
  function lookup(windowName: string) {
    const points = readings?.series[`local|antigravity|${accountId}|${windowName}`]?.points;
    let latestTimestamp = 0;
    let latest: { remainingPercent: number; updatedAt: string; resetsAt?: string } | undefined;
    for (const [timestamp, usedPercent, reset] of points ?? []) {
      if (timestamp <= latestTimestamp || timestamp * 1000 > nowMs) continue;
      const updatedAt = epochToIso(timestamp, "s");
      const { remainingPercent } = computePercentPair(usedPercent);
      if (remainingPercent === null || updatedAt === null) continue;
      latestTimestamp = timestamp;
      const resetsAt = reset !== null && reset * 1000 > nowMs ? epochToIso(reset, "s") : null;
      latest = { remainingPercent, updatedAt, ...(resetsAt ? { resetsAt } : {}) };
    }
    return latest;
  }

  for (const [bucket, poolLabel] of [
    ["gemini", "Gemini"],
    ["3p", "Claude / GPT"],
  ]) {
    const fiveHour = lookup(`${bucket}-5h`);
    const weekly = lookup(`${bucket}-weekly`);
    if (fiveHour || weekly) return { poolLabel, fiveHour, weekly };
  }
}

function emptyWindow(): ParsedWindow {
  return { usedPercent: null, remainingPercent: null, resetsAt: null, updatedAtMs: null };
}

function antigravitySessionReset(
  usedPercent: number | null,
  resetsAt: string | null,
  updatedAtMs: number | null,
): string | null {
  const resetMs = parseMs(resetsAt);
  // Compare with the source time so a cached idle placeholder cannot look like a running timer.
  return (usedPercent === null || usedPercent === 0) &&
    updatedAtMs !== null &&
    resetMs !== null &&
    resetMs - updatedAtMs >= IDLE_RESET_THRESHOLD_MS
    ? null
    : resetsAt;
}

export function parseRateWindow(
  window: RawRateWindow | null | undefined,
  updatedAtMs: number | null,
  nowMs: number,
  isAntigravitySession = false,
): ParsedWindow {
  if (!window || !isRecord(window)) return emptyWindow();
  const resetsAtMs =
    typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) && window.resetsAt > 0
      ? window.resetsAt
      : null;
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return emptyWindow();
  const { usedPercent, remainingPercent } = computePercentPair(
    typeof window.usedPercent === "number" ? window.usedPercent : null,
  );
  const resetsAt = resetsAtMs !== null ? epochToIso(resetsAtMs, "ms") : null;
  return {
    usedPercent,
    remainingPercent,
    resetsAt: isAntigravitySession
      ? antigravitySessionReset(usedPercent, resetsAt, updatedAtMs)
      : resetsAt,
    updatedAtMs,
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
      if (!isRecord(limitValue)) continue;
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

      rateLimits[provider] = {
        session: isRecord(limitValue.session) ? (limitValue.session as RawRateWindow) : null,
        weekly: isRecord(limitValue.weekly) ? (limitValue.weekly as RawRateWindow) : null,
        updatedAt:
          typeof limitValue.updatedAt === "number" || typeof limitValue.updatedAt === "string"
            ? limitValue.updatedAt
            : null,
        error: typeof limitValue.error === "string" ? limitValue.error : null,
        status: typeof limitValue.status === "string" ? limitValue.status : null,
        usageMetadata: readingAcc
          ? {
              readingAccount: {
                accountId: typeof readingAcc.accountId === "string" ? readingAcc.accountId : null,
              },
            }
          : null,
        buckets: buckets.length > 0 ? buckets : null,
      };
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

    return { providers, rateLimits };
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

export function buildProviderSnapshots(options: BuildSnapshotsOptions): AccountQuotaSnapshot[] {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxReadingAgeMs ?? DEFAULT_READING_MAX_AGE_MS;
  const weeklyMaxAgeMs = Math.min(maxAgeMs, WEEKLY_READING_MAX_AGE_MS);
  const fetchedAt = new Date(nowMs).toISOString();

  if (!options.listResult) {
    return [];
  }

  const providerEntry = options.listResult.providers[options.provider];
  if (!providerEntry || providerEntry.accounts.length === 0) {
    return [];
  }

  const activeId = providerEntry.activeAccountId ?? providerEntry.selectedAccountId ?? null;
  const rateLimit = options.listResult.rateLimits[options.provider] ?? null;
  const readingAccountId = rateLimit?.usageMetadata?.readingAccount?.accountId ?? null;
  const rateLimitUpdatedMs = parseUpdatedAtMs(rateLimit?.updatedAt);
  const rateLimitError =
    rateLimit?.error ||
    (options.provider === "antigravity" && rateLimit?.status && rateLimit.status !== "ok"
      ? "Antigravity quota reading is unavailable"
      : undefined);
  const rateLimitIsFresh =
    rateLimitUpdatedMs !== null &&
    rateLimitUpdatedMs <= nowMs + 120000 &&
    nowMs - rateLimitUpdatedMs <= maxAgeMs;
  const weeklyLimitIsFresh =
    rateLimitUpdatedMs !== null && nowMs - rateLimitUpdatedMs <= weeklyMaxAgeMs;

  return providerEntry.accounts.map((account) => {
    const isReadingMatch =
      rateLimit !== null && readingAccountId !== null && readingAccountId === account.id;
    const lookupFallback = (
      windowName: string,
      ageMs = windowName.endsWith("weekly") ? weeklyMaxAgeMs : maxAgeMs,
    ) =>
      lookupFallbackWindow(
        options.readings,
        options.provider,
        account.id,
        windowName,
        nowMs,
        ageMs,
      );

    let fiveHour: ParsedWindow = emptyWindow();
    let weekly: ParsedWindow = emptyWindow();
    let readError: string | undefined = options.listError;

    if (isReadingMatch && rateLimit) {
      if (rateLimitError) {
        readError = rateLimitError;
      } else if (!rateLimitIsFresh) {
        if (options.provider !== "antigravity") readError = "Quota reading is stale";
      } else {
        fiveHour = parseRateWindow(
          rateLimit.session,
          rateLimitUpdatedMs,
          nowMs,
          options.provider === "antigravity",
        );
        if (weeklyLimitIsFresh)
          weekly = parseRateWindow(rateLimit.weekly, rateLimitUpdatedMs, nowMs);
      }
    }

    const cachedFiveHour = lookupFallback("session");
    const cachedWeekly = lookupFallback("weekly");
    if (
      cachedFiveHour &&
      ((fiveHour.usedPercent === null && fiveHour.resetsAt === null) ||
        (cachedFiveHour.updatedAtMs ?? 0) >= (fiveHour.updatedAtMs ?? 0))
    )
      fiveHour = cachedFiveHour;
    if (
      cachedWeekly &&
      (weekly.usedPercent === null || (cachedWeekly.updatedAtMs ?? 0) >= (weekly.updatedAtMs ?? 0))
    )
      weekly = cachedWeekly;
    if (readError === "Quota reading is stale" && (cachedFiveHour || cachedWeekly))
      readError = undefined;

    const matchingRateLimit =
      isReadingMatch && rateLimitIsFresh && !rateLimitError ? rateLimit : null;
    const modelPools = options.buildModelPools?.({
      account,
      matchingRateLimit:
        matchingRateLimit && !weeklyLimitIsFresh
          ? {
              ...matchingRateLimit,
              weekly: null,
              buckets: matchingRateLimit.buckets?.filter((bucket) => !bucket.id.endsWith("weekly")),
            }
          : matchingRateLimit,
      lookupFallback,
      availableModels: options.availableModels,
      defaultFiveHour: fiveHour,
      defaultWeekly: weekly,
    });

    const defaultPool = modelPools?.[0];
    if (
      defaultPool &&
      (defaultPool.poolId === "gemini" ||
        (fiveHour.usedPercent === null &&
          fiveHour.resetsAt === null &&
          weekly.usedPercent === null &&
          weekly.resetsAt === null))
    ) {
      const fromPool = (
        remainingPercent: number | null,
        resetsAt: string | null,
      ): ParsedWindow => ({
        usedPercent: remainingPercent === null ? null : roundPercent(100 - remainingPercent),
        remainingPercent,
        resetsAt,
        updatedAtMs: null,
      });
      fiveHour = fromPool(defaultPool.fiveHourRemainingPercent, defaultPool.fiveHourResetsAt);
      const weeklyName = defaultPool.poolId === "gemini" ? "gemini-weekly" : "3p-weekly";
      const directWeekly = weeklyLimitIsFresh
        ? parseRateWindow(
            matchingRateLimit?.buckets?.find((bucket) => bucket.id === weeklyName),
            rateLimitUpdatedMs,
            nowMs,
          )
        : null;
      const poolWeekly = lookupFallback(weeklyName);
      weekly = {
        ...fromPool(defaultPool.weeklyRemainingPercent, defaultPool.weeklyResetsAt),
        updatedAtMs:
          defaultPool.weeklyRemainingPercent === null
            ? null
            : Math.max(
                poolWeekly?.updatedAtMs ?? 0,
                directWeekly?.remainingPercent != null ? (directWeekly.updatedAtMs ?? 0) : 0,
              ),
      };
    }

    if (
      !readError &&
      fiveHour.usedPercent === null &&
      fiveHour.resetsAt === null &&
      weekly.remainingPercent === null
    ) {
      readError = "No fresh quota reading available";
    }

    const label = account.workspaceLabel?.trim() || account.email?.trim() || account.id;
    const profileDir = options.resolveProfileDir(account);
    const weeklyNames = ["weekly"];
    if (options.provider === "antigravity") {
      if (defaultPool?.poolId !== "gemini") weeklyNames.unshift("3p-weekly");
      if (defaultPool?.poolId !== "claude-gpt") weeklyNames.unshift("gemini-weekly");
    }
    const weeklyHistory =
      weekly.remainingPercent === null
        ? weeklyNames
            .map((name) => lookupFallback(name, Number.POSITIVE_INFINITY))
            .find((window) => window?.resetsAt)
        : null;
    const weeklyLastResetAt =
      weekly.remainingPercent === null && !weeklyHistory
        ? weeklyNames
            .map((name) => {
              const point =
                options.readings?.series[
                  `local|${options.provider}|${account.id}|${name}`
                ]?.points.at(-1);
              const reset = point?.[2];
              return reset && point[0] * 1000 <= nowMs && reset * 1000 <= nowMs
                ? epochToIso(reset, "s")
                : null;
            })
            .find(Boolean)
        : null;
    const lastKnownQuota =
      options.provider === "antigravity" &&
      fiveHour.remainingPercent === null &&
      fiveHour.resetsAt === null &&
      weekly.remainingPercent === null &&
      weekly.resetsAt === null
        ? lookupAntigravityHistory(options.readings, account.id, nowMs)
        : weeklyHistory?.resetsAt &&
            weeklyHistory.remainingPercent !== null &&
            weeklyHistory.updatedAtMs !== null &&
            weeklyHistory.updatedAtMs <= nowMs
          ? {
              weekly: {
                remainingPercent: weeklyHistory.remainingPercent,
                updatedAt: new Date(weeklyHistory.updatedAtMs).toISOString(),
                resetsAt: weeklyHistory.resetsAt,
              },
            }
          : undefined;

    return {
      provider: options.provider,
      accountId: account.id,
      label,
      email: account.email?.trim() || undefined,
      isActiveInOrca: activeId !== null && activeId === account.id,
      profileDir,
      ...(options.provider === "codex" && account.workspaceAccountId?.trim()
        ? { workspaceAccountId: account.workspaceAccountId.trim() }
        : {}),
      fiveHourUsedPercent: fiveHour.usedPercent,
      fiveHourRemainingPercent: fiveHour.remainingPercent,
      fiveHourResetsAt: fiveHour.resetsAt,
      weeklyUsedPercent: weekly.usedPercent,
      weeklyRemainingPercent: weekly.remainingPercent,
      weeklyResetsAt: weekly.resetsAt,
      ...(weekly.remainingPercent !== null && weekly.updatedAtMs
        ? { weeklyReadAt: new Date(weekly.updatedAtMs).toISOString() }
        : {}),
      ...(weeklyLastResetAt ? { weeklyLastResetAt } : {}),
      effectiveRemainingPercent: computeEffectiveRemaining(
        fiveHour.remainingPercent,
        weekly.remainingPercent,
      ),
      ...(lastKnownQuota ? { lastKnownQuota } : {}),
      modelPools,
      availableModels: options.availableModels,
      fetchedAt,
      readError,
    };
  });
}

export function sanitizeExtraArgs(extraArgs: string[] | undefined): string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  return extraArgs.filter((arg) => typeof arg === "string" && !arg.includes("\0"));
}

async function resolveExecutable(command: string): Promise<string | null> {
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
  const extensions = process.platform === "win32" ? [".exe", ".com"] : [""];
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

export async function isCommandInstalled(command: string): Promise<boolean> {
  return (await resolveExecutable(command)) !== null;
}

export async function runCli(command: string, args: string[], options: RunCliOptions = {}) {
  // Windows can resolve bare "orca" to the desktop Orca.exe beside the worker.
  const executable =
    process.platform === "win32" && command === "orca" ? await resolveExecutable(command) : command;
  if (!executable) return { ok: false, stdout: "", error: "Orca CLI missing from PATH" };
  return new Promise<{ ok: boolean; stdout: string; error?: string }>((resolve) => {
    const child = execFile(
      executable,
      args,
      {
        ...options,
        timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8",
      },
      (error, stdout) =>
        resolve(
          error
            ? {
                ok: false,
                stdout: "",
                error: error.killed
                  ? `${command} timed out`
                  : `${command} failed (${error.code ?? "unknown"})`,
              }
            : { ok: true, stdout },
        ),
    );
    child.stdin?.end();
  });
}

export async function withTempCwd<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orca-boop-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function readUsageReadings(
  dataRoot: string = getOrcaDataRoot(),
): Promise<UsageReadingsFile | null> {
  try {
    const filePath = path.join(dataRoot, "orca-usage-readings.json");
    const raw = await readFile(filePath, "utf8");
    return parseUsageReadingsJson(raw);
  } catch {
    return null;
  }
}

async function storedQuotaReadings(
  provider: string,
  stateDir = getStateDir(),
  accountId?: string,
  points?: Readonly<Record<string, UsageReadingTuple>>,
): Promise<UsageReadingsFile> {
  const dir = path.join(stateDir, "quota");
  const file = path.join(dir, `${provider}.json`);
  const read = async () =>
    parseUsageReadingsJson(await readFile(file, "utf8").catch(() => "")) ?? {
      version: 1,
      series: {},
    };
  const current = await read();
  if (!accountId || !points) return current;
  const updates = Object.entries(points).flatMap(([name, point]) => {
    const [observed, used, reset] = point;
    if (!/^(session|weekly|(?:gemini|3p)-(?:5h|weekly))$/.test(name)) return [];
    if (epochToIso(observed, "s") === null || used < 0 || used > 100 || !Number.isFinite(used))
      return [];
    if (reset !== null && epochToIso(reset, "s") === null) return [];
    const key = `local|${provider}|${accountId}|${name}`;
    return [[key, point] as const];
  });
  if (!updates.some(([key, point]) => point[0] > (current.series[key]?.points.at(-1)?.[0] ?? 0)))
    return current;

  return withDiskLock(dir, async () => {
    const snapshots = await read();
    let changed = false;
    for (const [key, point] of updates) {
      if (point[0] <= (snapshots.series[key]?.points.at(-1)?.[0] ?? 0)) continue;
      snapshots.series[key] = { points: [point] };
      changed = true;
    }
    if (changed) await atomicWriteJson(file, snapshots);
    return snapshots;
  });
}

export async function saveQuotaProbe(
  account: Pick<AccountQuotaSnapshot, "provider" | "accountId">,
  windows: Readonly<Record<string, UsageReadingTuple>>,
  stateDir = getStateDir(),
): Promise<void> {
  if (
    !/^(codex|antigravity|claude)$/.test(account.provider) ||
    !isSafeAccountId(account.accountId) ||
    account.accountId.includes("|")
  )
    return;
  await storedQuotaReadings(account.provider, stateDir, account.accountId, windows);
}

async function readProviderSnapshots(
  providerId: string,
  list: RawAccountListResult,
  stateDir = getStateDir(),
  nowMs = Date.now(),
  persist = true,
): Promise<UsageReadingsFile> {
  const provider = list.providers[providerId];
  const accountId = provider?.activeAccountId;
  const limit = list.rateLimits[providerId];
  const updated = parseUpdatedAtMs(limit?.updatedAt);
  if (
    !persist ||
    !accountId ||
    accountId.includes("|") ||
    !provider.accounts.some((account) => account.id === accountId) ||
    limit?.usageMetadata?.readingAccount?.accountId !== accountId ||
    limit.error ||
    (limit.status && limit.status !== "ok") ||
    updated === null ||
    updated > nowMs + 120000 ||
    nowMs - updated > DEFAULT_READING_MAX_AGE_MS
  )
    return storedQuotaReadings(providerId, stateDir);

  const windows = new Map(limit.buckets?.map((bucket) => [bucket.id, bucket]));
  windows.set("session", { id: "session", ...limit.session });
  windows.set("weekly", { id: "weekly", ...limit.weekly });
  const points: Record<string, UsageReadingTuple> = {};
  for (const [name, window] of windows) {
    const used = normalizeUsedPercent(window.usedPercent);
    const reset = window.resetsAt ?? null;
    if (used === null || (reset !== null && epochToIso(reset, "ms") === null)) continue;
    points[name] = [updated / 1000, used, reset === null ? null : reset / 1000];
  }
  return storedQuotaReadings(providerId, stateDir, accountId, points);
}

export function readAntigravitySnapshots(
  list: RawAccountListResult,
  stateDir?: string,
  nowMs?: number,
  persist?: boolean,
) {
  return readProviderSnapshots("antigravity", list, stateDir, nowMs, persist);
}

export function mergeQuotaReadings(
  history: UsageReadingsFile | null,
  snapshots: UsageReadingsFile,
): UsageReadingsFile {
  const series = { ...history?.series };
  for (const [key, entry] of Object.entries(snapshots.series)) {
    const points = [...(series[key]?.points ?? []), ...entry.points];
    points.sort((a, b) => a[0] - b[0]);
    series[key] = { points };
  }
  return { version: 1, series };
}

export async function readProviderQuotaHistory(
  provider: string,
  stateDir = getStateDir(),
): Promise<UsageReadingsFile> {
  const [history, snapshots] = await Promise.all([
    readUsageReadings(),
    storedQuotaReadings(provider, stateDir),
  ]);
  return mergeQuotaReadings(history, snapshots);
}

let cachedList: {
  at: number;
  result: { data: RawAccountListResult | null; error?: string };
} | null = null;
let inFlightList: Promise<{ data: RawAccountListResult | null; error?: string }> | null = null;

export function invalidateAccountListCache(): void {
  cachedList = null;
  inFlightList = null;
}

export async function fetchOrcaAccountList(options?: {
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<{ data: RawAccountListResult | null; error?: string }> {
  const now = Date.now();
  if (!options?.forceRefresh && cachedList && now - cachedList.at < DEFAULT_LIST_CACHE_TTL_MS) {
    return cachedList.result;
  }
  if (!options?.forceRefresh && inFlightList) {
    return inFlightList;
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
    return { data: parsed };
  })();

  inFlightList = request;
  try {
    const result = await request;
    if (result.data && inFlightList === request) cachedList = { at: Date.now(), result };
    return result;
  } finally {
    if (inFlightList === request) {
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
  invalidateAccountListCache();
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
  function listAvailableModels() {
    loading ??= fetchOrcaModelCatalog(id)
      .then((models) => {
        if (models.length) catalog = models;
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
        fetchOrcaAccountList(),
        readUsageReadings(),
        listAvailableModels(),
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
        console.warn(`Orca Boop could not save the ${id} quota snapshot`);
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
        env[profileEnv] = dir;
        for (const name of [
          "OPENAI_API_KEY",
          "CODEX_API_KEY",
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "CLAUDE_CODE_OAUTH_TOKEN",
        ])
          delete env[name];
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
        }),
      );
      if (id === "antigravity") invalidateAccountListCache();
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
