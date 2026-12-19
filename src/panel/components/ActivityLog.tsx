import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-preact";
import { useState } from "preact/hooks";
import type { Activity } from "../../shared/protocol";
import { formatClockTime } from "../format";

interface ActivityLogProps {
  entries: Activity[];
}

export function ActivityLog({ entries }: ActivityLogProps) {
  const [open, setOpen] = useState(false);
  const visible = entries.slice(0, 20);
  const seenKeys = new Map<string, number>();
  const keyed = visible.map((item) => {
    const base = `${item.at}-${item.level}-${item.message}`;
    const count = (seenKeys.get(base) ?? 0) + 1;
    seenKeys.set(base, count);
    return { item, key: count === 1 ? base : `${base}#${count}` };
  });
  const hasError = visible.some((item) => item.level === "error");
  const hasWarn = !hasError && visible.some((item) => item.level === "warning");

  return (
    <section
      aria-label="Splash Log"
      class="overflow-hidden rounded-[16px] border border-line bg-surface-card"
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        class="boop-press flex min-h-[40px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-surface-muted/60"
      >
        <div class="flex min-w-0 items-center gap-1.5">
          {open ? (
            <ChevronDown size={15} class="shrink-0 text-ink-muted" aria-hidden="true" />
          ) : (
            <ChevronRight size={15} class="shrink-0 text-ink-muted" aria-hidden="true" />
          )}
          <span class="text-[13px] font-semibold text-ink">Splash Log 🌊</span>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          {hasError ? (
            <span
              class="size-2 shrink-0 rounded-full bg-danger"
              title="Contains error events"
              role="img"
              aria-label="Contains errors"
            />
          ) : hasWarn ? (
            <span
              class="size-2 shrink-0 rounded-full bg-warn"
              title="Contains warning events"
              role="img"
              aria-label="Contains warnings"
            />
          ) : null}
          <span class="tabular-nums shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[12px] font-medium leading-none text-ink-muted">
            {visible.length}
          </span>
        </div>
      </button>

      {open ? (
        <div class="border-t border-line/70">
          {visible.length === 0 ? (
            <p class="px-3.5 py-3 text-[12px] text-ink-muted">No recent boop or switch events.</p>
          ) : (
            <ul class="boop-scroll max-h-48 divide-y divide-line/60 overflow-y-auto">
              {keyed.map(({ item, key }) => (
                <li key={key} class="flex items-start gap-2 px-3.5 py-2 text-[12px] leading-snug">
                  <span class="tabular-nums shrink-0 pt-0.5 font-mono text-[11px] text-ink-muted">
                    {formatClockTime(item.at)}
                  </span>
                  <span class="min-w-0 flex-1 [overflow-wrap:anywhere] text-ink">
                    {item.level !== "info" ? (
                      <AlertTriangle
                        size={12}
                        aria-hidden="true"
                        class={`mr-1 inline-block align-[-1px] ${
                          item.level === "error" ? "text-danger" : "text-warn"
                        }`}
                      />
                    ) : null}
                    {item.message}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
