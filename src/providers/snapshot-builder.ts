import { computeEffectiveRemaining } from "../core/priority";
import {
  computePercentPair,
  DEFAULT_READING_MAX_AGE_MS,
  emptyWindow,
  epochToIso,
  lookupFallbackWindow,
  type ParsedWindow,
  parseRateWindow,
  parseUpdatedAtMs,
  type RawAccountEntry,
  type RawAccountListResult,
  type RawProviderRateLimit,
  roundPercent,
  type UsageReadingsFile,
  WEEKLY_READING_MAX_AGE_MS,
} from "./quota-store";
import type { AccountQuotaSnapshot, ModelQuotaPool } from "./types";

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
      const resetsAt = reset === null ? null : epochToIso(reset, "s");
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
  const providerLimit = options.listResult.rateLimits[options.provider] ?? null;
  const accountLimits = options.listResult.accountRateLimits?.[options.provider];
  return providerEntry.accounts.map((account) => {
    const direct =
      providerLimit?.usageMetadata?.readingAccount?.accountId === account.id ? providerLimit : null;
    const cached = accountLimits?.[account.id] ?? null;
    const rateLimit =
      (parseUpdatedAtMs(cached?.updatedAt) ?? 0) > (parseUpdatedAtMs(direct?.updatedAt) ?? 0)
        ? cached
        : (direct ?? cached);
    const rateLimitUpdatedMs = parseUpdatedAtMs(rateLimit?.updatedAt);
    const rateLimitError =
      rateLimit?.error ||
      (rateLimit?.status && rateLimit.status !== "ok" ? "Quota reading is unavailable" : undefined);
    const rateLimitIsFresh =
      rateLimitUpdatedMs !== null &&
      rateLimitUpdatedMs <= nowMs + 120000 &&
      nowMs - rateLimitUpdatedMs <= maxAgeMs;
    const weeklyLimitIsFresh =
      rateLimitIsFresh &&
      rateLimitUpdatedMs !== null &&
      nowMs - rateLimitUpdatedMs <= weeklyMaxAgeMs;
    const isReadingMatch =
      rateLimit !== null && rateLimit.usageMetadata?.readingAccount?.accountId === account.id;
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
    if (
      readError &&
      !options.listError &&
      ((cachedFiveHour?.updatedAtMs ?? 0) > (rateLimitUpdatedMs ?? 0) ||
        (cachedWeekly?.updatedAtMs ?? 0) > (rateLimitUpdatedMs ?? 0) ||
        (readError === "Quota reading is stale" && (cachedFiveHour || cachedWeekly)))
    )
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
    const isActiveInOrca = activeId === account.id;
    const hasNoCurrentQuota =
      fiveHour.remainingPercent === null &&
      fiveHour.resetsAt === null &&
      weekly.remainingPercent === null &&
      weekly.resetsAt === null;
    const antigravityHistory =
      options.provider === "antigravity" && (!isActiveInOrca || hasNoCurrentQuota)
        ? lookupAntigravityHistory(options.readings, account.id, nowMs)
        : undefined;
    const lastKnownQuota =
      options.provider === "antigravity" && hasNoCurrentQuota
        ? antigravityHistory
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
      isActiveInOrca,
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
      ...(!isActiveInOrca && antigravityHistory?.poolLabel === "Gemini"
        ? {
            quotaEstimate: {
              fiveHour: antigravityHistory.fiveHour,
              weekly: antigravityHistory.weekly,
            },
          }
        : {}),
      modelPools,
      availableModels: options.availableModels,
      fetchedAt,
      readError,
    };
  });
}
