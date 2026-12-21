import type { AccountQuotaSnapshot } from "../providers/types";
import type { Settings } from "./settings";

export const WEEKLY_READING_MAX_AGE_MS = 60 * 60 * 1000;

export type AccountMeta = { isShared: boolean; excludedFromAutoBoop: boolean; customNote?: string };
export type Account = AccountQuotaSnapshot &
  AccountMeta & { needsCheck?: boolean; cooldownUntil?: number };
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
export type Group = { label: string; accounts: Ranked[] };
export type Exploration = { groups: Group[]; matched: number; best?: Ranked; active?: Ranked };
export type Activity = { at: number; message: string; level: "info" | "warning" | "error" };
export type PanelState = {
  accounts: Account[];
  accountLoadError?: string;
  nextQuotaRefreshAt?: number;
  quotaRefreshing?: boolean;
  pendingAction?: string;
  settings: Settings;
  uiViewState: ViewState;
  activity: Activity[];
  models: Record<string, string[]>;
  osScheduled: boolean;
};
export type Action =
  | { type: "state" | "refresh" | "boopAll" }
  | { type: "boop"; key: string; force?: boolean }
  | { type: "switch"; key: string }
  | { type: "meta"; key: string; patch: Partial<AccountMeta> }
  | { type: "settings"; patch: Partial<Settings> }
  | { type: "view"; view: ViewState }
  | { type: "schedule"; enabled: boolean; wake?: boolean };

declare module "orca" {
  interface PluginRequests {
    "boop.action": { input: Action; output: PanelState };
  }
  interface PluginPanelEvents {
    "boop.changed": PanelState;
  }
}
