import {
  AlertTriangle,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Tag,
  Users,
} from "lucide-preact";
import { createContext } from "preact";
import { useContext, useState } from "preact/hooks";
import { isReadableQuota, isUnstarted } from "../../core/guard";
import { LOW_QUOTA_PERCENT } from "../../core/priority";
import {
  type AccountMeta,
  accountKey,
  type Ranked,
  WEEKLY_READING_MAX_AGE_MS,
} from "../../shared/protocol";
import {
  accountDisplayName,
  barFillClass,
  describeAccountStatus,
  formatClockTime,
  formatCountdown,
  formatPercent,
  formatRemainingMs,
  getEffectiveRemaining,
  isExpired,
  providerDisplayName,
  tonePillClass,
} from "../format";

export const StealthRefreshTarget = createContext<string | null | undefined>(null);

export function formatRolloverQueuedHint(
  queuedUntil: number | undefined,
  now: number,
): string | null {
  if (typeof queuedUntil !== "number" || !Number.isFinite(queuedUntil) || queuedUntil <= now) {
    return null;
  }
  const mins = Math.max(1, Math.ceil((queuedUntil - now) / 60_000));
  return `Queued · ~${mins}m`;
}

export interface AccountRowProps {
  account: Ranked;
  rank?: number;
  now: number;
  busyAction: string | null;
  doneAction: string | null;
  onBoop: (key: string, force?: boolean) => void;
  onSwitch: (key: string) => void;
  onUpdateMeta: (key: string, patch: Partial<AccountMeta>) => void;
  refreshing: boolean;
}

export type WeeklyDisplay =
  | {
      kind: "fresh";
      percent: string;
      remaining: number | null;
      resetsAt: string | null;
      countdown: string;
      localReset: string | null;
    }
  | {
      kind: "history";
      percent: string;
      remaining: number;
      resetsAt: string | null;
      countdown: string;
      localReset: string | null;
      updatedAt: string;
      lastReadAge: string | null;
    }
  | {
      kind: "awaiting";
      pastResetAt: string;
      lastPercent: string | null;
      remaining: number | null;
      localReset: string | null;
      updatedAt: string | null;
      lastReadAge: string | null;
    }
  | {
      kind: "unavailable";
      resetsAt: string | null;
      countdown: string;
      localReset: string | null;
    };

export function formatLocalReset(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatLastReadAge(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts === 0) return null;
  const hours = Math.floor(Math.max(0, now - ts) / 3_600_000);
  return hours > 0 ? `${hours}h` : "<1h";
}

export function formatQuotaEstimate(
  reading: NonNullable<Ranked["quotaEstimate"]>["fiveHour"],
  now: number,
): string | { percent: string; age: string; countdown: string } {
  if (!reading) return "No reading yet";
  const reset = Date.parse(reading.resetsAt ?? "");
  if (reset <= now) return "Reset passed · awaiting reading";
  const age = formatLastReadAge(reading.updatedAt, now);
  const percent = formatPercent(reading.remainingPercent);
  const countdown = formatCountdown(reading.resetsAt, now);
  if (countdown === "--" || !age || percent === "--") return "Quota unverified";
  return { percent, age, countdown };
}

function findPastKnownReset(
  candidates: Array<string | null | undefined>,
  now: number,
): string | null {
  let latestIso: string | null = null;
  let latestTs = Number.NEGATIVE_INFINITY;
  for (const iso of candidates) {
    if (!iso) continue;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts <= now && ts > latestTs) {
      latestTs = ts;
      latestIso = iso;
    }
  }
  return latestIso;
}

export function resolveWeeklyDisplay(
  account: Pick<
    Ranked,
    | "weeklyRemainingPercent"
    | "weeklyResetsAt"
    | "weeklyLastResetAt"
    | "lastKnownQuota"
    | "weeklyReadAt"
    | "readError"
  >,
  now: number,
  mayShowFresh: boolean,
): WeeklyDisplay {
  const resetExpired = account.weeklyResetsAt && Date.parse(account.weeklyResetsAt) <= now;
  const recent =
    !account.weeklyReadAt || now - Date.parse(account.weeklyReadAt) < WEEKLY_READING_MAX_AGE_MS;
  const freshPercent = formatPercent(
    mayShowFresh && recent && !resetExpired ? account.weeklyRemainingPercent : null,
  );
  if (freshPercent !== "--") {
    const resetsAt = mayShowFresh ? account.weeklyResetsAt : null;
    return {
      kind: "fresh",
      percent: freshPercent,
      remaining: account.weeklyRemainingPercent,
      resetsAt,
      countdown: formatCountdown(resetsAt, now),
      localReset: formatLocalReset(resetsAt),
    };
  }

  const weeklyHistory = account.lastKnownQuota?.weekly;
  const historyPercent = formatPercent(weeklyHistory?.remainingPercent);
  const historyReset = weeklyHistory?.resetsAt ?? null;
  const historyCountdown = formatCountdown(historyReset, now);
  const pastResetAt = findPastKnownReset(
    [account.weeklyLastResetAt, account.weeklyResetsAt, historyReset],
    now,
  );
  if (
    weeklyHistory &&
    historyPercent !== "--" &&
    (historyCountdown !== "--" || (account.readError && !historyReset && !pastResetAt))
  ) {
    return {
      kind: "history",
      percent: historyPercent,
      remaining: weeklyHistory.remainingPercent,
      resetsAt: historyReset,
      countdown: historyCountdown,
      localReset: formatLocalReset(historyReset),
      updatedAt: weeklyHistory.updatedAt,
      lastReadAge: formatLastReadAge(weeklyHistory.updatedAt, now),
    };
  }
  if (pastResetAt) {
    const remaining =
      weeklyHistory?.remainingPercent ??
      (!account.readError && resetExpired ? account.weeklyRemainingPercent : null);
    const lastPercent = formatPercent(remaining);
    const updatedAt =
      weeklyHistory?.updatedAt ?? (remaining === null ? null : (account.weeklyReadAt ?? null));
    return {
      kind: "awaiting",
      pastResetAt,
      lastPercent: lastPercent === "--" ? null : lastPercent,
      remaining,
      localReset: formatLocalReset(pastResetAt),
      updatedAt,
      lastReadAge: formatLastReadAge(updatedAt, now),
    };
  }

  return {
    kind: "unavailable",
    resetsAt: account.weeklyResetsAt,
    countdown: formatCountdown(account.weeklyResetsAt, now),
    localReset: formatLocalReset(account.weeklyResetsAt),
  };
}

export function resolveFiveHourTimerLabel(
  account: Pick<Ranked, "provider" | "status" | "fiveHourUsedPercent" | "fiveHourResetsAt">,
  now: number,
  mayShowFresh: boolean,
): { kind: "countdown"; text: string } | { kind: "idle"; text: "Window idle" } | null {
  if (!mayShowFresh) return null;
  const countdown = formatCountdown(account.fiveHourResetsAt, now);
  if (countdown !== "--") {
    return { kind: "countdown", text: `resets in ${countdown}` };
  }
  if (
    account.status === "idle" &&
    !account.fiveHourResetsAt &&
    account.fiveHourUsedPercent === 0 &&
    isUnstarted(account, now)
  ) {
    return { kind: "idle", text: "Window idle" };
  }
  return null;
}

export function resolveFiveHourDisplay(account: Ranked, now: number) {
  const mayShowCurrent = !account.readError && account.status !== "unreadable";
  const history = mayShowCurrent ? undefined : account.lastKnownQuota?.fiveHour;
  const resetsAt = history?.resetsAt ?? (mayShowCurrent ? account.fiveHourResetsAt : null);
  const expired = Boolean(resetsAt && Date.parse(resetsAt) <= now);
  const countdown = formatCountdown(resetsAt, now);
  return {
    remaining:
      history?.remainingPercent ?? (mayShowCurrent ? account.fiveHourRemainingPercent : null),
    expired,
    historical: Boolean(history),
    countdown,
    timer: expired
      ? "Reset passed"
      : history && countdown !== "--"
        ? `resets in ${countdown}`
        : resolveFiveHourTimerLabel(account, now, mayShowCurrent)?.text,
  };
}

export function needsAntigravitySwitch(account: Pick<Ranked, "provider" | "isActiveInOrca">) {
  return account.provider === "antigravity" && !account.isActiveInOrca;
}

export function ProviderIcon({ provider }: { provider: string }) {
  const lower = provider.toLowerCase();
  const displayName = providerDisplayName(provider);
  const known = lower === "antigravity" || lower === "claude" || lower === "codex";
  if (known) {
    return (
      <img
        src={`./providers/${lower}.png`}
        width={28}
        height={28}
        alt={displayName}
        title={displayName}
        class="size-[28px] shrink-0 rounded-[6px] object-contain"
      />
    );
  }
  return (
    <span role="img" aria-label={displayName} title={displayName} class="inline-flex shrink-0">
      <Cpu size={24} class="size-[28px] shrink-0 text-ink-muted" aria-hidden="true" />
    </span>
  );
}

export function AccountRow({
  account,
  rank,
  now,
  busyAction,
  doneAction,
  onBoop,
  onSwitch,
  onUpdateMeta,
  refreshing,
}: AccountRowProps) {
  const key = accountKey(account);
  const isStealthRefreshing = useContext(StealthRefreshTarget) === key;
  const stealthRetryMs = (account.stealthRetryAt ?? 0) - now;
  const name = accountDisplayName(account);
  const safeId = key.replace(/[^a-zA-Z0-9_-]/g, "-");
  const detailsId = `details-${safeId}`;
  const noteInputId = `note-${safeId}`;

  const [expanded, setExpanded] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [confirmingForce, setConfirmingForce] = useState(false);
  const [noteDraft, setNoteDraft] = useState(account.customNote ?? "");

  const expired = isExpired(account, now);
  const hasReadError = Boolean(account.readError) || account.status === "unreadable";
  const currentRemaining = getEffectiveRemaining(account);
  const hasHistoryOnly = Boolean(account.lastKnownQuota) && currentRemaining === null;
  const metricsUnavailable = expired || hasReadError || hasHistoryOnly;
  const inactiveAntigravity = needsAntigravitySwitch(account);

  const effectiveRemaining = metricsUnavailable ? null : currentRemaining;
  const weeklyHistory = account.lastKnownQuota?.weekly;
  const lastReadWeekly =
    weeklyHistory?.resetsAt && Date.parse(weeklyHistory.resetsAt) > now ? weeklyHistory : null;
  const weeklyOpenAfterSessionReset =
    (!account.readError || account.readError === "Quota window expired") &&
    expired &&
    account.weeklyResetsAt &&
    Date.parse(account.weeklyResetsAt) > now;

  const providerName = providerDisplayName(account.provider);
  const fiveDisplay = resolveFiveHourDisplay(account, now);
  const weeklyDisplay = resolveWeeklyDisplay(
    account,
    now,
    !metricsUnavailable || Boolean(weeklyOpenAfterSessionReset),
  );
  const switchToRefresh =
    inactiveAntigravity &&
    (metricsUnavailable ||
      !isReadableQuota(account) ||
      !account.weeklyReadAt ||
      weeklyDisplay.kind !== "fresh");
  const statusBadge =
    expired || fiveDisplay.expired || weeklyDisplay.kind === "awaiting"
      ? { label: "Quota Expired", tone: "warn" as const }
      : switchToRefresh && metricsUnavailable
        ? { label: "Standby", tone: "muted" as const }
        : hasReadError && fiveDisplay.historical
          ? { label: "Last reading", tone: "muted" as const }
          : hasHistoryOnly
            ? { label: "Unavailable", tone: "warn" as const }
            : describeAccountStatus(account, rank);

  const isLow =
    !metricsUnavailable &&
    account.status === "active" &&
    (account.tier === "3B" ||
      (effectiveRemaining !== null && effectiveRemaining <= LOW_QUOTA_PERCENT));
  const showSeparateLowBadge = !refreshing && isLow && !statusBadge.label.includes("Running Dry");
  const queuedHint = formatRolloverQueuedHint(account.rolloverQueuedUntil, now);
  const showRankTag =
    typeof rank === "number" &&
    rank > 0 &&
    !refreshing &&
    !statusBadge.label.includes("Orca King") &&
    !statusBadge.label.includes(`#${rank}`) &&
    !metricsUnavailable &&
    account.status === "active";

  const cooldownLeftMs = account.cooldownUntil ? account.cooldownUntil - now : 0;
  const forceForQuota = !isReadableQuota(account) || account.status === "unreadable";
  const needsForce =
    forceForQuota ||
    Boolean(account.needsCheck) ||
    account.status === "needs_check" ||
    (account.status === "idle" && account.excludedFromAutoBoop) ||
    cooldownLeftMs > 0;

  const boopId = `boop:${key}`;
  const switchId = `switch:${key}`;
  const metaId = `meta:${key}`;
  const isBooping = busyAction === boopId;
  const justBooped = doneAction === boopId;
  const isSwitching = busyAction === switchId;
  const justSwitched = doneAction === switchId;
  const isSavingMeta = busyAction === metaId;

  const preferBoopPrimary =
    !inactiveAntigravity &&
    (account.status === "idle" ||
      account.status === "needs_check" ||
      (account.isActiveInOrca && needsForce));
  const switchLabel = switchToRefresh ? "Switch & Refresh" : "Switch 🐋";

  const openEditor = () => {
    setNoteDraft(account.customNote ?? "");
    setEditingMeta((prev) => !prev);
  };

  const saveMeta = () => {
    onUpdateMeta(key, {
      customNote: noteDraft.trim(),
    });
    setEditingMeta(false);
  };

  const handleBoopClick = () => {
    if (needsForce) {
      setExpanded(true);
      setConfirmingForce(true);
      return;
    }
    onBoop(key, false);
  };

  const confirmForceBoop = () => {
    setConfirmingForce(false);
    onBoop(key, true);
  };

  const primaryAction = preferBoopPrimary ? (
    <button
      type="button"
      disabled={isBooping || (!needsForce && account.status !== "idle")}
      onClick={handleBoopClick}
      aria-label={needsForce ? `Force boop ${name} (confirmation required)` : `Boop ${name}`}
      class={`boop-press inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-[10px] border px-3 text-[12px] font-semibold disabled:opacity-60 ${
        needsForce
          ? "border-warn/40 bg-warn-soft text-warn hover:border-warn/60"
          : "border-line bg-surface-muted text-ink hover:border-brand/50"
      }`}
    >
      {justBooped ? <Check size={13} class="shrink-0 text-ok" aria-hidden="true" /> : null}
      <span>
        {isBooping
          ? "Booping…"
          : justBooped
            ? "Booped"
            : forceForQuota
              ? "Force Boop"
              : needsForce
                ? "Force Retry"
                : "Boop 🫧"}
      </span>
    </button>
  ) : !account.isActiveInOrca ? (
    <button
      type="button"
      disabled={isSwitching}
      onClick={() => onSwitch(key)}
      aria-label={`Switch to ${name}${switchToRefresh ? " and refresh quota" : ""}`}
      class="boop-press inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-[10px] border border-brand/35 bg-brand-soft px-3 text-[12px] font-semibold text-brand hover:border-brand/60 disabled:opacity-60"
    >
      {justSwitched ? <Check size={13} class="shrink-0" aria-hidden="true" /> : null}
      <span>{isSwitching ? "Switching…" : justSwitched ? "Active" : switchLabel}</span>
    </button>
  ) : null;

  const unavailableMessage = hasReadError
    ? (account.readError ?? "Quota unavailable.")
    : hasHistoryOnly
      ? "Waiting for fresh quota."
      : "Quota reading expired. Refresh to check current usage.";

  return (
    <article
      class={`rounded-[16px] border bg-surface-card p-[14px] ${
        account.isActiveInOrca ? "border-brand/50" : "border-line"
      }`}
    >
      <div class="flex items-start gap-2.5">
        <ProviderIcon provider={account.provider} />
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-label={`${expanded ? "Collapse" : "Expand"} details for ${name}`}
          class="boop-press flex min-w-0 flex-1 items-start justify-between gap-2 rounded-[10px] text-left focus-visible:outline-2 focus-visible:outline-brand"
        >
          <div class="min-w-0 flex-1 space-y-1">
            <h3 class="[overflow-wrap:anywhere] text-[14px] font-semibold leading-snug text-ink">
              {name}
            </h3>
            <div class="flex flex-wrap items-center gap-1">
              <span
                class={`inline-flex items-center rounded-full border px-2 py-0.5 text-[12px] font-medium leading-tight ${tonePillClass(
                  statusBadge.tone,
                )}`}
              >
                {statusBadge.label}
              </span>
              {showRankTag ? (
                <span
                  class={`tabular-nums inline-flex items-center rounded-full border px-1.5 py-0.5 text-[12px] font-semibold leading-tight ${
                    rank === 1
                      ? "border-warn/40 bg-warn-soft text-warn"
                      : rank === 2
                        ? "border-brand/40 bg-brand-soft text-brand"
                        : "border-line bg-surface-muted text-ink-muted"
                  }`}
                >
                  #{rank}
                </span>
              ) : null}
              {showSeparateLowBadge ? (
                <span class="inline-flex items-center rounded-full border border-warn/25 bg-warn-soft px-1.5 py-0.5 text-[12px] font-medium leading-tight text-warn">
                  Running Dry 🪫
                </span>
              ) : null}
              {queuedHint ? (
                <span
                  title={
                    account.rolloverQueuedUntil
                      ? `Next rollover slot at ${formatClockTime(account.rolloverQueuedUntil)}`
                      : undefined
                  }
                  class="tabular-nums inline-flex items-center gap-1 rounded-full border border-line bg-surface-muted px-2 py-0.5 text-[11px] font-medium leading-tight text-ink-muted"
                >
                  <Clock size={11} class="shrink-0" aria-hidden="true" />
                  <span>{queuedHint}</span>
                </span>
              ) : null}
            </div>
          </div>
          <span class="mt-0.5 shrink-0 text-ink-muted" aria-hidden="true">
            {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </span>
        </button>
      </div>

      <div class="mt-2.5 space-y-2">
        {isStealthRefreshing ? (
          <p role="status" class="flex items-center gap-1.5 text-[12px] text-ink-muted">
            <LoaderCircle size={13} class="shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            Refreshing quota…
          </p>
        ) : inactiveAntigravity && stealthRetryMs > 0 ? (
          <p class="flex items-center gap-1.5 text-[12px] text-ink-muted">
            <Clock size={13} class="shrink-0" aria-hidden="true" />
            Retry in about {Math.ceil(stealthRetryMs / 60_000)} min
          </p>
        ) : null}
        {(() => {
          if (switchToRefresh) {
            const five = formatQuotaEstimate(account.quotaEstimate?.fiveHour, now);
            const weekly = formatQuotaEstimate(account.quotaEstimate?.weekly, now);
            const sharedAge =
              typeof five !== "string" && typeof weekly !== "string" && five.age === weekly.age
                ? five.age
                : null;
            return (
              <div class="space-y-1.5 text-[12px] tabular-nums text-ink-muted">
                {(
                  [
                    ["5h", five],
                    ["Weekly", weekly],
                  ] as const
                ).map(([label, estimate]) => (
                  <div key={label} class="flex flex-wrap items-baseline justify-between gap-x-2">
                    <span class="font-semibold text-ink">
                      {label}
                      {typeof estimate !== "string" && ` · ~${estimate.percent} left`}
                    </span>
                    {typeof estimate === "string" ? (
                      <span>{estimate}</span>
                    ) : (
                      <>
                        <span>
                          Est. reset in <span class="whitespace-nowrap">{estimate.countdown}</span>
                        </span>
                        {!sharedAge && <span class="w-full">Last read {estimate.age} ago</span>}
                      </>
                    )}
                  </div>
                ))}
                {sharedAge && (
                  <div class="flex items-center gap-1 border-t border-line pt-1.5">
                    <Clock size={13} aria-hidden="true" />
                    Last read {sharedAge} ago
                  </div>
                )}
              </div>
            );
          }

          const fivePercent = formatPercent(fiveDisplay.remaining);
          const showFive =
            fiveDisplay.remaining !== null ||
            !metricsUnavailable ||
            Boolean(lastReadWeekly) ||
            Boolean(weeklyOpenAfterSessionReset);
          return (
            <>
              {showFive ? (
                <div class="space-y-1">
                  <div class="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
                    <span class="tabular-nums font-semibold text-ink">
                      5h ·{" "}
                      {fivePercent === "--"
                        ? "Unavailable"
                        : fiveDisplay.expired || fiveDisplay.historical
                          ? `${fivePercent} last read`
                          : `${fivePercent} left`}
                    </span>
                    {fiveDisplay.timer ? (
                      <span class="tabular-nums text-ink-muted">{fiveDisplay.timer}</span>
                    ) : null}
                  </div>
                  {fivePercent !== "--" ? (
                    <div
                      class="h-1.5 overflow-hidden rounded-full bg-surface-muted"
                      aria-hidden="true"
                    >
                      <div
                        class={`h-full rounded-full ${fiveDisplay.expired || fiveDisplay.historical ? "bg-ink-muted/60" : barFillClass(fiveDisplay.remaining)}`}
                        style={{ width: fivePercent }}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div class="space-y-1">
                <div class="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
                  <span
                    class="tabular-nums font-semibold text-ink"
                    title={
                      weeklyDisplay.kind === "awaiting" && weeklyDisplay.localReset
                        ? `Reset passed: ${weeklyDisplay.localReset}`
                        : undefined
                    }
                  >
                    Weekly ·{" "}
                    {weeklyDisplay.kind === "fresh"
                      ? `${weeklyDisplay.percent} left`
                      : weeklyDisplay.kind === "history"
                        ? `${weeklyDisplay.percent} last read`
                        : weeklyDisplay.kind === "awaiting"
                          ? weeklyDisplay.lastPercent
                            ? `${weeklyDisplay.lastPercent} last read · Reset passed`
                            : "Awaiting weekly reading"
                          : "Unavailable"}
                  </span>
                  {weeklyDisplay.kind !== "awaiting" &&
                  weeklyDisplay.countdown !== "--" &&
                  weeklyDisplay.resetsAt ? (
                    <time
                      dateTime={weeklyDisplay.resetsAt}
                      title={weeklyDisplay.localReset ?? undefined}
                      class="tabular-nums text-ink-muted"
                    >
                      resets in {weeklyDisplay.countdown}
                      {weeklyDisplay.localReset ? (
                        <span class="sr-only"> ({weeklyDisplay.localReset})</span>
                      ) : null}
                    </time>
                  ) : weeklyDisplay.kind === "awaiting" && weeklyDisplay.localReset ? (
                    <time dateTime={weeklyDisplay.pastResetAt} class="sr-only">
                      Reset passed {weeklyDisplay.localReset}
                    </time>
                  ) : null}
                </div>

                {weeklyDisplay.kind === "fresh" && account.weeklyReadAt ? (
                  <time dateTime={account.weeklyReadAt} class="block text-[11px] text-brand">
                    Fresh · {formatLocalReset(account.weeklyReadAt)}
                  </time>
                ) : null}
                {(weeklyDisplay.kind === "history" || weeklyDisplay.kind === "awaiting") &&
                weeklyDisplay.updatedAt &&
                weeklyDisplay.lastReadAge ? (
                  <time
                    dateTime={weeklyDisplay.updatedAt}
                    title={formatLocalReset(weeklyDisplay.updatedAt) ?? undefined}
                    class="block tabular-nums text-[11px] text-ink-muted"
                  >
                    Last read {weeklyDisplay.lastReadAge} ago
                  </time>
                ) : null}

                <div class="h-1.5 overflow-hidden rounded-full bg-surface-muted" aria-hidden="true">
                  {weeklyDisplay.kind !== "unavailable" ? (
                    <div
                      class={`h-full rounded-full ${
                        weeklyDisplay.kind === "fresh"
                          ? barFillClass(weeklyDisplay.remaining)
                          : "bg-ink-muted/60"
                      }`}
                      style={{
                        width:
                          weeklyDisplay.kind === "awaiting"
                            ? (weeklyDisplay.lastPercent ?? "0%")
                            : weeklyDisplay.percent,
                      }}
                    />
                  ) : null}
                </div>
              </div>
            </>
          );
        })()}
      </div>

      {/* One primary action */}
      {primaryAction ? <div class="mt-2.5">{primaryAction}</div> : null}

      {/* Expanded details */}
      {expanded ? (
        <div id={detailsId} class="mt-3 space-y-2.5 border-t border-line/70 pt-2.5 text-[12px]">
          <p class="[overflow-wrap:anywhere] text-[11px] font-medium text-ink-muted">
            {providerName}
            {name !== account.label ? ` · ${account.label}` : ""}
          </p>

          {account.customNote || account.excludedFromAutoBoop ? (
            <div class="flex flex-wrap items-center gap-1.5">
              {account.customNote ? (
                <span class="inline-flex max-w-full items-center gap-1 rounded-full bg-surface-muted px-2 py-0.5 text-[12px] text-ink">
                  <Tag size={11} class="shrink-0 text-ink-muted" aria-hidden="true" />
                  <span class="[overflow-wrap:anywhere]">{account.customNote}</span>
                </span>
              ) : null}
              {account.excludedFromAutoBoop ? (
                <span class="inline-flex items-center gap-1 rounded-full bg-surface-muted px-2 py-0.5 text-[11px] text-ink-muted">
                  <BellOff size={11} class="shrink-0" aria-hidden="true" />
                  <span>Excluded from Auto-Boop</span>
                </span>
              ) : null}
            </div>
          ) : null}

          {metricsUnavailable ? (
            <div class="flex items-start gap-1.5 rounded-[10px] bg-danger-soft px-2.5 py-2 text-[12px] text-danger">
              <AlertTriangle size={13} class="mt-0.5 shrink-0" aria-hidden="true" />
              <span class="min-w-0 flex-1 break-words">{unavailableMessage}</span>
            </div>
          ) : null}

          {!metricsUnavailable && (account.needsCheck || account.status === "needs_check") ? (
            <div class="flex items-start gap-1.5 rounded-[10px] bg-warn-soft px-2.5 py-2 text-[12px] text-warn">
              <AlertTriangle size={13} class="mt-0.5 shrink-0" aria-hidden="true" />
              <span class="min-w-0 flex-1 break-words">
                Still idle after cooldown. Force Retry to bypass guards.
              </span>
            </div>
          ) : null}

          {cooldownLeftMs > 0 ? (
            <div class="flex items-center gap-1.5 text-[12px] text-ink-muted">
              <Clock size={12} class="shrink-0" aria-hidden="true" />
              <span class="tabular-nums">Cooldown {formatRemainingMs(cooldownLeftMs)}</span>
            </div>
          ) : null}

          {/* Force confirmation guard */}
          {confirmingForce ? (
            <div class="space-y-2 rounded-[10px] bg-warn-soft px-2.5 py-2 text-[12px] text-warn">
              <p class="font-medium">
                {cooldownLeftMs > 0
                  ? `Bypass ${formatRemainingMs(cooldownLeftMs)} cooldown and force boop?`
                  : "Bypass guards and force boop this account?"}
              </p>
              <div class="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmingForce(false)}
                  class="boop-press rounded-[10px] border border-line bg-surface-card px-2.5 py-1 text-[12px] font-medium text-ink"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isBooping}
                  onClick={confirmForceBoop}
                  class="boop-press rounded-[10px] bg-warn px-2.5 py-1 text-[12px] font-semibold text-surface-card disabled:opacity-60"
                >
                  Confirm Force
                </button>
              </div>
            </div>
          ) : null}

          {/* Metadata toggles & secondary actions */}
          <div class="flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-2.5">
            <button
              type="button"
              disabled={isSavingMeta}
              aria-pressed={account.isShared}
              aria-label={
                account.isShared ? "Unmark shared priority" : "Mark as shared use-first account"
              }
              onClick={() => onUpdateMeta(key, { isShared: !account.isShared })}
              class={`boop-press inline-flex min-h-[30px] items-center gap-1 rounded-[10px] border px-2.5 text-[12px] font-medium ${
                account.isShared
                  ? "border-brand/40 bg-brand-soft text-brand"
                  : "border-line bg-surface-muted text-ink-muted hover:text-ink"
              }`}
            >
              <Users size={12} aria-hidden="true" />
              <span>Shared</span>
            </button>

            <button
              type="button"
              aria-expanded={editingMeta}
              aria-label={`Edit note and exclusion for ${name}`}
              onClick={openEditor}
              class={`boop-press inline-flex min-h-[30px] items-center gap-1 rounded-[10px] border px-2.5 text-[12px] font-medium ${
                editingMeta
                  ? "border-brand/40 bg-brand-soft text-brand"
                  : "border-line bg-surface-muted text-ink-muted hover:text-ink"
              }`}
            >
              <Pencil size={12} aria-hidden="true" />
              <span>Note</span>
            </button>

            {preferBoopPrimary && !account.isActiveInOrca ? (
              <button
                type="button"
                disabled={isSwitching}
                onClick={() => onSwitch(key)}
                class="boop-press inline-flex min-h-[34px] items-center gap-1 rounded-[10px] border border-brand/35 bg-brand-soft px-2.5 text-[12px] font-semibold text-brand hover:border-brand/60 disabled:opacity-60"
              >
                <span>{isSwitching ? "Switching…" : justSwitched ? "Active" : "Switch 🐋"}</span>
              </button>
            ) : null}

            {!preferBoopPrimary && !switchToRefresh ? (
              <button
                type="button"
                disabled={isBooping}
                onClick={() => setConfirmingForce(true)}
                class="boop-press inline-flex min-h-[30px] items-center gap-1 rounded-[10px] border border-warn/35 bg-warn-soft px-2.5 text-[12px] font-medium text-warn disabled:opacity-60"
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>Force Boop</span>
              </button>
            ) : null}
          </div>

          <label class="flex items-center gap-2 text-[12px] text-ink">
            <input
              type="checkbox"
              disabled={isSavingMeta}
              checked={account.excludedFromAutoBoop}
              onChange={(e) =>
                onUpdateMeta(key, {
                  excludedFromAutoBoop: (e.currentTarget as HTMLInputElement).checked,
                })
              }
              class="size-4 rounded border-line accent-brand"
            />
            <span>Exclude from Auto-Boop</span>
          </label>

          {editingMeta ? (
            <div class="space-y-2 border-t border-line/70 pt-2.5">
              <div>
                <label
                  htmlFor={noteInputId}
                  class="mb-1 block text-[12px] font-medium text-ink-muted"
                >
                  Custom note
                </label>
                <input
                  id={noteInputId}
                  type="text"
                  maxLength={48}
                  value={noteDraft}
                  placeholder="e.g. Team Alpha, Personal"
                  onInput={(e) => setNoteDraft((e.currentTarget as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveMeta();
                    if (e.key === "Escape") setEditingMeta(false);
                  }}
                  class="w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-muted/70"
                />
              </div>

              <div class="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => setEditingMeta(false)}
                  class="boop-press rounded-[10px] border border-line bg-surface-muted px-2.5 py-1 text-[12px] font-medium text-ink-muted hover:text-ink"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSavingMeta}
                  onClick={saveMeta}
                  class="boop-press rounded-[10px] bg-brand px-2.5 py-1 text-[12px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-60"
                >
                  Save
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
