import { readFile } from "node:fs/promises";
import path from "node:path";
import { type PanelSnapshot, parsePanelSnapshot } from "../shared/protocol";
import { atomicWriteJson } from "./state";

export const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_FILE = "panel-cache.json";
const pendingWrites = new Map<string, Promise<void>>();

export type PanelCache = PanelSnapshot & { modelFetchedAt: Record<string, number> };

function freshModelTimes(
  value: unknown,
  snapshot: PanelSnapshot,
  now: number,
): PanelCache["modelFetchedAt"] {
  const times: PanelCache["modelFetchedAt"] = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return times;
  for (const [provider, time] of Object.entries(value)) {
    if (
      Object.hasOwn(snapshot.models, provider) &&
      typeof time === "number" &&
      Number.isSafeInteger(time) &&
      time >= 0 &&
      time <= snapshot.savedAt &&
      now - time < MODEL_CATALOG_TTL_MS
    )
      times[provider] = time;
  }
  return times;
}

/** Load a display snapshot, using only still-fresh catalog timestamps. */
export async function loadPanelCache(stateDir: string, now?: number): Promise<PanelCache | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(stateDir, CACHE_FILE), "utf8"));
    const readAt = now ?? Date.now();
    const snapshot = parsePanelSnapshot(raw, readAt);
    if (!snapshot) return null;
    return {
      ...snapshot,
      modelFetchedAt: freshModelTimes(raw.modelFetchedAt, snapshot, readAt),
    };
  } catch {
    return null;
  }
}

/** Atomically replace the display cache. Pass actual catalog fetch times, in epoch milliseconds. */
export async function savePanelCache(
  stateDir: string,
  snapshot: PanelSnapshot,
  modelFetchedAt: Record<string, number> = {},
): Promise<void> {
  const clean = parsePanelSnapshot(snapshot, snapshot.savedAt);
  if (!clean) throw new TypeError("Invalid panel snapshot");
  const file = path.resolve(stateDir, CACHE_FILE);
  const payload = {
    ...clean,
    modelFetchedAt: freshModelTimes(modelFetchedAt, clean, clean.savedAt),
  };
  // Windows can reject overlapping renames to the same file.
  const previous = pendingWrites.get(file);
  const write = () => atomicWriteJson(file, payload);
  const current = previous ? previous.then(write, write) : write();
  pendingWrites.set(file, current);
  try {
    await current;
  } finally {
    if (pendingWrites.get(file) === current) pendingWrites.delete(file);
  }
}
