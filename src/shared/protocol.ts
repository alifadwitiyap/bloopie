import type { AccountQuotaSnapshot, ModelQuotaPool } from "../providers/types";
import type { Settings } from "./settings";

export const WEEKLY_READING_MAX_AGE_MS = 60 * 60 * 1000;

export type AccountMeta = { isShared: boolean; excludedFromAutoBoop: boolean; customNote?: string };
export type Account = AccountQuotaSnapshot &
  AccountMeta & {
    needsCheck?: boolean;
    cooldownUntil?: number;
    stealthRetryAt?: number;
    rolloverEligible?: boolean;
    rolloverLastBoopAt?: number;
    rolloverCycleBlocked?: boolean;
    rolloverQueuedUntil?: number;
  };
export const accountKey = (a: Pick<Account, "provider" | "accountId">) =>
  `${a.provider}:${a.accountId}`;

export const statuses = [
  "idle",
  "urgent",
  "shared",
  "weekly-low",
  "active",
  "needs_check",
  "limit",
] as const;
export const groups = ["none", "provider", "model", "tier", "ownership"] as const;
export const sorts = ["priority", "fiveHour", "weekly", "effective"] as const;
export type ViewState = {
  providers: string[];
  model: string;
  statuses: (typeof statuses)[number][];
  search: string;
  groupBy: (typeof groups)[number];
  sortBy: (typeof sorts)[number];
};
export const defaultView: ViewState = {
  providers: [],
  model: "",
  statuses: [],
  search: "",
  groupBy: "none",
  sortBy: "priority",
};
export type Tier = "1A" | "1B" | "2" | "3A" | "3B" | "4";
export type Ranked = Account & {
  tier: Tier;
  status: "idle" | "active" | "limit" | "needs_check" | "unreadable";
  staleReset?: boolean;
};
export type Group = { label: string; accounts: Ranked[]; defaultCollapsed?: boolean };
export type Exploration = { groups: Group[]; matched: number; best?: Ranked; active?: Ranked };
export type Activity = { at: number; message: string; level: "info" | "warning" | "error" };
export type PanelState = {
  accounts: Account[];
  accountLoadError?: string;
  nextQuotaRefreshAt?: number;
  quotaRefreshing?: boolean;
  refreshing?: boolean;
  refreshError?: string;
  stealthRefreshingAccountKey?: string | null;
  stealthRefreshStatus?: string;
  pendingAction?: string;
  settings: Settings;
  uiViewState: ViewState;
  activity: Activity[];
  models: Record<string, string[]>;
  osScheduled: boolean;
};
export type Action =
  | { type: "state" }
  | { type: "boopAll"; bypassRollover?: boolean }
  | { type: "refresh"; force?: boolean }
  | { type: "refreshAllAntigravity" }
  | { type: "boop"; key: string; force?: boolean }
  | { type: "switch"; key: string }
  | { type: "meta"; key: string; patch: Partial<AccountMeta> }
  | { type: "settings"; patch: Partial<Settings> }
  | { type: "view"; view: ViewState }
  | { type: "schedule"; enabled: boolean; wake?: boolean };

export const PANEL_SNAPSHOT_VERSION = 1;
export const PANEL_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

export type PanelSnapshot = {
  version: typeof PANEL_SNAPSHOT_VERSION;
  savedAt: number;
  accounts: Omit<Account, "profileDir" | "workspaceAccountId">[];
  models: PanelState["models"];
  uiViewState: ViewState;
};

type ReadField<T> = (value: unknown) => T;

function invalidSnapshot(): never {
  throw new TypeError("Invalid panel snapshot");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidSnapshot();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalidSnapshot();
  return value as Record<string, unknown>;
}

function fields<T extends object>(schema: { [K in keyof T]-?: ReadField<T[K]> }): ReadField<T> {
  return (value) => {
    const input = record(value);
    const output: Partial<T> = {};
    for (const key in schema) {
      const field = schema[key](Object.hasOwn(input, key) ? input[key] : undefined);
      if (field !== undefined) output[key] = field;
    }
    return output as T;
  };
}

const text: ReadField<string> = (value) => (typeof value === "string" ? value : invalidSnapshot());
const bool: ReadField<boolean> = (value) =>
  typeof value === "boolean" ? value : invalidSnapshot();
const finite: ReadField<number> = (value) =>
  typeof value === "number" && Number.isFinite(value) ? value : invalidSnapshot();
const percent: ReadField<number> = (value) => {
  const number = finite(value);
  return number >= 0 && number <= 100 ? number : invalidSnapshot();
};
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const date: ReadField<string> = (value) => {
  const timestamp = text(value);
  return isoTimestamp.test(timestamp) && Number.isFinite(Date.parse(timestamp))
    ? timestamp
    : invalidSnapshot();
};
const optional =
  <T>(read: ReadField<T>): ReadField<T | undefined> =>
  (value) =>
    value === undefined ? undefined : read(value);
const nullable =
  <T>(read: ReadField<T>): ReadField<T | null> =>
  (value) =>
    value === null ? null : read(value);
const array =
  <T>(read: ReadField<T>): ReadField<T[]> =>
  (value) =>
    Array.isArray(value) ? Array.from(value, read) : invalidSnapshot();
const oneOf =
  <T extends string>(choices: readonly T[]): ReadField<T> =>
  (value) =>
    choices.find((choice) => choice === value) ?? invalidSnapshot();

const nullablePercent = nullable(percent);
const nullableDate = nullable(date);
const strings = array(text);
const quotaWindowFields = {
  fiveHourRemainingPercent: nullablePercent,
  fiveHourResetsAt: nullableDate,
  weeklyRemainingPercent: nullablePercent,
  weeklyResetsAt: nullableDate,
};
const readModelPool = fields<ModelQuotaPool>({
  ...quotaWindowFields,
  poolId: text,
  label: text,
  models: strings,
});
type KnownQuota = NonNullable<Account["lastKnownQuota"]>;
const readHistoricalWindow = fields<NonNullable<KnownQuota["weekly"]>>({
  remainingPercent: percent,
  updatedAt: date,
  resetsAt: optional(date),
});
const historicalWindowFields = {
  fiveHour: optional(readHistoricalWindow),
  weekly: optional(readHistoricalWindow),
};
const readAccount = fields<PanelSnapshot["accounts"][number]>({
  ...quotaWindowFields,
  provider: text,
  accountId: text,
  label: text,
  email: optional(text),
  isActiveInOrca: bool,
  fiveHourUsedPercent: nullablePercent,
  weeklyUsedPercent: nullablePercent,
  weeklyReadAt: optional(date),
  weeklyLastResetAt: optional(date),
  effectiveRemainingPercent: nullablePercent,
  lastKnownQuota: optional(
    fields<KnownQuota>({ ...historicalWindowFields, poolLabel: optional(text) }),
  ),
  quotaEstimate: optional(fields<NonNullable<Account["quotaEstimate"]>>(historicalWindowFields)),
  modelPools: optional(array(readModelPool)),
  availableModels: strings,
  fetchedAt: date,
  readError: optional(text),
  isShared: bool,
  excludedFromAutoBoop: bool,
  customNote: optional(text),
  needsCheck: optional(bool),
  cooldownUntil: optional(finite),
  stealthRetryAt: optional(finite),
  rolloverEligible: optional(bool),
  rolloverLastBoopAt: optional(finite),
  rolloverCycleBlocked: optional(bool),
  rolloverQueuedUntil: optional(finite),
});
const readView = fields<ViewState>({
  providers: strings,
  model: text,
  statuses: array(oneOf(statuses)),
  search: text,
  groupBy: oneOf(groups),
  sortBy: oneOf(sorts),
});
const readAccounts = array(readAccount);

function readModels(value: unknown): PanelSnapshot["models"] {
  const models: PanelSnapshot["models"] = {};
  for (const [provider, catalog] of Object.entries(record(value))) {
    if (
      Object.hasOwn(Object.prototype, provider) ||
      provider === "prototype" ||
      provider === "profileDir" ||
      provider === "workspaceAccountId"
    )
      continue;
    models[provider] = strings(catalog);
  }
  return models;
}

/** Copy the live display state into the public cache shape. Throws if display fields are invalid. */
export function createPanelSnapshot(state: PanelState, now = Date.now()): PanelSnapshot {
  if (!Number.isSafeInteger(now) || now < 0) return invalidSnapshot();
  return {
    version: PANEL_SNAPSHOT_VERSION,
    savedAt: now,
    accounts: readAccounts(state.accounts),
    models: readModels(state.models),
    uiViewState: readView(state.uiViewState),
  };
}

/** Validate and copy an untrusted, unexpired cache entry. */
export function parsePanelSnapshot(value: unknown, now = Date.now()): PanelSnapshot | null {
  try {
    const input = record(value);
    const savedAt = finite(input.savedAt);
    if (
      input.version !== PANEL_SNAPSHOT_VERSION ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(savedAt) ||
      savedAt < 0 ||
      savedAt > now ||
      now - savedAt >= PANEL_SNAPSHOT_TTL_MS
    )
      return null;
    return {
      version: PANEL_SNAPSHOT_VERSION,
      savedAt,
      accounts: readAccounts(input.accounts),
      models: readModels(input.models),
      uiViewState: readView(input.uiViewState),
    };
  } catch {
    return null;
  }
}

declare module "orca" {
  interface PluginRequests {
    "boop.action": { input: Action; output: PanelState };
  }
  interface PluginPanelEvents {
    "boop.changed": PanelState;
  }
}
