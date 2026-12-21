import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IDLE_RESET_THRESHOLD_MS, parseMs } from "../core/guard";
import { atomicWriteJson, getStateDir, withDiskLock } from "../core/state";
import { WEEKLY_READING_MAX_AGE_MS } from "../shared/protocol";
import type { AccountQuotaSnapshot } from "./types";

export const DEFAULT_READING_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export { WEEKLY_READING_MAX_AGE_MS };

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
  accountRateLimits?: Record<string, Record<string, RawProviderRateLimit>>;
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function roundPercent(value: number): number {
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
  if (env.ORCA_USER_DATA_PATH && path.isAbsolute(env.ORCA_USER_DATA_PATH))
    return env.ORCA_USER_DATA_PATH;
  if (platform === "win32") {
    return env.APPDATA
      ? path.join(env.APPDATA, "Orca")
      : path.join(homeDir, "AppData", "Roaming", "Orca");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Orca");
  }
  return env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, "orca")
    : path.join(homeDir, ".config", "orca");
}

export function isSafeAccountId(accountId: string): boolean {
  if (!accountId || accountId.length > 200) return false;
  if (accountId.startsWith("-")) return false;
  if (
    /[<>:"/\\|?*]/.test(accountId) ||
    /[. ]$/.test(accountId) ||
    [...accountId].some((character) => character.charCodeAt(0) < 32)
  )
    return false;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(accountId)) return false;
  if (accountId === "." || accountId === ".." || accountId.includes("..")) return false;
  return true;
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

export function emptyWindow(): ParsedWindow {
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

export async function storedQuotaReadings(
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

export async function readProviderSnapshots(
  providerId: string,
  list: RawAccountListResult,
  stateDir = getStateDir(),
  nowMs = Date.now(),
  persist = true,
): Promise<UsageReadingsFile> {
  const provider = list.providers[providerId];
  if (!persist || !provider) return storedQuotaReadings(providerId, stateDir);
  const direct = list.rateLimits[providerId];
  let snapshots = await storedQuotaReadings(providerId, stateDir);
  for (const account of provider.accounts) {
    const accountId = account.id;
    if (!isSafeAccountId(accountId) || accountId.includes("|")) continue;
    const cached = list.accountRateLimits?.[providerId]?.[accountId];
    const current =
      provider.activeAccountId === accountId &&
      direct?.usageMetadata?.readingAccount?.accountId === accountId
        ? direct
        : undefined;
    const limit =
      (parseUpdatedAtMs(cached?.updatedAt) ?? 0) > (parseUpdatedAtMs(current?.updatedAt) ?? 0)
        ? cached
        : (current ?? cached);
    const updated = parseUpdatedAtMs(limit?.updatedAt);
    if (
      !limit ||
      limit.usageMetadata?.readingAccount?.accountId !== accountId ||
      limit.error ||
      (limit.status && limit.status !== "ok") ||
      updated === null ||
      updated > nowMs + 120000 ||
      nowMs - updated > DEFAULT_READING_MAX_AGE_MS
    )
      continue;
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
    snapshots = await storedQuotaReadings(providerId, stateDir, accountId, points);
  }
  return snapshots;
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
