import type { Lane, Pr, Snapshot, Span } from "../model.ts";
import { formatDuration, MINUTE, ms } from "./time.ts";

/** How one run's time compares with the latest runs like it, and what made it slow. */
export interface Pace {
  took: number;
  usual: number;
  fastest: number;
  /** How many past runs the usual and the fastest come from. */
  runs: number;
  /** What took the extra time, biggest first; empty when the run is not slow or nothing stands out. */
  reasons: string[];
}

const RECENT_RUNS = 20;
/** Fewer than this many runs to compare with says nothing about what is usual. */
const MIN_RUNS = 3;
/** Runs with this share of each other's job count did about the same work; a docs-only batch runs 5 jobs, a full one 45. */
const SAME_SIZE = 0.7;
/** Under a minute either way is noise, both for the run and for one cause. */
export const NOTABLE_MS = MINUTE;
const MAX_REASONS = 2;
/** Causes that add up to less than this share of the lateness do not explain it. */
const EXPLAINS = 1 / 3;
/** GitHub creates a job a few seconds after the job it needed finished. */
const HANDOFF_MS = 10_000;

const spanTook = (s: Span, now: number): number => (s.end ? ms(s.end) : now) - ms(s.start);
const jobsIn = (s: Span): number => s.lanes?.length ?? 0;
const middle = (sorted: number[]): number => sorted[Math.floor(sorted.length / 2)]!;

const sameRun = (a: Span, b: Span): boolean => a.kind === b.kind && a.start === b.start && a.url === b.url;

/** The board reads one snapshot many times a minute; its runs are gathered once. */
const runsOf = new WeakMap<Pr[], Span[]>();

/** Every CI run on the board once: the PRs of one batch or one deploy each carry the same run. */
function ciRuns(prs: Pr[]): Span[] {
  const known = runsOf.get(prs);
  if (known) return known;
  const spans = prs.flatMap((p) => p.spans).filter((s) => s.lanes?.length);
  const runs = [...new Map(spans.map((s) => [`${s.kind}:${s.url}:${s.start}`, s])).values()];
  runsOf.set(prs, runs);
  return runs;
}

/** The latest green runs of the same stage and about the same size, other than this one. */
function runsLike(span: Span, all: Span[]): Span[] {
  const green = all
    // A re-run's stamps can put its end before its start; that is not a fast run.
    .filter((s) => s.kind === span.kind && s.outcome === "success" && s.end && ms(s.end) > ms(s.start) && !sameRun(s, span))
    .toSorted((a, b) => ms(b.start) - ms(a.start));
  // A live run has not started all its jobs, so until it has, it counts as one of ordinary size.
  const ordinary = green.length ? middle(green.slice(0, RECENT_RUNS).map(jobsIn).toSorted((a, b) => a - b)) : 0;
  const size = span.end ? jobsIn(span) : Math.max(jobsIn(span), ordinary);
  return green.filter((s) => Math.min(size, jobsIn(s)) >= SAME_SIZE * Math.max(size, jobsIn(s))).slice(0, RECENT_RUNS);
}

interface Step {
  lane: Lane;
  ready: number;
  start: number;
  end: number;
}

function stepOf(lane: Lane, now: number): Step {
  const start = lane.outcome === "queued" ? now : ms(lane.start);
  return { lane, ready: Math.min(ms(lane.queued ?? lane.start), start), start, end: lane.end ? ms(lane.end) : now };
}

/** The jobs that set the run's length, last first: from the last to finish, back through the one each had to wait for. */
function longestChain(lanes: Lane[], now: number): Step[] {
  const steps = lanes.map((l) => stepOf(l, now)).toSorted((a, b) => b.end - a.end || a.ready - b.ready);
  const chain: Step[] = [];
  let at: Step | undefined = steps[0];
  while (at) {
    chain.push(at);
    const { ready }: Step = at;
    at = steps.find((s) => !chain.includes(s) && s.end <= ready + HANDOFF_MS && s.start < ready);
  }
  return chain;
}

/** How long a job usually takes at this stage, from the other runs; a matrix job seldom seen goes by its siblings. */
function usualJob(name: string, others: Span[]): number | null {
  const took = (match: (n: string) => boolean): number[] =>
    others.flatMap((s) => (s.lanes ?? []).flatMap((l) => (l.outcome === "success" && l.end && match(l.name) ? [ms(l.end) - ms(l.start)] : []))).toSorted((a, b) => a - b);
  const own = took((n) => n === name);
  if (own.length >= MIN_RUNS) return middle(own);
  const matrix = name.indexOf(" (");
  const siblings = matrix < 0 ? [] : took((n) => n.startsWith(name.slice(0, matrix + 2)));
  return siblings.length >= MIN_RUNS ? middle(siblings) : null;
}

function reasonsFor(span: Span, all: Span[], lateBy: number, now: number): string[] {
  // A master build ends when its deploy starts, but its run goes on to jobs that only follow the deploy.
  const chain = longestChain((span.lanes ?? []).filter((l) => !span.end || ms(l.start) < ms(span.end)), now);
  const sameStage = all.filter((s) => s.kind === span.kind && !sameRun(s, span));
  const causes: Array<{ cost: number; text: string }> = [];
  const waited = chain.reduce((sum, s) => sum + s.start - s.ready, 0);
  if (waited >= NOTABLE_MS) {
    const others = all.filter((s) => s.url !== span.url && chain.some((c) => c.start - c.ready >= NOTABLE_MS && ms(s.start) < c.start && (s.end ? ms(s.end) : now) > c.ready)).length;
    causes.push({ cost: waited, text: `waited ${formatDuration(waited)} for free machines${others ? ` while at least ${others} other ${others === 1 ? "run" : "runs"} used them` : ""}` });
  }
  for (const { lane, start, end } of chain) {
    const usual = usualJob(lane.name, sameStage);
    if (usual !== null && end - start - usual >= NOTABLE_MS)
      causes.push({ cost: end - start - usual, text: `${lane.name} took ${formatDuration(end - start)}, usually ${formatDuration(usual)}` });
  }
  const explained = causes.reduce((sum, c) => sum + c.cost, 0);
  // Slow with nothing out of the ordinary to blame: say which jobs the time went to.
  if (lateBy >= NOTABLE_MS && explained < lateBy * EXPLAINS) {
    const longest = chain.toSorted((a, b) => b.end - b.start - (a.end - a.start)).slice(0, MAX_REASONS);
    return [`longest jobs: ${longest.map((s) => `${s.lane.name} ${formatDuration(s.end - s.start)}`).join(", ")}`];
  }
  return causes
    .toSorted((a, b) => b.cost - a.cost)
    .slice(0, MAX_REASONS)
    .map((c) => c.text);
}

/** Null when there are too few runs like this one to compare it with. */
export function paceOf(span: Span, snap: Snapshot, now: number): Pace | null {
  if (!jobsIn(span)) return null;
  const all = ciRuns(snap.prs);
  const times = runsLike(span, all)
    .map((s) => spanTook(s, now))
    .toSorted((a, b) => a - b);
  if (times.length < MIN_RUNS) return null;
  const took = spanTook(span, now);
  const usual = middle(times);
  // A live run that is held up says so before it is late.
  const lateBy = took - usual;
  return { took, usual, fastest: times[0]!, runs: times.length, reasons: lateBy >= NOTABLE_MS || !span.end ? reasonsFor(span, all, lateBy, now) : [] };
}

/** "4m slower", or null while a live run is still inside its usual time. */
export function versusUsual(span: Span, pace: Pace): string | null {
  if (span.outcome === "cancelled" || span.outcome === "failure") return null;
  const diff = pace.took - pace.usual;
  if (!span.end && diff < NOTABLE_MS) return null;
  if (Math.abs(diff) < NOTABLE_MS) return "as usual";
  return diff > 0 ? `${formatDuration(diff)} slower` : `${formatDuration(-diff)} faster`;
}
