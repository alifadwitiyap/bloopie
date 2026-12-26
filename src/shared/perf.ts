const metrics = [
  "cli.resolveInvocation",
  "cli.fetchAccountList",
  "cli.models.codex",
  "cli.models.claude",
  "cli.models.antigravity",
  "worker.readAccounts",
  "worker.refreshPanel",
  "worker.state",
  "quota.codex",
  "quota.antigravity",
  "quota.activeVisible",
  "quota.batch",
  "panel.firstRender",
] as const;

export type PerfMetric = (typeof metrics)[number];
export type PerfOutcome = "ok" | "miss" | "error";

function perfEnabled(): boolean {
  return typeof process !== "undefined" && process.env?.BLOOPIE_PERF_LOG === "1";
}

export function perfStart(): number | undefined {
  return perfEnabled() ? performance.now() : undefined;
}

export function perfEnd(
  metric: PerfMetric,
  startedAt: number | undefined,
  outcome: PerfOutcome = "ok",
): void {
  if (
    startedAt === undefined ||
    !perfEnabled() ||
    !Number.isFinite(startedAt) ||
    !metrics.includes(metric) ||
    (outcome !== "ok" && outcome !== "miss" && outcome !== "error")
  ) {
    return;
  }
  const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
  console.log("BLOOPIE_PERF", JSON.stringify({ metric, durationMs, outcome }));
}
