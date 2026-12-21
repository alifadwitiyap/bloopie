import {
  AlertTriangle,
  CalendarClock,
  Check,
  RefreshCw,
  RotateCcw,
  Settings as SettingsIcon,
  X,
} from "lucide-preact";
import type {} from "orca/frame";
import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { compareRecommendationPriority, explore } from "../core/explore";
import { parseMs } from "../core/guard";
import { hasRecommendationQuota, rankAccounts } from "../core/priority";
import {
  type Account,
  type AccountMeta,
  type Action,
  accountKey,
  defaultView,
  type PanelState,
  sorts,
  statuses,
  type ViewState,
} from "../shared/protocol";
import { defaults as defaultSettings, type Settings } from "../shared/settings";
import { AccountGroup } from "./components/AccountGroup";
import { AccountRow } from "./components/AccountRow";
import { ActivityLog } from "./components/ActivityLog";
import { DroneView } from "./components/DroneView";
import { ExploreToolbar } from "./components/ExploreToolbar";
import { HeroCard, type HeroEntry, ProviderTabs } from "./components/HeroCard";
import { SettingsDrawer } from "./components/SettingsDrawer";
import { isExpired, providerDisplayName } from "./format";

export const STALE_FETCH_MS = 2 * 60_000;
const PASSIVE_QUOTA_POLL_MS = 10 * 60_000;
const MAX_CLOCK_TIMEOUT_MS = 60_000;
const REFRESH_BURST_DEBOUNCE_MS = 2_000;

const INITIAL_STATE: PanelState = {
  accounts: [],
  settings: defaultSettings,
  uiViewState: defaultView,
  activity: [],
  models: {},
  osScheduled: false,
};

const VALID_STATUSES = new Set<string>(statuses);
const VALID_SORTS = new Set<string>(sorts);
const VALID_GROUPS = new Set<string>(["none", "provider", "tier", "ownership"]);

export function sanitizeView(view: ViewState): ViewState {
  const provider = view.providers[0];
  const safeStatuses = view.statuses.filter((status) => VALID_STATUSES.has(status));
  return {
    providers: provider ? [provider] : [],
    model: "",
    statuses: Array.from(new Set(safeStatuses)),
    search: typeof view.search === "string" ? view.search : "",
    groupBy: VALID_GROUPS.has(view.groupBy) ? view.groupBy : "none",
    sortBy: VALID_SORTS.has(view.sortBy) ? view.sortBy : "priority",
  };
}

export function computeProviderHeroes(
  accounts: Account[],
  settings: Settings,
  now: number,
): { heroes: HeroEntry[]; ranks: Map<string, number>; totalIdleCount: number } {
  const byProvider = new Map<string, Account[]>();
  for (const account of accounts) {
    const list = byProvider.get(account.provider) ?? [];
    list.push(account);
    byProvider.set(account.provider, list);
  }

  const providers = Array.from(byProvider.keys()).sort((a, b) => a.localeCompare(b));
  const heroes: HeroEntry[] = [];
  const ranks = new Map<string, number>();
  let totalIdleCount = 0;

  for (const provider of providers) {
    const ranked = rankAccounts(byProvider.get(provider) ?? [], settings, now);
    const active = ranked.find((account) => account.isActiveInOrca);
    const eligible = ranked
      .filter(
        (account) =>
          hasRecommendationQuota(account, settings) &&
          !account.readError &&
          !isExpired(account, now),
      )
      .sort((a, b) => compareRecommendationPriority(a, b, settings, now));
    eligible.forEach((account, index) => {
      ranks.set(accountKey(account), index + 1);
    });
    const idleBackup =
      provider === "antigravity" && !eligible[1]
        ? ranked
            .filter(
              (account) =>
                account.status === "idle" &&
                !account.isActiveInOrca &&
                !isExpired(account, now) &&
                account.fiveHourRemainingPercent !== null &&
                (account.effectiveRemainingPercent ?? 0) >
                  settings.recommendationQuotaThresholdPercent,
            )
            .sort(
              (a, b) =>
                Number(b.weeklyRemainingPercent !== null) -
                  Number(a.weeklyRemainingPercent !== null) ||
                (b.effectiveRemainingPercent ?? 0) - (a.effectiveRemainingPercent ?? 0),
            )[0]
        : undefined;
    const readyCount = eligible.filter((account) => !account.isActiveInOrca).length;
    let sleepyCount = 0;
    for (const account of ranked) {
      if (account.status !== "idle") continue;
      totalIdleCount++;
      if (!account.isActiveInOrca) sleepyCount++;
    }
    heroes.push({
      provider,
      active,
      king: eligible[0],
      next: eligible[1] ?? idleBackup,
      readyCount,
      sleepyCount,
    });
  }

  return { heroes, ranks, totalIdleCount };
}

export function nextClockDelayMs(accounts: Account[], now: number): number {
  let nearest = MAX_CLOCK_TIMEOUT_MS;
  for (const account of accounts) {
    const candidates = [
      parseMs(account.fiveHourResetsAt),
      parseMs(account.weeklyResetsAt),
      parseMs(account.quotaEstimate?.fiveHour?.resetsAt),
      parseMs(account.quotaEstimate?.weekly?.resetsAt),
      typeof account.cooldownUntil === "number" && Number.isFinite(account.cooldownUntil)
        ? account.cooldownUntil
        : null,
    ];
    for (const target of candidates) {
      if (target === null || target <= now) continue;
      const diff = target - now;
      if (diff < nearest) nearest = diff;
    }
  }
  return nearest;
}

export function scheduleAdaptiveClock(
  accounts: Account[],
  now: number,
  isVisible: boolean,
  onTick: () => void,
  scheduler: {
    setTimeout(fn: () => void, ms: number): number;
    clearTimeout(id: number): void;
  } = window,
): (() => void) | null {
  if (!isVisible || !accounts.length) return null;
  const delay = nextClockDelayMs(accounts, now);
  let active = true;
  const id = scheduler.setTimeout(() => {
    if (!active) return;
    active = false;
    onTick();
  }, delay);
  return () => {
    if (!active) return;
    active = false;
    scheduler.clearTimeout(id);
  };
}

export function displayAccount(account: Account, freshSince: number, now: number): Account {
  if (account.readError) return account;
  if (freshSince && (parseMs(account.fetchedAt) ?? 0) < freshSince) {
    return { ...account, readError: "No fresh quota reading available" };
  }
  if (isExpired(account, now)) return { ...account, readError: "Quota window expired" };
  return account;
}

export function shouldRefreshForStale(
  accounts: Account[],
  now: number,
  staleMs = STALE_FETCH_MS,
): boolean {
  if (accounts.length === 0) return false;
  return accounts.some((account) => {
    const fetchedAt = parseMs(account.fetchedAt);
    return fetchedAt === null || now - fetchedAt > staleMs;
  });
}

export function findCrossedResets(
  accounts: Account[],
  now: number,
  alreadyTriggered: ReadonlySet<string>,
): string[] {
  const crossed: string[] = [];
  for (const account of accounts) {
    const key = accountKey(account);
    const five = parseMs(account.fiveHourResetsAt);
    if (five !== null && five <= now && account.fiveHourResetsAt) {
      const token = `${key}:5h:${account.fiveHourResetsAt}`;
      if (!alreadyTriggered.has(token)) crossed.push(token);
    }
    const weekly = parseMs(account.weeklyResetsAt);
    if (weekly !== null && weekly <= now && account.weeklyResetsAt) {
      const token = `${key}:7d:${account.weeklyResetsAt}`;
      if (!alreadyTriggered.has(token)) crossed.push(token);
    }
  }
  return crossed;
}

function getOrcaPlugin() {
  return typeof window !== "undefined" ? window.orca?.plugin : undefined;
}

function workerDisconnected(message: string): boolean {
  return /worker (?:disconnected before responding|exited before responding|is not running)/i.test(
    message,
  );
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === "string" ? err : "";
}

function errorMessage(err: unknown, type: Action["type"]): string {
  const message = messageOf(err);
  if (workerDisconnected(message)) {
    return type === "state" || type === "refresh"
      ? "Bloopie lost its connection. Try Refresh Quotas again."
      : "Bloopie lost its connection before confirming the action. Refresh Quotas to check.";
  }
  return message.trim() || "Action failed. Check the Splash Log for details.";
}

export async function requestPanelAction(
  type: Action["type"],
  request: () => Promise<PanelState>,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<PanelState> {
  const backoff = type === "state" || type === "refresh" ? [250, 1000] : [];
  for (const delay of backoff) {
    try {
      return await request();
    } catch (err) {
      if (!workerDisconnected(messageOf(err))) throw err;
      await wait(delay);
    }
  }
  return request();
}

export function App() {
  const [panelState, setPanelState] = useState<PanelState>(INITIAL_STATE);
  const [view, setView] = useState<ViewState>(defaultView);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [localBusyAction, setBusyAction] = useState<string | null>(null);
  const busyAction = localBusyAction ?? panelState.pendingAction ?? null;
  const [doneAction, setDoneAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [freshSince, setFreshSince] = useState(0);
  const [refreshRequested, setRefreshing] = useState(false);
  const isRefreshing =
    refreshRequested ||
    panelState.quotaRefreshing === true ||
    panelState.pendingAction === "refresh";
  const [isVisible, setIsVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  const viewTimerRef = useRef<number | null>(null);
  const doneTimerRef = useRef<number | null>(null);
  const mounted = useRef(false);
  const viewPendingRef = useRef<ViewState | null>(null);
  const hydratedRef = useRef(false);
  const accountsRef = useRef<Account[]>(panelState.accounts);
  const quotaDeadlineRef = useRef<number>();
  const refreshInFlightRef = useRef(false);
  const pendingResetCheckRef = useRef(false);
  const lastAutoRefreshAtRef = useRef(0);
  const triggeredResetsRef = useRef<Set<string>>(new Set());

  const flashDone = useCallback((actionId: string) => {
    setDoneAction(actionId);
    if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
    doneTimerRef.current = window.setTimeout(() => {
      setDoneAction((current) => (current === actionId ? null : current));
    }, 1400);
  }, []);

  const applyServerState = useCallback((next: PanelState, syncView = false) => {
    setPanelState(next);
    if (document.visibilityState !== "hidden") setNow(Date.now());
    accountsRef.current = next.accounts;
    quotaDeadlineRef.current = next.nextQuotaRefreshAt;
    if (
      viewPendingRef.current &&
      JSON.stringify(next.uiViewState) === JSON.stringify(viewPendingRef.current)
    )
      viewPendingRef.current = null;
    if (syncView || (!hydratedRef.current && next.uiViewState) || !viewPendingRef.current) {
      if (next.uiViewState) {
        setView(sanitizeView(next.uiViewState));
        hydratedRef.current = true;
      }
    }
  }, []);

  const sendAction = useCallback(
    async (action: Action, actionId?: string): Promise<PanelState | null> => {
      const plugin = getOrcaPlugin();
      if (!plugin) {
        setErrorBanner("Orca plugin bridge is unavailable in this window.");
        return null;
      }
      if (actionId) setBusyAction(actionId);
      setErrorBanner(null);
      try {
        const next = await requestPanelAction(action.type, () =>
          plugin.request("boop.action", action, { timeoutMs: 120000 }),
        );
        if (!mounted.current) return null;
        applyServerState(next, action.type === "state");
        if (actionId && !next.pendingAction && document.visibilityState !== "hidden")
          flashDone(actionId);
        return next;
      } catch (err) {
        if (mounted.current) setErrorBanner(errorMessage(err, action.type));
        return null;
      } finally {
        if (actionId && mounted.current) {
          setBusyAction((current) => (current === actionId ? null : current));
        }
      }
    },
    [applyServerState, flashDone],
  );

  const requestRefresh = useCallback(
    (source: "manual" | "stale" | "reset", crossedKeys?: string[]) => {
      if (
        source !== "manual" &&
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (refreshInFlightRef.current) {
        if (source === "reset") pendingResetCheckRef.current = true;
        return;
      }
      const currentNow = Date.now();
      if (
        source === "stale" &&
        currentNow - lastAutoRefreshAtRef.current < REFRESH_BURST_DEBOUNCE_MS
      ) {
        return;
      }
      if (crossedKeys) {
        // Keep tokens only for windows still present in the current snapshot.
        triggeredResetsRef.current = new Set([
          ...findCrossedResets(accountsRef.current, currentNow, new Set()),
          ...crossedKeys,
        ]);
      }
      // Saving filters can echo an old snapshot, even after a failed refresh.
      setFreshSince(currentNow - STALE_FETCH_MS);
      setRefreshing(true);
      refreshInFlightRef.current = true;
      lastAutoRefreshAtRef.current = currentNow;
      void sendAction({ type: "refresh" }).finally(() => {
        refreshInFlightRef.current = false;
        if (!mounted.current) return;
        setRefreshing(false);
        if (pendingResetCheckRef.current) {
          pendingResetCheckRef.current = false;
          if (typeof document === "undefined" || document.visibilityState !== "hidden") {
            const ts = Date.now();
            setNow(ts);
            const crossed = findCrossedResets(accountsRef.current, ts, triggeredResetsRef.current);
            if (crossed.length > 0) requestRefresh("reset", crossed);
          }
        }
      });
    },
    [sendAction],
  );

  const checkAutoRefresh = useCallback(
    (accounts: Account[], currentNow: number, staleMs = STALE_FETCH_MS) => {
      const crossed = findCrossedResets(accounts, currentNow, triggeredResetsRef.current);
      if (crossed.length > 0) {
        requestRefresh("reset", crossed);
        return;
      }
      if (
        (quotaDeadlineRef.current ?? Infinity) <= currentNow ||
        shouldRefreshForStale(accounts, currentNow, staleMs)
      ) {
        requestRefresh("stale");
      }
    },
    [requestRefresh],
  );

  useEffect(() => {
    mounted.current = true;
    const plugin = getOrcaPlugin();
    if (!plugin) {
      setLoading(false);
      return;
    }

    const subscription = plugin.on("boop.changed", (next) => {
      if (!mounted.current) return;
      applyServerState(next, false);
    });

    void requestPanelAction("state", () =>
      plugin.request("boop.action", { type: "state" }, { timeoutMs: 60000 }),
    )
      .then((next) => {
        if (!mounted.current) return;
        applyServerState(next, true);
        const ts = Date.now();
        setNow(ts);
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          checkAutoRefresh(next.accounts, ts);
        }
      })
      .catch((err) => {
        if (!mounted.current) return;
        setErrorBanner(errorMessage(err, "state"));
      })
      .finally(() => {
        if (mounted.current) setLoading(false);
      });

    return () => {
      mounted.current = false;
      subscription.dispose();
    };
  }, [applyServerState, checkAutoRefresh]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    const handleVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      setIsVisible(visible);
      if (visible) {
        const ts = Date.now();
        setNow(ts);
        checkAutoRefresh(accountsRef.current, ts);
      }
    };

    const handleFocus = () => {
      if (document.visibilityState === "hidden") return;
      const ts = Date.now();
      setNow(ts);
      checkAutoRefresh(accountsRef.current, ts);
    };

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
    };
  }, [checkAutoRefresh]);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      const ts = Date.now();
      setNow(ts);
      checkAutoRefresh(accountsRef.current, ts, PASSIVE_QUOTA_POLL_MS);
    };
    // A reset can fall between a render and this effect.
    const ts = Date.now();
    if (isVisible && panelState.accounts.some((a) => !isExpired(a, now) && isExpired(a, ts))) {
      tick();
      return;
    }
    return scheduleAdaptiveClock(panelState.accounts, ts, isVisible, tick) ?? undefined;
  }, [isVisible, panelState.accounts, now, checkAutoRefresh]);

  useEffect(() => {
    return () => {
      if (viewTimerRef.current !== null) window.clearTimeout(viewTimerRef.current);
      if (doneTimerRef.current !== null) window.clearTimeout(doneTimerRef.current);
    };
  }, []);

  const persistView = useCallback((nextRaw: ViewState, immediate = false) => {
    const nextView = sanitizeView(nextRaw);
    setView(nextView);
    viewPendingRef.current = nextView;
    if (viewTimerRef.current !== null) {
      window.clearTimeout(viewTimerRef.current);
      viewTimerRef.current = null;
    }
    const flush = () => {
      const plugin = getOrcaPlugin();
      if (!plugin) {
        if (viewPendingRef.current === nextView) viewPendingRef.current = null;
        return;
      }
      void plugin
        .request("boop.action", { type: "view", view: nextView })
        .then((next) => {
          if (
            viewPendingRef.current === nextView &&
            JSON.stringify(next.uiViewState) === JSON.stringify(nextView)
          )
            viewPendingRef.current = null;
        })
        .catch((error) => {
          if (viewPendingRef.current === nextView) {
            viewPendingRef.current = null;
            setErrorBanner(errorMessage(error, "view"));
          }
        });
    };
    if (immediate) {
      flush();
    } else {
      viewTimerRef.current = window.setTimeout(flush, 220);
    }
  }, []);

  const providerFilter = view.providers[0] ?? "";

  const handleProviderFilter = useCallback(
    (provider: string) => {
      persistView({ ...view, model: "", providers: provider ? [provider] : [] }, true);
    },
    [persistView, view],
  );

  const handleProviderDrill = useCallback(
    (provider: string) => {
      persistView(
        {
          ...view,
          model: "",
          providers: provider ? [provider] : [],
          statuses: [],
          search: "",
        },
        true,
      );
    },
    [persistView, view],
  );

  const resetFilters = useCallback(() => {
    persistView(
      {
        ...view,
        providers: [],
        model: "",
        statuses: [],
        search: "",
        groupBy: "none",
        sortBy: "priority",
      },
      true,
    );
  }, [persistView, view]);

  // Hide frozen snapshots if the worker misses its scheduled check. No panel polling.
  const cutoff = Math.max(
    freshSince,
    now - panelState.settings.pollIntervalMinutes * 60_000 - STALE_FETCH_MS,
  );
  const displayAccounts = useMemo(
    () => panelState.accounts.map((account) => displayAccount(account, cutoff, now)),
    [panelState.accounts, cutoff, now],
  );

  const { heroes, ranks, totalIdleCount } = useMemo(
    () => computeProviderHeroes(displayAccounts, panelState.settings, now),
    [displayAccounts, panelState.settings, now],
  );

  const providers = useMemo(() => heroes.map((entry) => entry.provider), [heroes]);

  useEffect(() => {
    if (loading || !providerFilter || providers.length === 0) return;
    if (!providers.includes(providerFilter)) {
      persistView({ ...view, model: "", providers: [] }, true);
    }
  }, [loading, providerFilter, providers, view, persistView]);

  const effectiveProviderFilter =
    !loading &&
    providerFilter.length > 0 &&
    providers.length > 0 &&
    !providers.includes(providerFilter)
      ? ""
      : providerFilter;

  const currentHero = useMemo(
    () =>
      effectiveProviderFilter
        ? heroes.find((entry) => entry.provider === effectiveProviderFilter)
        : undefined,
    [heroes, effectiveProviderFilter],
  );

  const exploration = useMemo(
    () =>
      !loading && effectiveProviderFilter
        ? explore(displayAccounts, view, panelState.settings, now)
        : null,
    [loading, effectiveProviderFilter, displayAccounts, view, panelState.settings, now],
  );

  const staleConfiguredModels = useMemo(() => {
    const stale: string[] = [];
    for (const [provider, model] of Object.entries(panelState.settings.providerModels)) {
      if (!model || model.startsWith("custom:") || model === "auto-lightest") continue;
      const catalog = panelState.models[provider];
      if (catalog && catalog.length > 0 && !catalog.includes(model)) {
        stale.push(`${providerDisplayName(provider)}: ${model}`);
      }
    }
    return stale;
  }, [panelState.settings.providerModels, panelState.models]);

  const handleToggleAutoBoop = () => {
    void sendAction(
      {
        type: "settings",
        patch: { autoBoopEnabled: !panelState.settings.autoBoopEnabled },
      },
      "toggleAuto",
    );
  };

  const handleRefresh = () => {
    requestRefresh("manual");
  };

  const handleBoopAll = () => {
    void sendAction({ type: "boopAll" }, "boopAll");
  };

  const handleBoop = (key: string, force?: boolean) => {
    void sendAction({ type: "boop", key, force }, `boop:${key}`);
  };

  const handleSwitch = (key: string) => {
    void sendAction({ type: "switch", key }, `switch:${key}`);
  };

  const handleUpdateMeta = (key: string, patch: Partial<AccountMeta>) => {
    void sendAction({ type: "meta", key, patch }, `meta:${key}`);
  };

  const handleSaveSettings = async (patch: Partial<Settings>) => {
    await sendAction({ type: "settings", patch }, "settings");
  };

  const handleSchedule = async (enabled: boolean, wake?: boolean) => {
    await sendAction({ type: "schedule", enabled, wake }, "schedule");
  };

  const isBoopingAll = busyAction === "boopAll";
  const justBoopedAll = doneAction === "boopAll";

  const hasActiveFilters =
    effectiveProviderFilter.length > 0 ||
    view.statuses.length > 0 ||
    view.search.trim().length > 0 ||
    view.groupBy !== "none" ||
    view.sortBy !== "priority";

  const renderEmptyAccounts = () => {
    const hasLoadError = Boolean(panelState.accountLoadError || errorBanner);
    return (
      <div class="rounded-[16px] border border-line bg-surface-card px-[14px] py-[20px] text-center">
        <p class="text-[13px] font-medium text-ink">
          {hasLoadError ? "Could not load accounts" : "No provider accounts found"}
        </p>
        <p class="mt-[4px] text-[12px] text-ink-muted">
          {hasLoadError
            ? panelState.accountLoadError || "Try Refresh Quotas again."
            : "Sign in to Codex, Claude Code, or Google Antigravity in Orca, then refresh."}
        </p>
        <button
          type="button"
          disabled={isRefreshing}
          onClick={handleRefresh}
          class="boop-press mt-[12px] inline-flex min-h-[34px] items-center gap-[6px] rounded-[10px] bg-brand px-[12px] py-[6px] text-[12px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-60"
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span>Refresh Quotas</span>
        </button>
      </div>
    );
  };

  return (
    <div class="relative flex min-h-screen w-full flex-col bg-surface text-ink">
      <a href="#accounts" class="sr-only focus:not-sr-only">
        Skip to accounts
      </a>

      <header class="sticky top-0 z-10 border-b border-line bg-surface-card px-[12px] py-[10px]">
        <div class="flex flex-wrap items-center justify-between gap-[6px]">
          <div class="flex flex-col items-start gap-[3px]">
            <h1 class="whitespace-nowrap text-[17px] font-semibold leading-[1.2] tracking-tight text-ink">
              Bloopie 🐋
            </h1>
            {panelState.osScheduled ? (
              <span
                class="inline-flex shrink-0 items-center gap-[3px] rounded-full bg-surface-muted px-[6px] py-[2px] text-[11px] font-medium text-ink-muted"
                title="OS scheduler synced"
              >
                <CalendarClock size={11} class="text-brand" aria-hidden="true" />
                <span>OS</span>
              </span>
            ) : null}
          </div>

          <div class="flex shrink-0 items-center gap-[6px]">
            <button
              type="button"
              role="switch"
              aria-checked={panelState.settings.autoBoopEnabled}
              aria-label="Toggle background auto-boop"
              disabled={busyAction === "toggleAuto"}
              onClick={handleToggleAutoBoop}
              title={panelState.settings.autoBoopEnabled ? "Auto-Boop enabled" : "Auto-Boop paused"}
              class={`boop-press inline-flex h-[30px] items-center gap-[5px] rounded-full border px-[8px] text-[12px] font-medium ${
                panelState.settings.autoBoopEnabled
                  ? "border-brand/50 bg-brand-soft text-brand"
                  : "border-line bg-surface-muted text-ink-muted"
              }`}
            >
              <span
                aria-hidden="true"
                class={`h-[7px] w-[7px] rounded-full ${
                  panelState.settings.autoBoopEnabled ? "bg-brand" : "bg-ink-muted"
                }`}
              />
              <span>Auto</span>
            </button>

            <button
              type="button"
              aria-label="Refresh quotas"
              title="Refresh quotas"
              disabled={isRefreshing}
              onClick={handleRefresh}
              class="boop-press inline-flex h-[30px] w-[30px] items-center justify-center rounded-[10px] border border-line bg-surface text-ink-muted hover:text-ink disabled:opacity-60"
            >
              <RefreshCw size={14} class={isRefreshing ? "text-brand" : ""} aria-hidden="true" />
            </button>

            <button
              type="button"
              aria-label="Open settings"
              title="Settings & OS scheduler"
              onClick={() => setSettingsOpen(true)}
              class="boop-press inline-flex h-[30px] w-[30px] items-center justify-center rounded-[10px] border border-line bg-surface text-ink-muted hover:text-ink"
            >
              <SettingsIcon size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        {totalIdleCount > 0 || isBoopingAll || justBoopedAll ? (
          <div class="mt-[10px]">
            <button
              type="button"
              disabled={isBoopingAll || isRefreshing || !totalIdleCount}
              onClick={handleBoopAll}
              class="boop-press flex min-h-[36px] w-full items-center justify-center gap-[6px] rounded-[10px] bg-brand px-[12px] py-[8px] text-[13px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-60"
            >
              {justBoopedAll ? <Check size={14} aria-hidden="true" /> : null}
              <span class="tabular-nums">
                {isBoopingAll
                  ? "Waking sleepy orcas... 🫧"
                  : justBoopedAll
                    ? "Booped!"
                    : `Boop ${totalIdleCount} Sleepy 🫧`}
              </span>
            </button>
          </div>
        ) : null}
      </header>

      <main id="accounts" class="flex flex-1 flex-col gap-[12px] p-[14px]">
        {errorBanner ? (
          <div
            role="alert"
            class="flex items-start gap-[8px] rounded-[12px] border border-danger/40 bg-danger-soft px-[12px] py-[10px] text-[12px] text-danger"
          >
            <AlertTriangle size={14} class="mt-[1px] shrink-0" aria-hidden="true" />
            <span class="min-w-0 flex-1 break-words">{errorBanner}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setErrorBanner(null)}
              class="shrink-0 rounded p-[2px] text-danger hover:opacity-80"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {panelState.accountLoadError && !loading && heroes.length > 0 ? (
          <div
            role="status"
            class="flex items-center justify-between gap-[8px] rounded-[12px] border border-warn/40 bg-warn-soft px-[12px] py-[8px] text-[12px] text-warn"
          >
            <div class="flex min-w-0 items-center gap-[6px]">
              <AlertTriangle size={13} class="shrink-0" aria-hidden="true" />
              <span class="break-words">{panelState.accountLoadError}</span>
            </div>
            <button
              type="button"
              disabled={isRefreshing}
              onClick={handleRefresh}
              class="boop-press shrink-0 rounded-[8px] border border-warn/40 px-[8px] py-[3px] text-[12px] font-semibold text-warn disabled:opacity-60"
            >
              Retry
            </button>
          </div>
        ) : null}

        {staleConfiguredModels.length > 0 ? (
          <div class="flex items-center justify-between gap-[8px] rounded-[12px] border border-warn/40 bg-warn-soft px-[12px] py-[8px] text-[12px] text-warn">
            <div class="flex min-w-0 items-center gap-[6px]">
              <AlertTriangle size={13} class="shrink-0" aria-hidden="true" />
              <span class="break-words" title={staleConfiguredModels.join(", ")}>
                Model unavailable ({staleConfiguredModels[0]})
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              class="boop-press shrink-0 rounded-[8px] border border-warn/40 px-[8px] py-[3px] text-[12px] font-semibold text-warn"
            >
              Update
            </button>
          </div>
        ) : null}

        {loading ? (
          <section aria-label="Accounts" class="space-y-[10px]">
            <div class="space-y-[10px]" aria-busy="true">
              <div class="h-[88px] rounded-[16px] border border-line bg-surface-card p-[14px]">
                <div class="h-[12px] w-[112px] rounded bg-surface-muted" />
                <div class="mt-[12px] h-[8px] w-full rounded bg-surface-muted" />
                <div class="mt-[8px] h-[8px] w-4/5 rounded bg-surface-muted" />
              </div>
              <div class="h-[88px] rounded-[16px] border border-line bg-surface-card p-[14px]">
                <div class="h-[12px] w-[96px] rounded bg-surface-muted" />
                <div class="mt-[12px] h-[8px] w-full rounded bg-surface-muted" />
                <div class="mt-[8px] h-[8px] w-3/4 rounded bg-surface-muted" />
              </div>
            </div>
          </section>
        ) : heroes.length === 0 ? (
          <section aria-label="Accounts" class="space-y-[10px]">
            {renderEmptyAccounts()}
          </section>
        ) : (
          <>
            <ProviderTabs
              heroes={heroes}
              providerFilter={effectiveProviderFilter}
              onProvider={handleProviderFilter}
              refreshing={isRefreshing}
            />

            {exploration === null ? (
              <DroneView
                heroes={heroes}
                now={now}
                refreshing={isRefreshing}
                onProvider={handleProviderDrill}
              />
            ) : (
              <>
                {currentHero ? (
                  <HeroCard
                    current={currentHero}
                    now={now}
                    busyAction={busyAction}
                    doneAction={doneAction}
                    onSwitch={handleSwitch}
                    refreshing={isRefreshing}
                  />
                ) : null}

                <ExploreToolbar
                  view={view}
                  providers={providers}
                  providerFilter={effectiveProviderFilter}
                  onChange={persistView}
                  onReset={resetFilters}
                />

                <section aria-label="Accounts" class="space-y-[10px]">
                  {exploration.matched === 0 ? (
                    <div class="rounded-[16px] border border-line bg-surface-card px-[14px] py-[20px] text-center">
                      <p class="text-[13px] font-medium text-ink">
                        {hasActiveFilters
                          ? "No other accounts match your filters"
                          : "No other accounts"}
                      </p>
                      {hasActiveFilters ? (
                        <button
                          type="button"
                          onClick={resetFilters}
                          class="boop-press mt-[12px] inline-flex min-h-[34px] items-center gap-[6px] rounded-[10px] border border-brand/40 bg-brand-soft px-[12px] py-[6px] text-[12px] font-semibold text-brand"
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          <span>Reset Filters</span>
                        </button>
                      ) : null}
                    </div>
                  ) : view.groupBy === "none" ? (
                    <div class="space-y-[10px]">
                      {exploration.groups.flatMap((group) =>
                        group.accounts.map((account) => (
                          <AccountRow
                            key={accountKey(account)}
                            account={account}
                            rank={ranks.get(accountKey(account))}
                            now={now}
                            busyAction={busyAction}
                            doneAction={doneAction}
                            refreshing={isRefreshing}
                            onBoop={handleBoop}
                            onSwitch={handleSwitch}
                            onUpdateMeta={handleUpdateMeta}
                          />
                        )),
                      )}
                    </div>
                  ) : (
                    <div class="space-y-[12px]">
                      {exploration.groups.map((group) => (
                        <AccountGroup
                          key={group.label}
                          group={group}
                          ranks={ranks}
                          now={now}
                          busyAction={busyAction}
                          doneAction={doneAction}
                          refreshing={isRefreshing}
                          onBoop={handleBoop}
                          onSwitch={handleSwitch}
                          onUpdateMeta={handleUpdateMeta}
                        />
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}
          </>
        )}

        {!loading && (
          <div class="mt-auto pt-[2px]">
            <ActivityLog entries={panelState.activity} />
          </div>
        )}
      </main>

      {settingsOpen && (
        <SettingsDrawer
          error={errorBanner}
          settings={panelState.settings}
          accounts={panelState.accounts}
          modelsMap={panelState.models}
          osScheduled={panelState.osScheduled}
          busyAction={busyAction}
          doneAction={doneAction}
          onClose={() => setSettingsOpen(false)}
          onSaveSettings={handleSaveSettings}
          onSchedule={handleSchedule}
        />
      )}
    </div>
  );
}

const mountNode = typeof document !== "undefined" ? document.getElementById("app") : null;
if (mountNode) {
  render(<App />, mountNode);
}
