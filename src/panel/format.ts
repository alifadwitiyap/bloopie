import { computeEffectiveRemaining, LOW_QUOTA_PERCENT } from "../core/priority";
import type { Account, Ranked } from "../shared/protocol";

const PROVIDER_NAMES: Record<string, string> = {
  antigravity: "Google Antigravity",
  claude: "Claude Code",
  codex: "Codex",
};

const GROUP_LABEL_TRANSLATIONS: Record<string, string> = {
  "🔥 5h Reset Bentar Lagi": "5h Reset Soon",
  "⏳ Weekly Mau Reset": "Weekly Reset Soon",
  "🤝 Shared · Habiskan Duluan": "Shared · Use First",
  "🟢 Active": "Active",
  "⚠️ Weekly Low": "Weekly Low",
  "Idle / Unavailable": "Idle / Unavailable",
};

export function accountDisplayName(account: Pick<Account, "email" | "label">): string {
  return account.email?.trim() || account.label;
}

export function providerDisplayName(provider: string): string {
  const known = PROVIDER_NAMES[provider.toLowerCase()];
  if (known) return known;
  return provider.length > 0 ? provider[0].toUpperCase() + provider.slice(1) : provider;
}

export function translateGroupLabel(label: string): string {
  const translated = GROUP_LABEL_TRANSLATIONS[label];
  if (translated) return translated;
  const knownProvider = PROVIDER_NAMES[label.toLowerCase()];
  if (knownProvider) return knownProvider;
  return label;
}

export function formatCountdown(iso: string | null | undefined, now: number): string {
  if (!iso) return "--";
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return "--";
  const diffMs = target - now;
  if (diffMs <= 0) return "--";
  const totalMin = Math.floor(diffMs / 60_000);
  if (totalMin < 1) return "<1m";
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const minutes = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function formatRemainingMs(ms: number): string {
  if (ms <= 0) return "0s";
  const totalSec = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--";
  return `${Math.round(Math.max(0, Math.min(100, value)))}%`;
}

export function formatClockTime(ts: number): string {
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function isExpired(account: Account, now: number): boolean {
  const fiveMs = account.fiveHourResetsAt ? Date.parse(account.fiveHourResetsAt) : Number.NaN;
  const weeklyMs = account.weeklyResetsAt ? Date.parse(account.weeklyResetsAt) : Number.NaN;
  return (
    (Number.isFinite(fiveMs) && fiveMs <= now) || (Number.isFinite(weeklyMs) && weeklyMs <= now)
  );
}

export function getNearestFutureReset(account: Account, now: number): string | null {
  let soonestIso: string | null = null;
  let soonestTs = Number.POSITIVE_INFINITY;
  for (const iso of [account.fiveHourResetsAt, account.weeklyResetsAt]) {
    if (!iso) continue;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts > now && ts < soonestTs) {
      soonestTs = ts;
      soonestIso = iso;
    }
  }
  return soonestIso;
}

export function getEffectiveRemaining(account: Account): number | null {
  return computeEffectiveRemaining(
    account.fiveHourRemainingPercent,
    account.weeklyRemainingPercent,
  );
}

export type BadgeTone = "urgent" | "warn" | "brand" | "ok" | "danger" | "muted";

export function describeAccountStatus(
  account: Ranked,
  rank?: number,
): {
  label: string;
  tone: BadgeTone;
} {
  if (account.status === "unreadable" || account.readError) {
    return { label: "Read Error", tone: "danger" };
  }
  if (account.status === "needs_check" || account.needsCheck) {
    return { label: "Needs Check", tone: "warn" };
  }
  if (account.status === "limit") {
    return { label: "Running Dry 🪫", tone: "danger" };
  }
  if (account.status === "idle") {
    return { label: "Sleepy Orca 😴", tone: "muted" };
  }
  if (account.isActiveInOrca) {
    return { label: "Swimming Now 🐋", tone: "brand" };
  }
  if (rank === 1) {
    return { label: "Orca King 👑", tone: "ok" };
  }
  if (rank === 2) {
    return { label: "Next Dive #2 🌊", tone: "brand" };
  }
  const effective = getEffectiveRemaining(account);
  if (account.tier === "3B" || (effective !== null && effective <= LOW_QUOTA_PERCENT)) {
    return { label: "Running Dry 🪫", tone: "warn" };
  }
  return { label: "Ready to Dive ✨", tone: "ok" };
}

export function describeHeroReason(account: Ranked, now: number): string {
  if (account.readError || account.status === "unreadable" || isExpired(account, now)) {
    return "Quota unavailable";
  }
  const eff = getEffectiveRemaining(account);
  if (eff === null) {
    return "Quota unavailable";
  }
  const nearest = getNearestFutureReset(account, now);
  if (nearest) {
    return `${formatPercent(eff)} left • resets in ${formatCountdown(nearest, now)}`;
  }
  return `${formatPercent(eff)} left`;
}

export function tonePillClass(tone: BadgeTone): string {
  switch (tone) {
    case "urgent":
      return "bg-urgent-soft text-urgent border-urgent/25";
    case "warn":
      return "bg-warn-soft text-warn border-warn/25";
    case "brand":
      return "bg-brand-soft text-brand border-brand/25";
    case "ok":
      return "bg-ok-soft text-ok border-ok/25";
    case "danger":
      return "bg-danger-soft text-danger border-danger/25";
    default:
      return "bg-surface-muted text-ink-muted border-line";
  }
}

export function barFillClass(remaining: number | null | undefined): string {
  if (remaining === null || remaining === undefined || !Number.isFinite(remaining)) {
    return "bg-ink-muted/30";
  }
  if (remaining <= 5) return "bg-danger";
  if (remaining <= LOW_QUOTA_PERCENT) return "bg-warn";
  return "bg-brand";
}
