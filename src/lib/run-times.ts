import type { Lane } from "../model.ts";
import { MINUTE, ms } from "./time.ts";

/** One job on the run's clock, in milliseconds from the run's first job being ready. */
export interface JobTime {
  lane: Lane;
  queued: number;
  start: number;
  end: number;
  waited: number;
}

export interface RunTimeline {
  jobs: JobTime[];
  total: number;
  ticks: number[];
  /** How long a job waited for a machine, the middle one of them all; null when no job recorded it. */
  typicalWait: number | null;
}

/** Below this a wait is GitHub starting the machine, not a queue. */
export const WAIT_SHOWN_MS = 10_000;
const TICK_MINUTES = [1, 2, 5, 10, 15, 30, 60];
const MAX_TICKS = 8;

/** Lay a run's jobs on one clock, the last to finish first: what sets the run's length is on top. */
export function runTimeline(lanes: Lane[], now: number): RunTimeline {
  const ready = (l: Lane) => Math.min(ms(l.queued ?? l.start), ms(l.start));
  const zero = Math.min(...lanes.map(ready));
  const jobs = lanes
    .map((lane) => {
      const queued = ready(lane) - zero;
      const start = ms(lane.start) - zero;
      return { lane, queued, start, end: Math.max(start, (lane.end ? ms(lane.end) : now) - zero), waited: start - queued };
    })
    .toSorted((a, b) => b.end - a.end || a.start - b.start);
  const total = Math.max(MINUTE, ...jobs.map((j) => j.end));
  const step = (TICK_MINUTES.find((m) => total / (m * MINUTE) <= MAX_TICKS) ?? 60) * MINUTE;
  const waits = jobs.filter((j) => j.lane.queued).map((j) => j.waited).toSorted((a, b) => a - b);
  return {
    jobs,
    total,
    ticks: Array.from({ length: Math.floor(total / step) + 1 }, (_, i) => i * step),
    typicalWait: waits.length ? waits[Math.floor(waits.length / 2)]! : null,
  };
}
