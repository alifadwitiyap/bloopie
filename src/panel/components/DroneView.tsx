import { ChevronRight } from "lucide-preact";
import { accountKey } from "../../shared/protocol";
import { accountDisplayName, formatPercent, providerDisplayName } from "../format";
import { ProviderIcon, resolveFiveHourDisplay, resolveWeeklyDisplay } from "./AccountRow";
import type { HeroEntry } from "./HeroCard";

export interface DroneViewProps {
  heroes: HeroEntry[];
  now: number;
  refreshing: boolean;
  onProvider: (provider: string) => void;
}

function getReadinessCopy(
  entry: HeroEntry,
  refreshing: boolean,
): { label: string; tone: "brand" | "gold" | "muted"; title?: string } {
  if (refreshing) {
    return { label: "Refreshing...", tone: "muted" };
  }
  const activeKey = entry.active ? accountKey(entry.active) : null;
  const kingKey = entry.king ? accountKey(entry.king) : null;
  if (activeKey && kingKey && activeKey === kingKey) {
    return { label: "Riding Orca King", tone: "brand" };
  }
  if (entry.king) {
    const kingName = accountDisplayName(entry.king);
    return {
      label: "Better King",
      tone: "gold",
      title: `Orca King: ${kingName}`,
    };
  }
  return { label: "No eligible pick", tone: "muted" };
}

export function DroneView({ heroes, now, refreshing, onProvider }: DroneViewProps) {
  if (heroes.length === 0) return null;

  return (
    <section aria-label="Drone View" class="flex flex-col gap-[10px]">
      {heroes.map((entry) => {
        const providerName = providerDisplayName(entry.provider);
        const headingId = `drone-provider-${entry.provider}`;
        const active = entry.active;
        const activeName = active ? accountDisplayName(active) : null;
        const unreadable = active && (active.status === "unreadable" || Boolean(active.readError));
        const five = active ? resolveFiveHourDisplay(active, now) : null;
        const weekly = active ? resolveWeeklyDisplay(active, now, !unreadable) : null;

        const readiness = getReadinessCopy(entry, refreshing);
        const nextName = entry.next ? accountDisplayName(entry.next) : null;
        const nextIsIdle = !refreshing && entry.next?.status === "idle";

        return (
          <button
            key={entry.provider}
            type="button"
            aria-labelledby={headingId}
            onClick={() => onProvider(entry.provider)}
            class="boop-press flex w-full min-w-0 flex-col gap-[4px] rounded-[16px] border border-line bg-surface-card px-[11px] py-[9px] text-left hover:border-brand/60 focus-visible:border-brand"
          >
            <span class="flex w-full min-w-0 items-center gap-[8px]">
              <span class="shrink-0">
                <ProviderIcon provider={entry.provider} />
              </span>
              <span
                id={headingId}
                class="min-w-0 flex-1 truncate text-[13px] font-semibold leading-[1.25] text-ink"
              >
                {providerName}
              </span>
              <ChevronRight size={14} class="shrink-0 text-ink-muted" aria-hidden="true" />
            </span>

            <span class="flex w-full min-w-0 items-baseline justify-between gap-[6px] text-[12px] leading-[1.25]">
              <span class="shrink-0 font-normal text-ink-muted">Swimming Now</span>
              {activeName ? (
                <span class="min-w-0 truncate text-right font-medium text-ink" title={activeName}>
                  {activeName}
                </span>
              ) : (
                <span class="min-w-0 truncate text-right font-normal text-ink-muted">
                  No active account
                </span>
              )}
            </span>

            {five && weekly ? (
              <span class="grid w-full min-w-0 grid-cols-[46px_minmax(0,1fr)_auto] items-baseline gap-x-[6px] gap-y-[2px] border-t border-line/70 pt-[4px] text-[12px] leading-[1.25]">
                <span class="font-normal text-ink-muted">5h</span>
                {five.remaining !== null ? (
                  <>
                    <span class="truncate tabular-nums font-semibold text-ink">
                      {formatPercent(five.remaining)}
                      {five.historical || five.expired ? " last read" : ""}
                    </span>
                    <span class="shrink-0 tabular-nums font-normal text-ink-muted">
                      {five.expired
                        ? "Reset passed"
                        : five.countdown !== "--"
                          ? five.countdown
                          : ""}
                    </span>
                  </>
                ) : (
                  <>
                    <span class="truncate font-normal text-ink-muted">
                      {five.expired ? "Reset passed" : unreadable ? "Read error" : "Unavailable"}
                    </span>
                    <span />
                  </>
                )}

                {weekly.kind === "fresh" || weekly.kind === "history" ? (
                  <>
                    <span class="font-normal text-ink-muted">Weekly</span>
                    <span class="truncate tabular-nums font-semibold text-ink">
                      {weekly.percent}
                      {weekly.kind === "history" ? " last read" : ""}
                    </span>
                    <span class="shrink-0 tabular-nums font-normal text-ink-muted">
                      {weekly.countdown !== "--" ? weekly.countdown : ""}
                    </span>
                  </>
                ) : weekly.kind === "awaiting" && weekly.lastPercent ? (
                  <>
                    <span class="font-normal text-ink-muted">Weekly</span>
                    <span class="truncate tabular-nums font-semibold text-ink">
                      {weekly.lastPercent} last read
                    </span>
                    <span class="shrink-0 text-ink-muted">Reset passed</span>
                  </>
                ) : (
                  <span class="col-span-3 truncate font-normal text-ink-muted">
                    {weekly.kind === "awaiting" ? "Weekly reset passed" : "Weekly unverified"}
                  </span>
                )}
              </span>
            ) : null}

            <span class="flex w-full min-w-0 items-center justify-between gap-[6px] border-t border-line/70 pt-[4px] text-[12px] leading-[1.25]">
              <span
                class={`inline-flex min-w-0 items-center gap-[4px] truncate ${
                  readiness.tone === "brand"
                    ? "font-medium text-brand"
                    : readiness.tone === "gold"
                      ? "font-medium text-gold"
                      : "font-normal text-ink-muted"
                }`}
                title={readiness.title}
              >
                {readiness.tone === "gold" ? (
                  <span aria-hidden="true" class="h-[6px] w-[6px] shrink-0 rounded-full bg-gold" />
                ) : null}
                <span class="truncate">{readiness.label}</span>
              </span>
              <span class="shrink-0 whitespace-nowrap tabular-nums font-normal text-ink-muted">
                {entry.readyCount} ready · {entry.sleepyCount} sleepy
              </span>
            </span>

            <span class="flex w-full min-w-0 items-baseline justify-between gap-[6px] text-[12px] leading-[1.25]">
              <span class="shrink-0 font-normal text-ink-muted">Next Dive #2</span>
              {nextName ? (
                <span
                  class="min-w-0 truncate text-right font-normal text-ink"
                  title={nextIsIdle ? `${nextName} · Manual backup` : nextName}
                >
                  {nextName}
                </span>
              ) : (
                <span class="min-w-0 truncate text-right font-normal text-ink-muted">
                  No backup pick
                </span>
              )}
            </span>

            {nextIsIdle ? (
              <span class="block w-full min-w-0 truncate text-right text-[12px] font-normal leading-[1.2] text-ink-muted">
                Manual backup
              </span>
            ) : null}
          </button>
        );
      })}
    </section>
  );
}
