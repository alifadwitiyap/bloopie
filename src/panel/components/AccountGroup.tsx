import { ChevronDown, ChevronRight } from "lucide-preact";
import { useState } from "preact/hooks";
import { type AccountMeta, accountKey, type Group } from "../../shared/protocol";
import { translateGroupLabel } from "../format";
import { AccountRow } from "./AccountRow";

export interface AccountGroupProps {
  group: Group;
  ranks: ReadonlyMap<string, number>;
  now: number;
  busyAction: string | null;
  doneAction: string | null;
  onBoop: (key: string, force?: boolean) => void;
  onSwitch: (key: string) => void;
  onUpdateMeta: (key: string, patch: Partial<AccountMeta>) => void;
  refreshing: boolean;
}

export function AccountGroup({
  group,
  ranks,
  now,
  busyAction,
  doneAction,
  onBoop,
  onSwitch,
  onUpdateMeta,
  refreshing,
}: AccountGroupProps) {
  const [open, setOpen] = useState(!group.defaultCollapsed);
  const label = translateGroupLabel(group.label);
  const idleCount = group.accounts.filter((acc) => acc.status === "idle").length;

  return (
    <section class="flex flex-col gap-[10px]">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        class="boop-press flex min-h-[36px] w-full items-start justify-between gap-2 rounded-[10px] bg-surface-muted px-2.5 py-2 text-left"
      >
        <div class="flex min-w-0 flex-1 items-start gap-1.5">
          {open ? (
            <ChevronDown size={14} class="mt-0.5 shrink-0 text-ink-muted" aria-hidden="true" />
          ) : (
            <ChevronRight size={14} class="mt-0.5 shrink-0 text-ink-muted" aria-hidden="true" />
          )}
          <span class="min-w-0 flex-1 [overflow-wrap:anywhere] text-[12px] font-semibold leading-snug text-ink">
            {label}
          </span>
        </div>
        <div class="flex shrink-0 flex-wrap items-center justify-end gap-1">
          <span class="tabular-nums rounded-full bg-surface-card px-2 py-0.5 text-[12px] font-medium leading-none text-ink-muted">
            {group.accounts.length}
          </span>
          {idleCount > 0 ? (
            <span class="tabular-nums rounded-full bg-brand-soft px-2 py-0.5 text-[12px] font-medium leading-none text-brand">
              {idleCount} idle
            </span>
          ) : null}
        </div>
      </button>

      {open ? (
        <div class="flex flex-col gap-[12px]">
          {group.accounts.map((account) => {
            const key = accountKey(account);
            return (
              <AccountRow
                key={`${group.label}:${key}`}
                account={account}
                rank={ranks.get(key)}
                now={now}
                busyAction={busyAction}
                doneAction={doneAction}
                onBoop={onBoop}
                onSwitch={onSwitch}
                onUpdateMeta={onUpdateMeta}
                refreshing={refreshing}
              />
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
