import type { Pr, Ship } from "../model.ts";
import { ms } from "./time.ts";

export const SHIP_WINDOW_MS = 24 * 60 * 60_000;
/** A median of one or two PRs is just those PRs, so the board shows a dash instead. */
export const MIN_SAMPLE = 3;

const within = (at: number, from: number, to: number) => at > from && at <= to;

export function median(values: number[]): number {
  const s = values.toSorted((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const enough = (values: number[]): number | null => (values.length >= MIN_SAMPLE ? median(values) : null);

export interface Shipped extends Ship {
  ms: number;
}

export interface ShipStats {
  /** In merge order. */
  ships: Shipped[];
  medianMs: number | null;
  /** The 24 hours before; null when the log does not reach back over all of them. */
  before: { count: number; medianMs: number | null } | null;
}

/** Queue label to merge, for PRs merged in the last 24 hours and in the 24 before. */
export function shipStats(ships: Ship[], completeFrom: string | null, now: number): ShipStats {
  const timed = (from: number, to: number): Shipped[] =>
    ships
      .filter((s) => within(ms(s.mergedAt), from, to))
      .map((s) => ({ ...s, ms: ms(s.mergedAt) - ms(s.queuedAt) }))
      .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  const today = timed(now - SHIP_WINDOW_MS, now);
  const earlier = timed(now - 2 * SHIP_WINDOW_MS, now - SHIP_WINDOW_MS);
  const covered = completeFrom !== null && ms(completeFrom) <= now - 2 * SHIP_WINDOW_MS;
  return {
    ships: today,
    medianMs: enough(today.map((s) => s.ms)),
    before: covered ? { count: earlier.length, medianMs: enough(earlier.map((s) => s.ms)) } : null,
  };
}

export interface BatchRun {
  url: string;
  /** The first of its PRs, to name the run by. */
  title: string;
  ms: number;
  prs: number[];
}

export interface BatchStats {
  runs: BatchRun[];
  medianMs: number | null;
}

/** Green merge-queue runs that finished in the last day. A red or cancelled run stops early, so it would read as fast. */
export function batchStats(prs: Pr[], now: number): BatchStats {
  const byRun = new Map<string, BatchRun>();
  for (const pr of prs)
    for (const s of pr.spans) {
      if (s.kind !== "queue" || s.outcome !== "success" || !s.end || !within(ms(s.end), now - SHIP_WINDOW_MS, now)) continue;
      // Every PR in a batch carries the same run.
      const key = `${s.url} ${s.start}`;
      const run = byRun.get(key) ?? { url: s.url ?? "", title: pr.title, ms: ms(s.end) - ms(s.start), prs: [] };
      run.prs.push(pr.number);
      byRun.set(key, run);
    }
  const runs = [...byRun.values()];
  return { runs, medianMs: enough(runs.map((r) => r.ms)) };
}

export interface Ejected {
  pr: number;
  title: string;
  times: number;
  /** The queue's reason for the latest one. */
  why: string;
  at: string;
}

/** PRs the queue threw out in the last day, most often first. */
export function ejections(prs: Pr[], now: number): Ejected[] {
  return prs
    .flatMap((pr) => {
      const out = pr.markers.filter((m) => m.kind === "ejected" && within(ms(m.at), now - SHIP_WINDOW_MS, now));
      const last = out.at(-1);
      return last ? [{ pr: pr.number, title: pr.title, times: out.length, why: last.label.replace(/^ejected: /, ""), at: last.at }] : [];
    })
    .sort((a, b) => b.times - a.times || b.at.localeCompare(a.at));
}
