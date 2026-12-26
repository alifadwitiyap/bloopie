import {
  createAdapter,
  fetchOrcaAccountList,
  isSafeAccountId,
  type ParsedWindow,
  parseRateWindow,
  parseUpdatedAtMs,
  type RawProviderRateLimit,
  runCli,
  type UsageReadingTuple,
  withTempCwd,
} from "./orca-accounts";
import type { AccountQuotaSnapshot, ModelQuotaPool } from "./types";

const ALLOWED_QUOTA_KEYS = new Set(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function roundPercent(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function parseIsoToEpochSeconds(
  value: unknown,
): { ok: true; seconds: number | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, seconds: null };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, seconds: null };
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return { ok: false };
  return { ok: true, seconds: Math.floor(ms / 1000) };
}

function resolveQuotaKey(id: unknown, groupName: unknown, windowName: unknown): string | null {
  if (typeof id === "string" && ALLOWED_QUOTA_KEYS.has(id)) return id;
  if (typeof groupName !== "string" || typeof windowName !== "string") return null;
  const groupLower = groupName.toLowerCase();
  const windowLower = windowName.toLowerCase();
  const pool = groupLower.includes("gemini")
    ? "gemini"
    : groupLower.includes("claude") || groupLower.includes("gpt") || groupLower.includes("3p")
      ? "3p"
      : null;
  if (!pool) return null;
  const window =
    windowLower === "5h" || windowLower.includes("five hour") || windowLower.includes("5-hour")
      ? "5h"
      : windowLower.includes("weekly")
        ? "weekly"
        : null;
  return window ? `${pool}-${window}` : null;
}

export function verifyActiveAntigravityIdentity(
  rawOrcaListJson: string,
  account: Pick<AccountQuotaSnapshot, "accountId" | "email" | "isActiveInOrca">,
): boolean {
  if (!account.isActiveInOrca || !isSafeAccountId(account.accountId)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOrcaListJson);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return false;
  const ag = parsed.result.antigravity;
  if (!isRecord(ag) || !Array.isArray(ag.accounts)) return false;
  if (ag.activeAccountId !== account.accountId) return false;
  if (typeof ag.selectedAccountId === "string" && ag.selectedAccountId !== ag.activeAccountId) {
    return false;
  }
  if (ag.chatUsesAgy === false || ag.chatAgySignedOut === true) return false;

  const currentAccount = ag.currentAccount;
  if (!isRecord(currentAccount) || currentAccount.identityKnown !== true) return false;

  const entry = ag.accounts.find(
    (item): item is Record<string, unknown> => isRecord(item) && item.id === account.accountId,
  );
  if (!entry) return false;

  const currentSubject = nonEmptyString(currentAccount.subject);
  const entrySubject = nonEmptyString(entry.subject);
  if (currentSubject && entrySubject && currentSubject !== entrySubject) return false;
  const subjectMatched = Boolean(currentSubject && entrySubject && currentSubject === entrySubject);

  const currentEmail = normalizeEmail(currentAccount.email);
  const entryEmail = normalizeEmail(entry.email);
  const requestedEmail = normalizeEmail(account.email);
  if (currentEmail && entryEmail && currentEmail !== entryEmail) return false;
  if (requestedEmail && currentEmail && requestedEmail !== currentEmail) return false;
  if (requestedEmail && entryEmail && requestedEmail !== entryEmail) return false;
  const emailMatched = Boolean(currentEmail && entryEmail && currentEmail === entryEmail);

  if (!subjectMatched && !emailMatched) return false;

  const rateLimits = parsed.result.rateLimits;
  if (isRecord(rateLimits) && isRecord(rateLimits.antigravity)) {
    const meta = rateLimits.antigravity.usageMetadata;
    const readingAccount = isRecord(meta) ? meta.readingAccount : null;
    if (isRecord(readingAccount)) {
      const runtime = nonEmptyString(readingAccount.runtime);
      if (runtime && runtime !== "host") return false;
    }
  }

  return true;
}

function parseUsageResponseTsv(
  response: string,
  observedSeconds: number,
): Record<string, UsageReadingTuple> {
  const result: Record<string, UsageReadingTuple> = {};
  for (const line of response.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split("\t");
    if (cols.length < 3) continue;
    const key = resolveQuotaKey(null, cols[0], cols[1]);
    if (!key) continue;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(cols[2].trim());
    if (!pctMatch) continue;
    const remainingPercent = Number(pctMatch[1]);
    if (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100) {
      continue;
    }
    const reset = parseIsoToEpochSeconds(cols[3]);
    if (!reset.ok) continue;
    result[key] = [observedSeconds, roundPercent(100 - remainingPercent), reset.seconds];
  }
  return result;
}

export function parseAntigravityUsageJson(
  rawJson: string,
  nowMs: number = Date.now(),
): Record<string, UsageReadingTuple> | null {
  // A post-Boop reading can arrive in the same second as its preflight.
  const observedSeconds = nowMs / 1000;
  if (!Number.isFinite(observedSeconds) || observedSeconds <= 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.status !== undefined && parsed.status !== "SUCCESS") return null;

  const command = isRecord(parsed.command) ? parsed.command : null;
  if (command && command.name !== undefined && command.name !== "usage") return null;

  const result: Record<string, UsageReadingTuple> = {};
  const data = command && isRecord(command.data) ? command.data : null;
  if (data && Array.isArray(data.groups)) {
    for (const group of data.groups) {
      if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
      for (const bucket of group.buckets) {
        if (!isRecord(bucket)) continue;
        const key = resolveQuotaKey(bucket.id, group.name, bucket.window);
        if (!key) continue;
        const fraction = bucket.remaining_fraction;
        if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
        if (fraction < 0 || fraction > 1) continue;
        const reset = parseIsoToEpochSeconds(bucket.reset_time);
        if (!reset.ok) continue;
        const usedPercent = roundPercent((1 - fraction) * 100);
        result[key] = [observedSeconds, usedPercent, reset.seconds];
      }
    }
  }

  if (Object.keys(result).length === 0 && typeof parsed.response === "string") {
    Object.assign(result, parseUsageResponseTsv(parsed.response, observedSeconds));
  }

  return Object.keys(result).length > 0 ? result : null;
}

export async function readAntigravityQuota(
  account: Pick<AccountQuotaSnapshot, "accountId" | "email" | "isActiveInOrca">,
  {
    fetchAccountList = fetchOrcaAccountList,
    signal,
    readUsage = () => withTempCwd((cwd) => runCli("agy", ["usage", "--json"], { cwd, signal })),
  }: {
    fetchAccountList?: typeof fetchOrcaAccountList;
    signal?: AbortSignal;
    readUsage?: () => ReturnType<typeof runCli>;
  } = {},
): Promise<Record<string, UsageReadingTuple> | null> {
  if (!account.isActiveInOrca || !isSafeAccountId(account.accountId)) return null;

  const beforeList = await fetchAccountList();
  if (!beforeList.rawJson || !verifyActiveAntigravityIdentity(beforeList.rawJson, account)) {
    return null;
  }

  const parsed: Record<string, UsageReadingTuple> = {};
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return null;
    const usageResult = await readUsage();
    if (signal?.aborted) return null;
    const reading = usageResult.ok ? parseAntigravityUsageJson(usageResult.stdout) : null;

    // The identity check must spawn after this usage attempt, including on retry.
    const afterList = await fetchAccountList({ forceRefresh: true, independent: true });
    if (!afterList.rawJson || !verifyActiveAntigravityIdentity(afterList.rawJson, account)) {
      return null;
    }
    if (!reading) break;
    Object.assign(parsed, reading);
    const keys = Object.keys(parsed);
    const hasFiveHour = keys.some((key) => key.endsWith("-5h"));
    const hasWeekly = keys.some((key) => key.endsWith("-weekly"));
    if (attempt === 1 || (hasFiveHour && hasWeekly)) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

function isThirdPartyModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes("claude") ||
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("haiku") ||
    lower.includes("gpt")
  );
}

function isGeminiModel(modelId: string): boolean {
  return modelId.toLowerCase().includes("gemini");
}

function resolveBucketWindow(
  rateLimit: RawProviderRateLimit | null,
  bucketId: string,
  lookupFallback: (windowName: string) => ParsedWindow | null,
  nowMs: number,
): ParsedWindow {
  const bucket = rateLimit?.buckets?.find((item) => item.id === bucketId);
  const fallback = lookupFallback(bucketId);
  if (bucket) {
    const parsed = parseRateWindow(
      bucket,
      parseUpdatedAtMs(rateLimit?.updatedAt),
      nowMs,
      bucketId.endsWith("-5h"),
    );
    if (
      (parsed.usedPercent !== null || parsed.resetsAt !== null) &&
      (parsed.updatedAtMs ?? 0) >= (fallback?.updatedAtMs ?? 0)
    ) {
      return parsed;
    }
  }
  return (
    fallback ?? {
      usedPercent: null,
      remainingPercent: null,
      resetsAt: null,
      updatedAtMs: null,
    }
  );
}

export function parseAntigravityPools(
  rateLimit: RawProviderRateLimit | null,
  lookupFallback: (windowName: string) => ParsedWindow | null,
  availableModels: string[],
  nowMs: number = Date.now(),
): ModelQuotaPool[] | undefined {
  const geminiFiveHour = resolveBucketWindow(rateLimit, "gemini-5h", lookupFallback, nowMs);
  const geminiWeekly = resolveBucketWindow(rateLimit, "gemini-weekly", lookupFallback, nowMs);
  const thirdPartyFiveHour = resolveBucketWindow(rateLimit, "3p-5h", lookupFallback, nowMs);
  const thirdPartyWeekly = resolveBucketWindow(rateLimit, "3p-weekly", lookupFallback, nowMs);

  const hasGemini =
    geminiFiveHour.remainingPercent !== null ||
    geminiFiveHour.resetsAt !== null ||
    geminiWeekly.remainingPercent !== null ||
    geminiWeekly.resetsAt !== null;
  const hasThirdParty =
    thirdPartyFiveHour.remainingPercent !== null ||
    thirdPartyFiveHour.resetsAt !== null ||
    thirdPartyWeekly.remainingPercent !== null ||
    thirdPartyWeekly.resetsAt !== null;

  if (!hasGemini && !hasThirdParty) return undefined;

  const geminiModels = availableModels.filter(isGeminiModel);
  const thirdPartyModels = availableModels.filter(isThirdPartyModel);
  const pools: ModelQuotaPool[] = [];

  if (hasGemini) {
    pools.push({
      poolId: "gemini",
      label: "Gemini",
      models: geminiModels.length > 0 ? geminiModels : ["gemini"],
      fiveHourRemainingPercent: geminiFiveHour.remainingPercent,
      fiveHourResetsAt: geminiFiveHour.resetsAt,
      weeklyRemainingPercent: geminiWeekly.remainingPercent,
      weeklyResetsAt: geminiWeekly.resetsAt,
    });
  }

  if (hasThirdParty) {
    pools.push({
      poolId: "claude-gpt",
      label: "Claude / GPT",
      models: thirdPartyModels.length > 0 ? thirdPartyModels : ["claude", "gpt"],
      fiveHourRemainingPercent: thirdPartyFiveHour.remainingPercent,
      fiveHourResetsAt: thirdPartyFiveHour.resetsAt,
      weeklyRemainingPercent: thirdPartyWeekly.remainingPercent,
      weeklyResetsAt: thirdPartyWeekly.resetsAt,
    });
  }

  return pools;
}

export const antigravity = createAdapter(
  "antigravity",
  "Antigravity",
  "agy",
  (prompt, model, extra) => [
    "--no-server",
    "--sandbox",
    ...(model ? ["--model", model] : []),
    ...extra,
    "-p",
    prompt,
  ],
  undefined,
  ({ matchingRateLimit, lookupFallback, availableModels }) =>
    parseAntigravityPools(matchingRateLimit, lookupFallback, availableModels),
);
