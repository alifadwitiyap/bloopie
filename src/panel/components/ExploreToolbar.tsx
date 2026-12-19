import { RotateCcw, Search, SlidersHorizontal, X } from "lucide-preact";
import { useState } from "preact/hooks";
import { sorts, type ViewState } from "../../shared/protocol";
import { providerDisplayName } from "../format";

export interface ExploreToolbarProps {
  view: ViewState;
  providers: string[];
  providerFilter: string;
  onChange: (next: ViewState, immediate?: boolean) => void;
  onReset: () => void;
}

const GROUP_OPTIONS: readonly { value: ViewState["groupBy"]; label: string }[] = [
  { value: "none", label: "None" },
  { value: "provider", label: "Provider" },
  { value: "tier", label: "Tier" },
  { value: "ownership", label: "Owner" },
];

const SORT_LABELS: Record<(typeof sorts)[number], string> = {
  priority: "Priority",
  fiveHour: "5h Reset",
  weekly: "Weekly",
  effective: "Effective",
};

const STATUS_LABELS: Record<ViewState["statuses"][number], string> = {
  idle: "Sleepy",
  urgent: "Urgent Reset",
  shared: "Shared",
  "weekly-low": "Weekly Low",
  active: "Active",
  needs_check: "Needs Check",
  limit: "Running Dry",
};

export function ExploreToolbar({
  view,
  providers,
  providerFilter,
  onChange,
  onReset,
}: ExploreToolbarProps) {
  const [filtersOpen, setFiltersOpen] = useState(false);

  const hasNonDefaultControls =
    providerFilter !== "" ||
    view.groupBy !== "none" ||
    view.sortBy !== "priority" ||
    view.statuses.length > 0;
  const activeCount =
    (providerFilter !== "" ? 1 : 0) +
    (view.groupBy !== "none" ? 1 : 0) +
    (view.sortBy !== "priority" ? 1 : 0) +
    view.statuses.length;
  const hasAnyFilter = hasNonDefaultControls || view.search.trim().length > 0;

  const setProvider = (provider: string) => {
    onChange({ ...view, model: "", providers: provider ? [provider] : [] }, true);
  };

  const removeStatus = (status: ViewState["statuses"][number]) => {
    onChange(
      { ...view, model: "", statuses: view.statuses.filter((item) => item !== status) },
      true,
    );
  };

  return (
    <section aria-label="Search and filter accounts" class="space-y-[8px]">
      <div class="flex items-center gap-[8px]">
        <div class="relative min-w-0 flex-1">
          <Search
            size={13}
            aria-hidden="true"
            class="pointer-events-none absolute left-[8px] top-1/2 -translate-y-1/2 text-ink-muted"
          />
          <input
            type="text"
            value={view.search}
            aria-label="Search accounts"
            placeholder="Find an orca, email, or note..."
            onInput={(e) =>
              onChange(
                { ...view, model: "", search: (e.currentTarget as HTMLInputElement).value },
                false,
              )
            }
            class={`h-[36px] w-full rounded-[10px] border border-line bg-surface-card pl-[28px] text-[13px] text-ink placeholder:text-[12px] placeholder:text-ink-muted focus:border-brand ${
              view.search ? "pr-[30px]" : "pr-[4px]"
            }`}
          />
          {view.search ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onChange({ ...view, model: "", search: "" }, true)}
              class="absolute right-[6px] top-1/2 flex h-[24px] w-[24px] -translate-y-1/2 items-center justify-center rounded-[6px] text-ink-muted hover:text-ink"
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setFiltersOpen((prev) => !prev)}
          aria-expanded={filtersOpen}
          aria-label="Toggle filter options"
          title="Filter options"
          class={`boop-press relative inline-flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-[10px] border ${
            filtersOpen || activeCount > 0
              ? "border-brand bg-brand-soft text-brand"
              : "border-line bg-surface-card text-ink-muted hover:text-ink"
          }`}
        >
          <SlidersHorizontal size={15} aria-hidden="true" />
          {activeCount > 0 ? (
            <span
              aria-hidden="true"
              class="absolute right-[2px] top-[2px] flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-brand px-[3px] text-[9px] font-semibold leading-none tabular-nums text-brand-fg"
            >
              {activeCount}
            </span>
          ) : null}
        </button>
      </div>

      {hasNonDefaultControls ? (
        <div class="flex flex-wrap items-center gap-[6px]">
          {providerFilter !== "" ? (
            <button
              type="button"
              aria-label={`Remove ${providerDisplayName(providerFilter)} filter`}
              onClick={() => setProvider("")}
              class="boop-press inline-flex min-h-[26px] items-center gap-[4px] rounded-full border border-brand/40 bg-brand-soft px-[9px] text-[12px] font-medium text-brand"
            >
              <span>{providerDisplayName(providerFilter)}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}

          {view.groupBy !== "none" ? (
            <button
              type="button"
              aria-label="Remove group by filter"
              onClick={() => onChange({ ...view, model: "", groupBy: "none" }, true)}
              class="boop-press inline-flex min-h-[26px] items-center gap-[4px] rounded-full border border-brand/40 bg-brand-soft px-[9px] text-[12px] font-medium text-brand"
            >
              <span>
                Group:{" "}
                {GROUP_OPTIONS.find((item) => item.value === view.groupBy)?.label ?? view.groupBy}
              </span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}

          {view.sortBy !== "priority" ? (
            <button
              type="button"
              aria-label="Reset sort to Priority"
              onClick={() => onChange({ ...view, model: "", sortBy: "priority" }, true)}
              class="boop-press inline-flex min-h-[26px] items-center gap-[4px] rounded-full border border-brand/40 bg-brand-soft px-[9px] text-[12px] font-medium text-brand"
            >
              <span>Sort: {SORT_LABELS[view.sortBy]}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}

          {view.statuses.map((status) => (
            <button
              key={status}
              type="button"
              aria-label={`Remove ${STATUS_LABELS[status]} filter`}
              onClick={() => removeStatus(status)}
              class="boop-press inline-flex min-h-[26px] items-center gap-[4px] rounded-full border border-brand/40 bg-brand-soft px-[9px] text-[12px] font-medium text-brand"
            >
              <span>{STATUS_LABELS[status]}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ))}

          {hasAnyFilter ? (
            <button
              type="button"
              onClick={onReset}
              class="boop-press inline-flex min-h-[26px] items-center gap-[4px] rounded-full px-[8px] text-[12px] font-medium text-ink-muted hover:text-ink"
            >
              <RotateCcw size={11} aria-hidden="true" />
              <span>Reset</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {filtersOpen ? (
        <div class="space-y-[10px] rounded-[12px] border border-line bg-surface-card p-[12px]">
          <div class="space-y-[4px]">
            <label for="ob-filter-provider" class="block text-[12px] font-medium text-ink-muted">
              Provider
            </label>
            <select
              id="ob-filter-provider"
              aria-label="Filter by provider"
              value={providerFilter}
              onChange={(e) => setProvider((e.currentTarget as HTMLSelectElement).value)}
              class="h-[34px] w-full rounded-[10px] border border-line bg-surface px-[10px] text-[13px] text-ink focus:border-brand"
            >
              <option value="">All Providers</option>
              {providers.map((provider) => (
                <option key={provider} value={provider}>
                  {providerDisplayName(provider)}
                </option>
              ))}
            </select>
          </div>

          <div class="grid grid-cols-2 gap-[8px]">
            <div class="space-y-[4px]">
              <label for="ob-filter-group" class="block text-[12px] font-medium text-ink-muted">
                Group by
              </label>
              <select
                id="ob-filter-group"
                aria-label="Group accounts by"
                value={view.groupBy === "model" ? "none" : view.groupBy}
                onChange={(e) =>
                  onChange(
                    {
                      ...view,
                      model: "",
                      groupBy: (e.currentTarget as HTMLSelectElement).value as ViewState["groupBy"],
                    },
                    true,
                  )
                }
                class="h-[34px] w-full rounded-[10px] border border-line bg-surface px-[10px] text-[13px] text-ink focus:border-brand"
              >
                {GROUP_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>

            <div class="space-y-[4px]">
              <label for="ob-filter-sort" class="block text-[12px] font-medium text-ink-muted">
                Sort by
              </label>
              <select
                id="ob-filter-sort"
                aria-label="Sort accounts by"
                value={view.sortBy}
                onChange={(e) =>
                  onChange(
                    {
                      ...view,
                      model: "",
                      sortBy: (e.currentTarget as HTMLSelectElement).value as ViewState["sortBy"],
                    },
                    true,
                  )
                }
                class="h-[34px] w-full rounded-[10px] border border-line bg-surface px-[10px] text-[13px] text-ink focus:border-brand"
              >
                {sorts.map((item) => (
                  <option key={item} value={item}>
                    {SORT_LABELS[item]}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
