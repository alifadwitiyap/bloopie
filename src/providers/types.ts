import type { fetchOrcaAccountList } from "./orca-cli";
import type { UsageReadingsFile } from "./quota-store";

export interface ModelQuotaPool {
  poolId: string; // e.g., "gemini", "claude-gpt", "sonnet", "all-models"
  label: string; // Human-readable label shown in filter & group-by
  models: string[]; // Models covered by this quota pool
  fiveHourRemainingPercent: number | null;
  fiveHourResetsAt: string | null;
  weeklyRemainingPercent: number | null;
  weeklyResetsAt: string | null;
}

interface HistoricalQuotaReading {
  remainingPercent: number;
  updatedAt: string;
  resetsAt?: string;
}

export interface AccountQuotaSnapshot {
  provider: "antigravity" | "claude" | "codex" | string;
  accountId: string;
  label: string;
  email?: string;
  isActiveInOrca: boolean; // Detected from `orca account list --json`
  profileDir?: string;
  workspaceAccountId?: string; // Internal identity for isolated Codex reads.
  fiveHourUsedPercent: number | null; // 0..100, null if unreadable
  fiveHourRemainingPercent: number | null; // 0..100, null if unreadable
  fiveHourResetsAt: string | null; // ISO-8601 UTC timestamp
  weeklyUsedPercent: number | null; // 0..100, null if unreadable
  weeklyRemainingPercent: number | null; // 0..100, null if unreadable
  weeklyResetsAt: string | null; // ISO-8601 UTC timestamp
  weeklyReadAt?: string; // Source timestamp, independent of the account list refresh.
  weeklyLastResetAt?: string; // Display-only evidence of a reset already crossed.
  effectiveRemainingPercent: number | null; // min(5hRemaining, weeklyRemaining)
  // Display-only readings from the same account and quota pool.
  lastKnownQuota?: {
    poolLabel?: string;
    fiveHour?: HistoricalQuotaReading;
    weekly?: HistoricalQuotaReading;
  };
  quotaEstimate?: Pick<NonNullable<AccountQuotaSnapshot["lastKnownQuota"]>, "fiveHour" | "weekly">;
  modelPools?: ModelQuotaPool[]; // Optional per-model quota pools (e.g., Antigravity Gemini vs Claude/GPT)
  availableModels: string[]; // Orca built-in models accessible by this account
  fetchedAt: string; // ISO-8601 UTC timestamp
  readError?: string;
}

export interface BoopResult {
  accountId: string;
  provider: string;
  status: "booped" | "skipped" | "failed";
  reason?: string;
  modelUsed?: string;
  executedAt: string;
  durationMs: number;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  isInstalled(): Promise<boolean>;
  listAvailableModels(): Promise<string[]>; // Reads Orca built-in model catalog / CLI models
  supportsIsolatedProfile(): boolean;
  fetchAccounts(options?: {
    accountList?: ReturnType<typeof fetchOrcaAccountList>;
    availableModels?: string[];
    persistQuota?: boolean;
    readings?: Promise<UsageReadingsFile | null>;
  }): Promise<AccountQuotaSnapshot[]>;
  switchAccount(accountId: string): Promise<{ ok: boolean; error?: string }>;
  sendBoop(
    account: AccountQuotaSnapshot,
    options: {
      prompt: string;
      model?: string;
      extraArgs?: string[];
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<BoopResult>;
}
