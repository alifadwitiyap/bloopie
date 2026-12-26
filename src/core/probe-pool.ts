import { newestQuotaReadingAt, nextQuotaResetAt, type QuotaRefreshReading } from "./quota-refresh";

export const DEFAULT_PROBE_CONCURRENCY = 3;

type ProbePoolOptions<T> = {
  run: (candidate: T) => Promise<boolean>;
  onSuccess?: (candidate: T) => void | Promise<void>;
  onError?: (candidate: T) => void | Promise<void>;
  isStopped?: () => boolean;
  concurrency?: 3 | 4;
  now?: number;
};

export async function runQuotaProbePool<T extends { account: QuotaRefreshReading }>(
  candidates: readonly T[],
  options: ProbePoolOptions<T>,
): Promise<void> {
  const now = options.now ?? Date.now();
  const queue = candidates.map((candidate) => ({
    candidate,
    active: Number(candidate.account.isActiveInOrca),
    resetAt: nextQuotaResetAt(candidate.account, now),
    readAt: newestQuotaReadingAt(candidate.account),
  }));
  queue.sort((a, b) => b.active - a.active || a.resetAt - b.resetAt || a.readAt - b.readAt);

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length && !options.isStopped?.()) {
      const { candidate } = queue[cursor++];
      try {
        if ((await options.run(candidate)) && !options.isStopped?.()) {
          await options.onSuccess?.(candidate);
        }
      } catch {
        if (!options.isStopped?.()) {
          try {
            await options.onError?.(candidate);
          } catch {
            // Failure reporting must not interrupt the remaining probes.
          }
        }
      }
    }
  }

  const limit = options.concurrency === 4 ? 4 : DEFAULT_PROBE_CONCURRENCY;
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}
