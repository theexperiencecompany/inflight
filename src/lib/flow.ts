import type { Lane, Outcome, Span, WorkflowJob } from "../model.ts";
import { ms } from "./time.ts";

export type NodeStatus = Outcome | "pending";

export interface FlowNode {
  id: string;
  label: string;
  status: NodeStatus;
  jobs: Lane[];
  failed: Lane[];
  start: number | null;
  end: number | null;
  /** Typical seconds of the slowest job in this node across recent green runs. */
  usual: number | null;
  /** Past green durations, in seconds, for each of this node's jobs (same order as jobs), and for the node as a whole. */
  jobHistory: number[][];
  history: number[];
  layer: number;
  order: number;
  critical: boolean;
}

export interface FlowEdge {
  from: string;
  to: string;
  critical: boolean;
}

export interface Flow {
  nodes: FlowNode[];
  edges: FlowEdge[];
  layers: number;
  /** The job the run is waiting on right now, or the one that took longest. */
  holdingUp: FlowNode | null;
  ran: number;
  total: number;
}

/** How well a run's job name belongs to a declared job: exact, reusable-workflow child, then matrix leg. */
export function matchScore(name: string, bases: string[]): number {
  let best = 0;
  for (const base of bases) {
    if (name === base) return 100;
    if (name.startsWith(`${base} / `)) best = Math.max(best, 96);
    else if (name.startsWith(`${base} (`)) best = Math.max(best, 88);
  }
  return best;
}

function rollup(jobs: Lane[]): NodeStatus {
  const has = (o: Outcome) => jobs.some((j) => j.outcome === o);
  if (!jobs.length) return "pending";
  if (has("failure")) return "failure";
  if (has("running")) return "running";
  if (has("queued")) return "queued";
  if (jobs.every((j) => j.outcome === "cancelled")) return "cancelled";
  return "success";
}

interface Group {
  id: string;
  label: string;
  needs: string[];
  gated: boolean;
  jobs: Lane[];
}

/** Drop edge a→c whenever c is already reachable from a through another edge; it says nothing new. */
function reduce(edges: Array<[string, string]>): Array<[string, string]> {
  const out = new Map<string, Set<string>>();
  for (const [a, b] of edges) out.set(a, (out.get(a) ?? new Set()).add(b));
  const reachable = (from: string, to: string, skip: string): boolean => {
    const stack = [...(out.get(from) ?? [])].filter((n) => n !== skip);
    const seen = new Set<string>();
    while (stack.length) {
      const n = stack.pop()!;
      if (n === to) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...(out.get(n) ?? []));
    }
    return false;
  };
  return edges.filter(([a, b]) => !reachable(a, b, b));
}

/** "Typical" for a job is its 70th percentile: a little slow, so most estimates err late rather than early. */
const TYPICAL_QUANTILE = 0.7;

const quantile = (sorted: number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
export const typicalOf = (sorted: number[]): number | null => (sorted.length ? quantile(sorted, TYPICAL_QUANTILE) : null);

/** A job past every recorded run has no history to go on: assume it needs this share of what it has run so far. */
const BEYOND_HISTORY_SHARE = 0.25;
const MIN_REMAINING_MS = 60_000;

/**
 * How much longer a job that has run `elapsedMs` should take: the median of what its past runs that got this far still
 * needed. A job past its usual time is expected to run long, so the estimate grows with it instead of staying at a minute.
 */
export function remainingFor(history: number[], elapsedMs: number): number {
  const elapsed = elapsedMs / 1000;
  const longer = history.flatMap((d) => (d > elapsed ? [d - elapsed] : []));
  if (longer.length) return Math.max(MIN_REMAINING_MS, quantile(longer.sort((a, b) => a - b), 0.5) * 1000);
  return Math.max(MIN_REMAINING_MS, elapsedMs * BEYOND_HISTORY_SHARE);
}

export function buildFlow(span: Span, workflow: WorkflowJob[], jobDurations: Record<string, number[]>, now: number): Flow {
  const running = span.end === null;
  const groups: Group[] = [];
  const alias = new Map<string, Group>();
  for (const def of workflow) {
    let g = groups.find((x) => x.label === def.label);
    if (!g) {
      g = { id: def.id, label: def.label, needs: [], gated: def.gated, jobs: [] };
      groups.push(g);
    }
    alias.set(def.id, g);
    g.needs = [...new Set([...g.needs, ...def.needs])];
  }
  const basesOf = new Map(groups.map((g) => [g.id, [...new Set([g.label, ...workflow.flatMap((d) => (alias.get(d.id) === g ? d.bases : []))])]]));
  for (const lane of span.lanes ?? []) {
    let best: Group | null = null;
    let score = 0;
    for (const g of groups) {
      // A group added below for an unmatched lane has no entry in basesOf yet; its own label is its only alias.
      const s = matchScore(lane.name, basesOf.get(g.id) ?? [g.label]);
      if (s > score) [best, score] = [g, s];
    }
    if (best) best.jobs.push(lane);
    else groups.push({ id: `job:${lane.name}`, label: lane.name, needs: [], gated: false, jobs: [lane] });
  }

  // A finished run shows what ran; a live one also shows what is still to come, unless it never runs on this event
  // or the run already skipped it.
  const skipped = span.skipped ?? [];
  const wasSkipped = (g: Group) => skipped.some((name) => matchScore(name, basesOf.get(g.id) ?? [g.label]) > 0);
  // A job that never ran at this stage in the window (deploys in the merge queue) is not coming either.
  const ranHere = (g: Group) =>
    Object.keys(jobDurations).some((key) => key.startsWith(`${span.kind}:`) && matchScore(key.slice(span.kind.length + 1), basesOf.get(g.id) ?? [g.label]) > 0);
  const visible = groups.filter((g) => g.jobs.length || (running && !g.gated && !wasSkipped(g) && ranHere(g)));
  const ids = new Set(visible.map((g) => g.id));
  const parentsOf = (g: Group, seen = new Set<string>()): string[] =>
    g.needs.flatMap((n) => {
      const target = alias.get(n);
      if (!target || seen.has(target.id)) return [];
      seen.add(target.id);
      return ids.has(target.id) ? [target.id] : parentsOf(target, seen);
    });
  const raw: Array<[string, string]> = visible.flatMap((g) => [...new Set(parentsOf(g))].map((p): [string, string] => [p, g.id]));
  const reduced = reduce(raw);

  const layer = new Map<string, number>();
  const depth = (id: string): number => {
    if (layer.has(id)) return layer.get(id)!;
    const ps = reduced.flatMap(([a, b]) => (b === id ? [a] : []));
    const d = ps.length ? Math.max(...ps.map(depth)) + 1 : 0;
    layer.set(id, d);
    return d;
  };
  visible.forEach((g) => depth(g.id));

  const nodes: FlowNode[] = visible.map((g) => {
    const starts = g.jobs.map((j) => ms(j.start));
    const ends = g.jobs.map((j) => (j.end ? ms(j.end) : null));
    // Every job this group has ever run at this stage, pooled: the history for a job with no record of its own
    // (a new matrix leg) and for a group that has not started yet.
    const pooled = Object.entries(jobDurations)
      .flatMap(([key, secs]) => (key.startsWith(`${span.kind}:`) && matchScore(key.slice(span.kind.length + 1), basesOf.get(g.id) ?? [g.label]) > 0 ? secs : []))
      .sort((a, b) => a - b);
    const jobHistory = g.jobs.map((j) => jobDurations[`${span.kind}:${j.name}`] ?? pooled);
    const usuals = (g.jobs.length ? jobHistory : [pooled]).flatMap((h) => {
      const t = typicalOf(h);
      return t === null ? [] : [t];
    });
    return {
      id: g.id,
      label: g.label,
      status: rollup(g.jobs),
      jobs: g.jobs,
      failed: g.jobs.filter((j) => j.outcome === "failure"),
      start: starts.length ? Math.min(...starts) : null,
      end: ends.length && ends.every((e) => e !== null) ? Math.max(...(ends as number[])) : null,
      usual: usuals.length ? Math.max(...usuals) : null,
      jobHistory,
      history: pooled,
      layer: layer.get(g.id)!,
      order: 0,
      critical: false,
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));

  // Order each layer by where its parents sit, so edges run as straight as they can.
  const layers = Math.max(0, ...nodes.map((n) => n.layer)) + 1;
  for (let l = 0; l < layers; l++) {
    const inLayer = nodes.filter((n) => n.layer === l);
    const weight = (n: FlowNode) => {
      const ps = reduced.flatMap(([a, b]) => (b === n.id ? [byId.get(a)!.order] : []));
      return ps.length ? ps.reduce((x, y) => x + y, 0) / ps.length : 0;
    };
    inLayer.sort((a, b) => weight(a) - weight(b) || a.label.localeCompare(b.label)).forEach((n, i) => (n.order = i));
  }

  // The critical path: from the node that finished last (or is still running), walk back through the parent that ended last.
  const finishOf = (n: FlowNode) => (n.end ?? (n.start !== null ? now : -1));
  let cur = nodes.toSorted((a, b) => finishOf(b) - finishOf(a))[0];
  const criticalEdges = new Set<string>();
  while (cur && cur.start !== null) {
    cur.critical = true;
    const parents = reduced.flatMap(([a, b]) => {
      const p = b === cur!.id ? byId.get(a)! : null;
      return p && p.start !== null ? [p] : [];
    });
    const prev = parents.sort((a, b) => finishOf(b) - finishOf(a))[0];
    if (!prev) break;
    criticalEdges.add(`${prev.id}>${cur.id}`);
    cur = prev;
  }

  const live = nodes.filter((n) => n.status === "running" || n.status === "queued");
  const holdingUp = live.length
    ? live.sort((a, b) => (a.start ?? now) - (b.start ?? now))[0]
    : [...nodes].filter((n) => n.start !== null).sort((a, b) => finishOf(b) - (b.start ?? 0) - (finishOf(a) - (a.start ?? 0)))[0] ?? null;

  return {
    nodes,
    edges: reduced.map(([from, to]) => ({ from, to, critical: criticalEdges.has(`${from}>${to}`) })),
    layers,
    holdingUp,
    ran: nodes.filter((n) => n.jobs.length).length,
    total: nodes.length,
  };
}

/** Where a run stands, counted in the groups ci.yml declares rather than raw jobs. */
export interface Progress {
  done: number;
  running: number;
  left: number;
  failed: number;
  total: number;
  runningNames: string[];
  leftNames: string[];
  failedNames: string[];
}

export function progressOf(flow: Flow): Progress {
  const by = (s: NodeStatus[]) => {
    const wanted = new Set(s);
    return flow.nodes.filter((n) => wanted.has(n.status));
  };
  const running = by(["running", "queued"]);
  const left = by(["pending"]);
  const failed = by(["failure"]);
  return {
    done: by(["success", "cancelled"]).length,
    running: running.length,
    left: left.length,
    failed: failed.length,
    total: flow.nodes.length,
    runningNames: running.map((n) => n.label),
    leftNames: left.map((n) => n.label),
    failedNames: failed.map((n) => n.label),
  };
}

/** A job that has not started and has never been timed at this stage. */
const UNKNOWN_JOB_MS = 60_000;

export interface Estimate {
  end: number;
  /** Jobs running longer than they usually take; the estimate behind them is a floor, not a promise. */
  overrunning: string[];
}

/** Expected end of a run: finished jobs are fixed, running ones take their usual time, the rest start when every parent ends. */
export function estimateEnd(flow: Flow, now: number): Estimate {
  const finish = new Map<string, number>();
  const overrunning: string[] = [];
  const parents = (id: string) => flow.edges.flatMap((e) => (e.to === id ? [e.from] : []));
  const ordered = flow.nodes.toSorted((a, b) => a.layer - b.layer);
  for (const n of ordered) {
    const usual = n.usual !== null ? n.usual * 1000 : UNKNOWN_JOB_MS;
    if (n.end !== null) finish.set(n.id, n.end);
    else if (n.start !== null) {
      // Each running job finishes on its own history; the node ends with the last of them.
      const ends = n.jobs.map((j, i) => (j.end ? ms(j.end) : now + remainingFor(n.jobHistory[i], now - ms(j.start))));
      if (n.start + usual < now) overrunning.push(n.label);
      finish.set(n.id, Math.max(now, ...ends));
    } else {
      const ready = Math.max(now, ...parents(n.id).map((p) => finish.get(p) ?? now));
      finish.set(n.id, ready + usual);
    }
  }
  return { end: Math.max(now, ...finish.values()), overrunning };
}

