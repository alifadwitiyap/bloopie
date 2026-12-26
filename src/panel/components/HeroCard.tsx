import { Check } from "lucide-preact";
import { accountKey, type Ranked } from "../../shared/protocol";
import { accountDisplayName, providerDisplayName } from "../format";
import { ProviderIcon, resolveFiveHourDisplay, resolveWeeklyDisplay } from "./AccountRow";

export interface HeroEntry {
  provider: string;
  active?: Ranked;
  king?: Ranked;
  next?: Ranked;
  readyCount: number;
  readyToUseCount: number;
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
  if (!heroes.length) return null;
  const all = providerFilter === "";
  const tabClass =
    "inline-flex min-h-[44px]! shrink-0 items-center justify-center gap-2 rounded-xl border px-2.5";
  const tabTone = (selected: boolean) =>
    selected
      ? "border-brand bg-brand-soft text-brand"
      : "border-line bg-surface-card text-ink-muted hover:border-brand/50 hover:text-ink";
  return (
    <fieldset aria-label="Filter by provider" class="m-0 min-w-0 border-0 p-0">
      <legend class="mb-1.5 px-0 text-[12px] font-semibold text-ink-muted">Ready to use</legend>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={all}
          onClick={() => onProvider("")}
          class={`${tabClass} min-w-[44px] text-[12px] font-semibold ${tabTone(all)}`}
        >
          All
        </button>
        {heroes.map((entry) => {
          const selected = entry.provider === providerFilter;
          const better = Boolean(
            !refreshing &&
              entry.king &&
              (!entry.active || accountKey(entry.king) !== accountKey(entry.active)),
          );
          const label = providerDisplayName(entry.provider);
          const readiness = `${label}: ${entry.readyToUseCount} ready to use`;
          return (
            <button
              key={entry.provider}
              type="button"
              aria-pressed={selected}
              aria-label={readiness + (better ? " (better pick available)" : "")}
              title={`${readiness} · Weekly and 5h quota above 20%`}
              onClick={() => onProvider(selected ? "" : entry.provider)}
              class={`${tabClass} ${tabTone(selected)}`}
            >
              <span
                aria-hidden="true"
                class="relative inline-flex size-5 shrink-0 items-center justify-center [&_img]:size-5 [&_svg]:size-5 [&>[role=img]]:size-5"
              >
                <ProviderIcon provider={entry.provider} />
                {better ? (
                  <span class="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-gold" />
                ) : null}
              </span>
              <span
                class={
                  "min-w-[22px] rounded-md px-1 py-0.5 text-center text-[13px] font-semibold tabular-nums " +
                  (entry.readyToUseCount > 0
                    ? "bg-brand-soft text-brand"
                    : "bg-surface text-ink-muted")
                }
              >
                {entry.readyToUseCount}
              </span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function Email({ account }: { account: Ranked }) {
  const email = account.email ?? accountDisplayName(account);
  const at = email.indexOf("@");
  const local = at > 0 ? email.slice(0, at) : email;
  const domain = at > 0 ? email.slice(at) : "";
  return (
    <div class="min-w-0 truncate text-[13px]" title={email}>
      <span class="font-semibold text-ink">{local}</span>
      {domain ? <span class="text-[11px] text-ink-muted">{domain}</span> : null}
    </div>
  );
}
function tone(value: number | null | undefined) {
  return value !== null && value !== undefined && value < 20
    ? "bg-danger"
    : value !== null && value !== undefined && value <= 50
      ? "bg-gold"
      : "bg-brand";
}
function Quota({ account, now }: { account: Ranked; now: number }) {
  const five = resolveFiveHourDisplay(account, now);
  const weeklyDisplay = resolveWeeklyDisplay(account, now, !account.readError);
  const row = (label: string, value: number | null, timer?: string, history?: string) => (
    <div class="space-y-[3px] text-[11px] tabular-nums">
      <div class="flex flex-wrap items-baseline justify-between gap-x-[5px]">
        <span class="text-ink-muted">{label}</span>
        {value !== null && (
          <b class="text-ink">{`${Math.round(value)}%${history ? "" : " left"}`}</b>
        )}
        {timer && <span class="text-ink-muted">{timer}</span>}
        {history && <span class="text-ink-muted">{history}</span>}
      </div>
      {value !== null && (
        <div class="h-[5px] overflow-hidden rounded-full bg-line">
          <div
            class={`h-full rounded-full ${tone(value)}`}
            style={{ width: `${Math.max(0, Math.min(100, value))}%` }}
          />
        </div>
      )}
    </div>
  );
  const weekly = weeklyDisplay.kind === "unavailable" ? null : weeklyDisplay.remaining;
  const countdown =
    "countdown" in weeklyDisplay && weeklyDisplay.countdown !== "--"
      ? `resets in ${weeklyDisplay.countdown}`
      : undefined;
  return (
    <div class="mt-[7px] space-y-[5px]">
      {row(
        "5h",
        five.remaining,
        five.timer,
        five.expired || five.historical ? "Last reading" : undefined,
      )}
      {row(
        weeklyDisplay.kind === "awaiting"
          ? "Weekly reset passed"
          : weekly === null
            ? "Weekly unverified"
            : "Weekly",
        weekly,
        countdown,
        weekly !== null && (weeklyDisplay.kind === "history" || weeklyDisplay.kind === "awaiting")
          ? weeklyDisplay.lastReadAge
            ? `Last read ${weeklyDisplay.lastReadAge} ago`
            : "Last reading"
          : undefined,
      )}
    </div>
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
export function HeroCard({
  current,
  now,
  busyAction,
  doneAction,
  onSwitch,
  refreshing,
}: HeroCardProps) {
  const active = current.active;
  const king = current.king;
  const activeKey = active ? accountKey(active) : null;
  const kingKey = king ? accountKey(king) : null;
  const optimal = Boolean(activeKey && kingKey && activeKey === kingKey);
  const action = kingKey ? `switch:${kingKey}` : null;
  const switching = action !== null && busyAction === action;
  const exhausted =
    !refreshing &&
    current.readyCount === 0 &&
    Boolean(active || king) &&
    [active, king].every((account) => !account || account.fiveHourRemainingPercent === 0);
  const noActive = !active && !!king;
  if (exhausted)
    return (
      <section
        aria-label="All Orcas Resting"
        class="rounded-[16px] border border-gold/50 bg-gold/10 p-[14px]"
      >
        <h2 class="text-[15px] font-semibold text-gold">All Orcas Resting</h2>
        <p class="mt-[5px] text-[12px] text-ink-muted">
          Next ready soon · {current.sleepyCount} sleepy account
          {current.sleepyCount === 1 ? "" : "s"}
        </p>
      </section>
    );
  return (
    <section
      aria-label="Orca King recommendations"
      class="rounded-[16px] border border-line bg-surface-card p-[12px]"
    >
      <div class="mb-[8px] flex items-center gap-[8px]">
        <ProviderIcon provider={current.provider} />
        <h2 class="min-w-0 truncate text-[15px] font-semibold text-ink">
          {providerDisplayName(current.provider)}
        </h2>
      </div>
      <div
        class={`rounded-[12px] border p-[10px] ${optimal ? "border-brand/60 bg-brand-soft/30" : "border-line bg-surface"}`}
      >
        <div class="flex items-center gap-[6px] text-[11px] font-semibold text-brand">
          <span class="h-[7px] w-[7px] rounded-full bg-brand" />
          {noActive ? "Not Swimming" : "Swimming Now"}
          {optimal ? (
            <span class="ml-auto rounded-full bg-gold/20 px-[6px] py-[2px] text-gold">
              👑 Orca King
            </span>
          ) : null}
        </div>
        {active ? (
          <>
            <Email account={active} />
            <Quota account={active} now={now} />
          </>
        ) : (
          <span class="text-[12px] text-ink-muted">No active account detected</span>
        )}
      </div>
      {king && !optimal ? (
        <div class="mt-[8px] rounded-[12px] border border-gold/60 border-l-[3px] bg-gold/10 p-[10px]">
          <div class="text-[11px] font-semibold text-gold">
            👑 Orca King{" "}
            <span class="ml-[4px] rounded-full bg-gold/15 px-[5px] py-[2px]">More quota</span>
          </div>
          <Email account={king} />
          <Quota account={king} now={now} />
          <button
            type="button"
            disabled={switching}
            onClick={() => kingKey && onSwitch(kingKey)}
            class="boop-press mt-[8px] flex min-h-[36px] w-full items-center justify-center gap-[5px] rounded-[9px] bg-brand px-[10px] text-[12px] font-semibold text-brand-fg disabled:opacity-60"
          >
            {doneAction === action ? <Check size={14} aria-hidden="true" /> : null}
            {switching
              ? "Switching…"
              : doneAction === action
                ? "Switched!"
                : noActive
                  ? "Start Swimming →"
                  : "Switch to Orca King →"}
          </button>
        </div>
      ) : null}
      {optimal && current.next && accountKey(current.next) !== activeKey ? (
        <div class="mt-[8px] rounded-[10px] border border-line bg-surface px-[10px] py-[8px]">
          <div class="flex items-center justify-between gap-[6px] text-[11px] font-semibold text-ink-muted">
            <span>{current.next.status === "idle" ? "Manual backup" : "Next Dive #2 🌊"}</span>
            <button
              type="button"
              onClick={() => current.next && onSwitch(accountKey(current.next))}
              class="boop-press rounded-full border border-line px-[8px] py-[3px] text-[10px] text-ink"
            >
              Switch
            </button>
          </div>
          <Email account={current.next} />
          <Quota account={current.next} now={now} />
        </div>
      ) : optimal ? (
        <p class="mt-[8px] text-[11px] text-ink-muted">No backup pick</p>
      ) : null}
    </section>
  );
}
