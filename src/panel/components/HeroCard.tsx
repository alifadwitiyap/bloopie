import { Check } from "lucide-preact";
import { accountKey, type Ranked } from "../../shared/protocol";
import { accountDisplayName, formatPercent, providerDisplayName } from "../format";
import {
  formatLocalReset,
  ProviderIcon,
  resolveFiveHourTimerLabel,
  resolveWeeklyDisplay,
} from "./AccountRow";

export interface HeroEntry {
  provider: string;
  active?: Ranked;
  king?: Ranked;
  next?: Ranked;
  readyCount: number;
  sleepyCount: number;
}

export interface ProviderTabsProps {
  heroes: HeroEntry[];
  providerFilter: string;
  onProvider: (provider: string) => void;
  refreshing: boolean;
}

export function ProviderTabs({
  heroes,
  providerFilter,
  onProvider,
  refreshing,
}: ProviderTabsProps) {
  if (heroes.length === 0) return null;

  const isAllView = providerFilter === "";

  return (
    <fieldset
      aria-label="Filter by provider"
      class="m-0 flex flex-wrap items-center gap-[6px] border-0 p-0"
    >
      <button
        type="button"
        aria-pressed={isAllView}
        onClick={() => onProvider("")}
        class={`boop-press inline-flex min-h-[34px] items-center rounded-full border px-[11px] text-[12px] font-semibold ${
          isAllView
            ? "border-brand bg-brand-soft text-brand"
            : "border-line bg-surface-card text-ink-muted hover:text-ink"
        }`}
      >
        All
      </button>

      {heroes.map((entry) => {
        const selected = !isAllView && entry.provider === providerFilter;
        const hasBetterPick = Boolean(
          !refreshing &&
            entry.king &&
            (!entry.active || accountKey(entry.king) !== accountKey(entry.active)),
        );
        const label = providerDisplayName(entry.provider);
        return (
          <button
            key={entry.provider}
            type="button"
            aria-pressed={selected}
            aria-label={`${label}${hasBetterPick ? " (better pick available)" : ""}`}
            title={hasBetterPick ? `${label}: better pick available` : label}
            onClick={() => onProvider(selected ? "" : entry.provider)}
            class={`boop-press relative inline-flex h-[36px] min-w-[36px] items-center justify-center rounded-full border px-[8px] ${
              selected
                ? "border-brand bg-brand-soft"
                : "border-line bg-surface-card hover:border-brand/50"
            }`}
          >
            <ProviderIcon provider={entry.provider} />
            {hasBetterPick ? (
              <span
                aria-hidden="true"
                class="absolute right-[2px] top-[2px] h-[7px] w-[7px] rounded-full bg-gold"
              />
            ) : null}
          </button>
        );
      })}
    </fieldset>
  );
}

export interface HeroCardProps {
  current: HeroEntry;
  now: number;
  busyAction: string | null;
  doneAction: string | null;
  onSwitch: (key: string) => void;
  refreshing: boolean;
}

function HeroQuotaWindows({ account, now }: { account: Ranked; now: number }) {
  const hasReadError = Boolean(account.readError) || account.status === "unreadable";
  const fiveResetTs = account.fiveHourResetsAt ? Date.parse(account.fiveHourResetsAt) : Number.NaN;
  const fiveResetExpired = Number.isFinite(fiveResetTs) && fiveResetTs <= now;
  const weeklyResetTs = account.weeklyResetsAt ? Date.parse(account.weeklyResetsAt) : Number.NaN;
  const weeklyResetExpired = Number.isFinite(weeklyResetTs) && weeklyResetTs <= now;
  const weeklyOpenAfterSessionReset =
    (!account.readError || account.readError === "Quota window expired") && weeklyResetTs > now;

  const fiveMayShowFresh = !hasReadError && !fiveResetExpired;
  const weeklyMayShowFresh = (!hasReadError && !weeklyResetExpired) || weeklyOpenAfterSessionReset;

  const fivePercent = formatPercent(fiveMayShowFresh ? account.fiveHourRemainingPercent : null);
  const fiveTimer = resolveFiveHourTimerLabel(account, now, fiveMayShowFresh);

  const weeklyDisplay = resolveWeeklyDisplay(account, now, weeklyMayShowFresh);

  return (
    <div class="mt-[6px] space-y-[4px] text-[12px] leading-[1.3]">
      <div class="flex items-baseline justify-between gap-x-[8px]">
        <span class="min-w-0 tabular-nums text-ink">
          <span class="font-medium text-ink-muted">5h</span>{" "}
          {fivePercent === "--" ? (
            <span class="text-ink-muted">unavailable</span>
          ) : (
            <span class="font-semibold">{fivePercent} left</span>
          )}
        </span>
        {fiveTimer?.kind === "countdown" && account.fiveHourResetsAt ? (
          <time
            dateTime={account.fiveHourResetsAt}
            title={formatLocalReset(account.fiveHourResetsAt) ?? undefined}
            class="shrink-0 tabular-nums text-ink-muted"
          >
            {fiveTimer.text}
          </time>
        ) : fiveTimer?.kind === "idle" ? (
          <span class="shrink-0 text-ink-muted">{fiveTimer.text}</span>
        ) : null}
      </div>

      <div class="flex items-baseline justify-between gap-x-[8px]">
        <span
          class="min-w-0 tabular-nums text-ink"
          title={
            weeklyDisplay.kind === "awaiting" && weeklyDisplay.localReset
              ? `Reset passed: ${weeklyDisplay.localReset}`
              : undefined
          }
        >
          <span class="font-medium text-ink-muted">Weekly</span>{" "}
          {weeklyDisplay.kind === "fresh" ? (
            <span class="font-semibold">{weeklyDisplay.percent} left</span>
          ) : weeklyDisplay.kind === "history" ? (
            <span class="text-ink-muted">{weeklyDisplay.percent}</span>
          ) : weeklyDisplay.kind === "awaiting" ? (
            <span class="text-ink-muted">Awaiting weekly reading</span>
          ) : (
            <span class="text-ink-muted">
              {account.weeklyRemainingPercent === null ? "unverified" : "unavailable"}
            </span>
          )}
        </span>
        {weeklyDisplay.kind !== "awaiting" &&
        weeklyDisplay.countdown !== "--" &&
        weeklyDisplay.resetsAt ? (
          <time
            dateTime={weeklyDisplay.resetsAt}
            title={weeklyDisplay.localReset ?? undefined}
            class="shrink-0 tabular-nums text-ink-muted"
          >
            resets in {weeklyDisplay.countdown}
          </time>
        ) : null}
      </div>
      {weeklyDisplay.kind === "history" ? (
        <time
          dateTime={weeklyDisplay.updatedAt}
          class="block text-[11px] tabular-nums text-ink-muted"
        >
          Last read{weeklyDisplay.lastReadAge ? ` ${weeklyDisplay.lastReadAge} ago` : ""}
        </time>
      ) : null}
    </div>
  );
}

export function HeroCard({
  current,
  now,
  busyAction,
  doneAction,
  onSwitch,
  refreshing,
}: HeroCardProps) {
  const providerName = providerDisplayName(current.provider);

  const activeKey = current.active ? accountKey(current.active) : null;
  const kingKey = current.king ? accountKey(current.king) : null;
  const activeWins = Boolean(activeKey && kingKey && activeKey === kingKey);
  const switchActionId = kingKey ? `switch:${kingKey}` : null;
  const isSwitching = Boolean(switchActionId && busyAction === switchActionId);
  const justSwitched = Boolean(switchActionId && doneAction === switchActionId);

  const activeName = current.active ? accountDisplayName(current.active) : null;
  const kingName = current.king ? accountDisplayName(current.king) : null;
  const nextName = current.next ? accountDisplayName(current.next) : null;
  const nextKey = current.next ? accountKey(current.next) : null;
  const nextIsDistinct = Boolean(nextKey && nextKey !== activeKey && nextKey !== kingKey);

  return (
    <section
      aria-label="Orca King recommendations"
      class="rounded-[16px] border border-line bg-surface-card p-[14px]"
    >
      <div class="flex min-w-0 items-center gap-[10px]">
        <div class="shrink-0">
          <ProviderIcon provider={current.provider} />
        </div>
        <h2 class="min-w-0 [overflow-wrap:anywhere] text-[16px] font-semibold leading-[1.2] tracking-tight text-ink">
          {providerName}
        </h2>
      </div>

      <dl class="mt-[12px] divide-y divide-line border-t border-line">
        <div class="py-[10px]">
          <dt class="text-[12px] font-medium text-ink-muted">Swimming Now 🐋</dt>
          <dd class="mt-[3px] min-w-0">
            {current.active && activeName ? (
              <>
                <div class="truncate text-[13px] font-medium text-ink" title={activeName}>
                  {activeName}
                </div>
                {refreshing ? (
                  <div class="mt-[4px] text-[12px] text-ink-muted">Refreshing... 🫧</div>
                ) : (
                  <HeroQuotaWindows account={current.active} now={now} />
                )}
              </>
            ) : (
              <span class="text-[13px] text-ink-muted">None active in Orca</span>
            )}
          </dd>
        </div>

        <div class="border-l-[3px] border-l-gold py-[12px] pl-[10px]">
          <dt class="text-[12px] font-semibold text-gold">Orca King 👑</dt>
          <dd class="mt-[3px] min-w-0">
            {refreshing ? (
              <span class="text-[13px] font-medium text-ink-muted">Refreshing... 🫧</span>
            ) : current.king && kingName ? (
              <>
                <div class="truncate text-[17px] font-bold leading-[1.2] text-ink" title={kingName}>
                  {kingName}
                </div>
                {activeWins ? (
                  <div class="mt-[4px] text-[12px] text-ink-muted">Same as active</div>
                ) : (
                  <HeroQuotaWindows account={current.king} now={now} />
                )}
              </>
            ) : (
              <span class="text-[13px] text-ink-muted">No eligible pick right now</span>
            )}
          </dd>
        </div>

        {current.next || !refreshing ? (
          <div class="py-[10px]">
            <dt class="text-[12px] font-medium text-ink-muted">Next Dive #2 🌊</dt>
            <dd
              class="mt-[2px] truncate text-[13px] font-medium text-ink"
              title={refreshing || !nextName ? undefined : nextName}
            >
              {refreshing ? "Refreshing... 🫧" : (nextName ?? "No backup pick")}
            </dd>
            {!refreshing && current.next ? (
              <dd class="min-w-0">
                {current.next.status === "idle" ? (
                  <div class="mt-[3px] text-[12px] text-ink-muted">Manual backup</div>
                ) : null}
                {nextIsDistinct ? <HeroQuotaWindows account={current.next} now={now} /> : null}
              </dd>
            ) : null}
          </div>
        ) : null}
      </dl>

      {!refreshing && current.king ? (
        <div class="mt-[6px]">
          {activeWins ? (
            <p class="rounded-[10px] bg-brand-soft px-[12px] py-[9px] text-center text-[13px] font-semibold text-brand">
              👑 You&apos;re riding the Orca King!
            </p>
          ) : kingKey ? (
            <button
              type="button"
              disabled={isSwitching}
              onClick={() => onSwitch(kingKey)}
              class="boop-press flex min-h-[38px] w-full items-center justify-center gap-[6px] rounded-[10px] bg-brand px-[12px] py-[9px] text-[13px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-60"
            >
              {justSwitched ? <Check size={14} aria-hidden="true" /> : null}
              <span>
                {isSwitching ? "Switching…" : justSwitched ? "Switched!" : "Switch to Orca King ⚡"}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
