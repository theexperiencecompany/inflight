import type { Lane, Pr, Session, Snapshot, Span, StageKind } from "../model.ts";
import { SECTION_MEANING, SUMMARY_MEANING } from "./explain.ts";
import { buildFlow, estimateEnd, type Progress, progressOf } from "./flow.ts";
import { GATE_JOB, MEDIAN_OF } from "./stage.ts";
import { formatClock, formatDuration, formatEta, formatIn, ms } from "./time.ts";
import { agentOnBranch, leadSession, TOOL_NAME } from "./tools.ts";

export type Tone = "neutral" | "attention" | "ready" | "danger" | "live" | "queue" | "ship" | "muted";

export type StatusKind =
  | "live"
  | "deploying"
  | "building"
  | "merged"
  | "queued"
  | "checks"
  | "failed"
  | "ejected"
  | "green"
  | "threads"
  | "draft"
  | "working"
  | "open"
  | "closed";

export interface Status {
  kind: StatusKind;
  /** Where the PR is, said once. */
  text: string;
  /** The one number that matters for this state: how long, which place, which lane. */
  fact: string | null;
  /** What happens next, drawn where the rail ends. */
  next: string | null;
  /** The row's right column in the pipeline view, where the section already names the state: never a repeat of next. */
  brief: string | null;
  tone: Tone;
}

export interface ForecastSegment {
  kind: StageKind;
  start: number;
  end: number;
  overdue: boolean;
}

export interface Forecast {
  segments: ForecastSegment[];
  /** When the PR is expected live in production, if the path there is all machines. */
  landsAt: number | null;
  overdueBy: number;
  /** Jobs already past their typical time; worth naming, but not on their own a slow run. */
  overrunning: string[];
}

export interface StackInfo {
  /** Bottom PR of the stack; every member shares it, so it keys the stack's colour. */
  root: number;
  /** Stack 1, Stack 2…: tells two stacks apart in words as well as colour. */
  index: number;
  hue: number;
  depth: number;
  size: number;
}

export interface Row {
  pr: Pr;
  sessions: Session[];
  lead: Session | undefined;
  status: Status;
  forecast: Forecast;
  stack: StackInfo | null;
  /** Times the merge queue threw this PR out, and the failed CI runs it has had. */
  ejections: number;
  failedRuns: number;
  /** Groups done, running and left in the run this PR is waiting on right now. */
  progress: Progress | null;
  /** The queue entry directly ahead of this one, which has to merge first. */
  queueAhead: number | null;
}

export type SectionKey = "shipping" | "queue" | "ready" | "checks" | "failing" | "review" | "working" | "drafts" | "landed" | "quiet";

export interface Group {
  key: string;
  title: string;
  /** One line under the title: the fact that makes the section worth reading. */
  summary: string | null;
  /** What the section holds, and what its summary counts, for the hover on its header. */
  explain: string | null;
  summaryExplain: string | null;
  tone: Tone;
  icon: StatusKind;
  rows: Row[];
  /** Finished work: one compact line per PR, folded by default. */
  history: boolean;
  session?: Session;
}


/** Hues kept apart from the state colours (amber, red, green, indigo) so a stack never reads as a status. */
const STACK_HUES = [192, 316, 28, 160, 262];

/** The stage a PR is in right now. Once merged, only master's build and deploy count; a queue run still winding down does not. */
export const runningSpan = (pr: Pr): Span | undefined =>
  pr.spans.find(
    (s) =>
      s.end === null &&
      (s.outcome === "running" || s.outcome === "queued") &&
      s.kind !== "ready" &&
      (pr.state !== "merged" || s.kind === "verify" || s.kind === "deploy"),
  );

/** A master run normally appears within minutes of a merge; past this, a missing one is outside the window, not pending. */
const MASTER_RUN_GRACE_MS = 60 * 60_000;

/** Merged recently, and master's run for the merge commit has not shown up yet. */
const awaitingMasterRun = (pr: Pr, now: number): boolean =>
  pr.state === "merged" &&
  pr.mergedAt !== null &&
  now - ms(pr.mergedAt) < MASTER_RUN_GRACE_MS &&
  !pr.spans.some((s) => s.kind === "verify" || s.kind === "deploy");

export const lastSpanOf = (pr: Pr, kinds: StageKind[]): Span | undefined => {
  const wanted = new Set(kinds);
  return pr.spans.findLast((s) => wanted.has(s.kind));
};

/** "mutation (app/x.py (services))" -> "mutation": the job, without its matrix or shard detail. */
export const shortJob = (name: string): string => name.replace(/\s*\(.*$/, "");

export const failedLanes = (span: Span | undefined): string[] =>
  (span?.lanes ?? []).flatMap((l) => (l.outcome === "failure" && l.name !== GATE_JOB ? [l.name.split(" / ").at(-1)!] : []));

/** Forecast for one PR from its own run's job graph; queue order is applied afterwards across all entries. */
export function forecast(pr: Pr, now: number, snap: Snapshot): Forecast {
  const none: Forecast = { segments: [], landsAt: null, overdueBy: 0, overrunning: [] };
  const live = runningSpan(pr);
  const { medians, p90 } = snap;
  const verifyMs = medians.verify * 1000;
  const deployMs = medians.deploy * 1000;
  if (!live && awaitingMasterRun(pr, now) && pr.mergedAt) {
    const verifyEnd = Math.max(now + 60_000, ms(pr.mergedAt) + verifyMs);
    return {
      segments: [
        { kind: "verify", start: now, end: verifyEnd, overdue: false },
        { kind: "deploy", start: verifyEnd, end: verifyEnd + deployMs, overdue: false },
      ],
      landsAt: verifyEnd + deployMs,
      overdueBy: 0,
      overrunning: [],
    };
  }
  if (!live) {
    // Passed its queue run and waits for the entries ahead; the queue pass sets when.
    if (pr.queue) return { segments: [{ kind: "queue", start: now, end: now, overdue: false }], landsAt: now + verifyMs + deployMs, overdueBy: 0, overrunning: [] };
    return none;
  }
  const key = MEDIAN_OF[live.kind];
  if (!key) return none;
  const elapsed = now - ms(live.start);
  const est = live.lanes?.length ? estimateEnd(buildFlow(live, snap.workflow, snap.jobDurations, now), now) : null;
  // The job-graph estimate, stretched by the factor that made last window's estimates for this stage unbiased.
  const factor = live.kind === "checks" || live.kind === "queue" ? snap.etaFactor[live.kind] : 1;
  const end = est ? now + (est.end - now) * factor : Math.max(ms(live.start) + medians[key] * 1000, now + 60_000);
  const overdueBy = Math.max(0, elapsed - p90[key] * 1000);
  // Red means the stage as a whole is slower than 9 in 10 recent runs, not that one job is a little long.
  const overdue = overdueBy > 0;
  const segments: ForecastSegment[] = [{ kind: live.kind, start: now, end, overdue }];
  let cursor = end;
  const after: Partial<Record<StageKind, StageKind[]>> = { queue: ["verify", "deploy"], verify: ["deploy"] };
  for (const next of after[live.kind] ?? []) {
    const d = next === "verify" ? verifyMs : deployMs;
    segments.push({ kind: next, start: cursor, end: cursor + d, overdue: false });
    cursor += d;
  }
  return { segments, landsAt: live.kind === "checks" ? null : cursor, overdueBy, overrunning: est?.overrunning ?? [] };
}

/**
 * A queue entry merges no earlier than the one ahead of it. GitHub builds only a few entries at once (state QUEUED means
 * no build yet), so a waiting entry's build starts when the entry that many places ahead of it merges.
 */
function applyQueueOrder(rows: Row[], now: number, snap: Snapshot): void {
  const queued = rows.filter((r) => r.pr.queue).sort((a, b) => a.pr.queue!.position - b.pr.queue!.position);
  const building = queued.filter((r) => r.pr.queue!.state !== "QUEUED").length;
  const queueRunMs = snap.medians.queue * 1000;
  const verify = snap.medians.verify * 1000;
  const deploy = snap.medians.deploy * 1000;
  const mergeAt: number[] = [];
  queued.forEach((r, i) => {
    const waiting = r.pr.queue!.state === "QUEUED";
    const slotFrees = waiting && building > 0 && i - building >= 0 ? mergeAt[i - building] : now;
    const own = waiting ? Math.max(now, slotFrees) + queueRunMs : (r.forecast.segments.find((s) => s.kind === "queue")?.end ?? now);
    mergeAt[i] = Math.max(own, i ? mergeAt[i - 1] : now);
    const overdue = r.forecast.segments[0]?.overdue ?? false;
    r.forecast = {
      segments: [
        { kind: "queue", start: now, end: mergeAt[i], overdue },
        { kind: "verify", start: mergeAt[i], end: mergeAt[i] + verify, overdue: false },
        { kind: "deploy", start: mergeAt[i] + verify, end: mergeAt[i] + verify + deploy, overdue: false },
      ],
      landsAt: mergeAt[i] + verify + deploy,
      overdueBy: r.forecast.overdueBy,
      overrunning: r.forecast.overrunning,
    };
    r.queueAhead = i ? queued[i - 1].pr.number : null;
  });
}

const ordinal = (n: number): string => (n === 1 ? "1st" : n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`);

function statusOf(pr: Pr, sessions: Session[], f: Forecast, now: number, parent: Pr | undefined, ahead: number | null): Omit<Status, "brief"> {
  const agentOn = agentOnBranch(sessions, pr.branch, pr.local);
  const live = runningSpan(pr);
  const since = (iso: string) => formatDuration(now - ms(iso));
  const eta = f.landsAt ? `live ${formatIn(f.landsAt, now)}` : null;
  if (pr.state === "closed") return { kind: "closed", text: "Closed", fact: null, next: null, tone: "muted" };
  if (pr.state === "merged") {
    const deploy = lastSpanOf(pr, ["deploy"]);
    if (pr.shippedBy?.outcome === "failure" || deploy?.outcome === "failure") {
      const failed = failedLanes(deploy?.outcome === "failure" ? deploy : lastSpanOf(pr, ["verify"])).at(-1);
      // Web and the backend deploy on their own, so one can be live while the other never went out.
      const text = deploy?.outcome === "success" ? "Partly live" : "Master run failed";
      return { kind: "failed", text, fact: failed ? `${shortJob(failed)} failed` : null, next: "fix master", tone: "danger" };
    }
    if (deploy?.outcome === "success" && deploy.end)
      return { kind: "live", text: "Live", fact: formatClock(ms(deploy.end)), next: null, tone: "ship" };
    if (live?.kind === "deploy") return { kind: "deploying", text: "Deploying", fact: eta, next: eta, tone: "ship" };
    if (live?.kind === "verify") {
      // Name the job master is on, so "Building" says what it is building; the bar calls this stage "Build" too.
      const step = live.lanes?.flatMap((l) => (l.end ? [] : [l.name.split(" / ").at(-1)])).at(-1);
      return { kind: "building", text: "Building", fact: step ? `on ${step}` : eta, next: eta, tone: "ship" };
    }
    if (awaitingMasterRun(pr, now))
      return {
        kind: "building",
        text: "Merged",
        fact: `${formatDuration(now - ms(pr.mergedAt!))} ago, master's run not started`,
        next: eta,
        tone: "ship",
      };
    // Merged before the window: its master run is not loaded, so whether it deployed is not known here.
    const fact = pr.shippedBy ? "nothing to deploy" : pr.mergedAt ? `${since(pr.mergedAt)} ago` : null;
    return { kind: "merged", text: "Merged", fact, next: null, tone: "muted" };
  }
  if (pr.queue || live?.kind === "queue") {
    const pos = pr.queue?.position;
    // GitHub's entry state is the truth: QUEUED has no build yet, MERGEABLE built green and waits for the entries ahead.
    const state = pr.queue?.state;
    const fact =
      state === "QUEUED"
        ? "waiting for a build slot"
        : state === "MERGEABLE"
          ? ahead
            ? `built green, merges after #${ahead}`
            : "built green, merging"
          : state === "UNMERGEABLE"
            ? "can't merge, conflicts or failed checks"
            : f.overdueBy
              ? `build running long, ${eta ?? "no estimate"}`
              : eta;
    return {
      kind: "queued",
      text: pos ? `${ordinal(pos)} in queue` : "In queue",
      fact,
      next: eta,
      tone: f.overdueBy ? "attention" : "queue",
    };
  }
  if (live?.kind === "checks") {
    const end = f.segments[0]?.end;
    return {
      kind: "checks",
      text: "Checks running",
      fact: f.overdueBy ? `${formatDuration(f.overdueBy)} over usual` : end ? `done ${formatIn(end, now)}` : since(live.start),
      next: end ? `done ${formatIn(end, now)}` : null,
      tone: f.overdueBy ? "attention" : "neutral",
    };
  }
  const lastCi = lastSpanOf(pr, ["checks", "queue"]);
  if (lastCi?.outcome === "failure") {
    const lanes = [...new Set(failedLanes(lastCi).map(shortJob))];
    const where = lanes.length ? lanes.slice(0, 2).join(", ") + (lanes.length > 2 ? ` +${lanes.length - 2}` : "") : "see the run";
    return {
      kind: lastCi.kind === "queue" ? "ejected" : "failed",
      text: lastCi.kind === "queue" ? "Ejected" : "Failed",
      fact: where,
      next: agentOn ? "agent fixing" : `${lanes[0] ?? "the run"} needs a fix`,
      tone: agentOn ? "neutral" : "danger",
    };
  }
  // Out of the queue with nothing pushed or added since: green checks from before do not make it ready again.
  const ejected = pr.markers.findLast((m) => m.kind === "ejected" || m.kind === "enqueued" || (m.kind === "push" && m.ok));
  if (ejected?.kind === "ejected")
    return {
      kind: "ejected",
      text: "Ejected",
      fact: ejected.label.replace(/^ejected: /, ""),
      next: agentOn ? "agent fixing" : "needs a fix",
      tone: agentOn ? "neutral" : "danger",
    };
  if (pr.isDraft && lastCi?.outcome === "success")
    return { kind: "draft", text: "Draft", fact: "checks green, still a draft", next: agentOn ? "agent working" : "mark ready", tone: "neutral" };
  if (pr.needsYou.includes("ready-to-merge")) {
    const ready = lastSpanOf(pr, ["ready"]);
    const wait = ready ? since(ready.start) : null;
    // Nothing is waiting here but a person: the checks passed and the PR sits outside the queue.
    const blocked = parent?.state === "open";
    return {
      kind: "green",
      text: "Ready",
      fact: wait ? `ready for ${wait}` : null,
      next: blocked ? `lands with #${parent!.number}'s stack` : "add to the queue",
      tone: "ready",
    };
  }
  if (!pr.isDraft && pr.mergeState === "DIRTY" && lastCi?.outcome === "success")
    return {
      kind: "failed",
      text: "Conflicts",
      fact: "conflicts with master",
      next: agentOn ? "agent fixing" : "merge master into it",
      tone: agentOn ? "neutral" : "danger",
    };
  if (pr.needsYou.includes("review-threads")) {
    const n = pr.unresolvedThreads;
    return { kind: "threads", text: "In review", fact: `${n} open ${n === 1 ? "thread" : "threads"}`, next: "resolve threads", tone: "attention" };
  }
  if (pr.queueHeld && lastCi?.outcome === "success")
    return { kind: "queued", text: "Held by the queue", fact: pr.queueHeld, next: null, tone: "attention" };
  if (pr.isDraft) return { kind: "draft", text: "Draft", fact: agentOn ? "agent working" : `idle ${since(pr.markers.at(-1)?.at ?? pr.createdAt)}`, next: null, tone: "muted" };
  if (agentOn) return { kind: "working", text: "Agent working", fact: "no CI yet", next: "agent working", tone: "neutral" };
  return { kind: "open", text: "Open", fact: `idle ${since(pr.markers.at(-1)?.at ?? pr.createdAt)}`, next: null, tone: "muted" };
}

export function status(pr: Pr, sessions: Session[], f: Forecast, now: number, parent: Pr | undefined, ahead: number | null): Status {
  const st = statusOf(pr, sessions, f, now, parent, ahead);
  const live = runningSpan(pr);
  if (st.kind === "queued") return { ...st, brief: st.text };
  if (st.kind === "checks" && live) return { ...st, brief: `running ${formatDuration(now - ms(live.start))}` };
  // A merged PR still waiting for master's run says why; a running build says which job it is on.
  if (st.kind === "building" || st.kind === "deploying") return { ...st, brief: st.text === "Merged" ? "waiting for master" : st.text };
  return { ...st, brief: st.fact === st.next ? null : st.fact };
}

function stacks(prs: Pr[]): Map<number, StackInfo> {
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const rootOf = (p: Pr): [number, number] => {
    let depth = 0;
    let cur = p;
    while (cur.stackParent !== null && byNumber.has(cur.stackParent)) {
      cur = byNumber.get(cur.stackParent)!;
      depth += 1;
    }
    return [cur.number, depth];
  };
  const members = new Map<number, Array<[number, number]>>();
  for (const p of prs) {
    if (p.stackParent === null && p.stackChildren.length === 0) continue;
    const [root, depth] = rootOf(p);
    const list = members.get(root) ?? [];
    list.push([p.number, depth]);
    members.set(root, list);
  }
  const out = new Map<number, StackInfo>();
  [...members.keys()]
    .sort((a, b) => a - b)
    .forEach((root, i) => {
      const list = members.get(root)!;
      for (const [n, depth] of list) out.set(n, { root, index: i + 1, hue: STACK_HUES[i % STACK_HUES.length], depth, size: list.length });
    });
  return out;
}

export function buildRows(snap: Snapshot, now: number): Row[] {
  const sessionsById = new Map(snap.sessions.map((s) => [s.id, s]));
  const prsByNumber = new Map(snap.prs.map((p) => [p.number, p]));
  const stackOf = stacks(snap.prs);
  const rows: Row[] = snap.prs.map((pr) => {
    const sessions = pr.sessionIds.map((id) => sessionsById.get(id)).filter((s): s is Session => Boolean(s));
    const live = runningSpan(pr);
    return {
      pr,
      sessions,
      lead: leadSession(sessions, pr.branch),
      forecast: forecast(pr, now, snap),
      status: { kind: "open", text: "", fact: null, next: null, brief: null, tone: "muted" },
      stack: stackOf.get(pr.number) ?? null,
      ejections: pr.markers.filter((m) => m.kind === "ejected").length,
      failedRuns: pr.spans.filter((s) => (s.kind === "checks" || s.kind === "queue") && s.outcome === "failure").length,
      progress: live?.lanes?.length ? progressOf(buildFlow(live, snap.workflow, snap.jobDurations, now)) : null,
      queueAhead: null,
    };
  });
  applyQueueOrder(rows, now, snap);
  for (const r of rows) {
    const parent = r.pr.stackParent === null ? undefined : prsByNumber.get(r.pr.stackParent);
    r.status = status(r.pr, r.sessions, r.forecast, now, parent, r.queueAhead);
  }
  return rows;
}

/** The board reads top to bottom in the order a PR travels: closest to production first. */
const SECTION_OF: Record<StatusKind, SectionKey> = {
  deploying: "shipping",
  building: "shipping",
  queued: "queue",
  green: "ready",
  checks: "checks",
  failed: "failing",
  ejected: "failing",
  threads: "review",
  working: "working",
  draft: "drafts",
  live: "landed",
  merged: "landed",
  open: "quiet",
  closed: "quiet",
};

const SECTIONS: Array<{ key: SectionKey; title: string; tone: Tone; icon: StatusKind; history: boolean }> = [
  { key: "shipping", title: "Shipping", tone: "ship", icon: "deploying", history: false },
  { key: "queue", title: "Merge queue", tone: "queue", icon: "queued", history: false },
  { key: "ready", title: "Ready, not queued", tone: "ready", icon: "green", history: false },
  { key: "checks", title: "Checks running", tone: "neutral", icon: "checks", history: false },
  { key: "failing", title: "Failing", tone: "danger", icon: "failed", history: false },
  { key: "review", title: "In review", tone: "attention", icon: "threads", history: false },
  { key: "working", title: "Agents working", tone: "neutral", icon: "working", history: false },
  { key: "drafts", title: "Drafts", tone: "muted", icon: "draft", history: false },
  { key: "landed", title: "Shipped", tone: "ship", icon: "live", history: true },
  { key: "quiet", title: "Quiet", tone: "muted", icon: "open", history: true },
];

const sectionOf = (r: Row): SectionKey => SECTION_OF[r.status.kind];

const waitStart = (r: Row): number => ms(lastSpanOf(r.pr, ["ready", "checks", "queue"])?.start ?? r.pr.createdAt);

const SORT: Record<SectionKey, (a: Row, b: Row) => number> = {
  shipping: (a, b) => (a.forecast.landsAt ?? 0) - (b.forecast.landsAt ?? 0),
  queue: (a, b) => (a.pr.queue?.position ?? 99) - (b.pr.queue?.position ?? 99),
  ready: (a, b) => waitStart(a) - waitStart(b),
  checks: (a, b) => (a.forecast.segments[0]?.end ?? 0) - (b.forecast.segments[0]?.end ?? 0),
  failing: (a, b) => Number(a.status.tone !== "danger") - Number(b.status.tone !== "danger") || waitStart(b) - waitStart(a),
  review: (a, b) => b.pr.unresolvedThreads - a.pr.unresolvedThreads,
  working: (a, b) => waitStart(b) - waitStart(a),
  drafts: (a, b) => waitStart(b) - waitStart(a),
  landed: (a, b) => ms(b.pr.mergedAt ?? b.pr.createdAt) - ms(a.pr.mergedAt ?? a.pr.createdAt),
  quiet: (a, b) => ms(b.pr.createdAt) - ms(a.pr.createdAt),
};

/** Stacked PRs stay together, bottom first, in the slot of whichever member sorts first. */
function keepStacksTogether(sorted: Row[]): Row[] {
  const out: Row[] = [];
  const placed = new Set<number>();
  for (const r of sorted) {
    if (placed.has(r.pr.number)) continue;
    const members = r.stack
      ? sorted.filter((m) => m.stack?.root === r.stack!.root).sort((a, b) => a.stack!.depth - b.stack!.depth)
      : [r];
    for (const m of members) {
      out.push(m);
      placed.add(m.pr.number);
    }
  }
  return out;
}

function sectionSummary(key: SectionKey, rows: Row[], now: number): string | null {
  const first = rows[0];
  if (!first) return null;
  if (key === "shipping" || key === "queue") {
    const last = Math.max(...rows.map((r) => r.forecast.landsAt ?? 0));
    return last ? `all live ${formatEta(last, now)}` : null;
  }
  if (key === "ready") return `longest ready for ${formatDuration(now - waitStart(first))}`;
  if (key === "checks") return first.status.next;
  if (key === "failing") {
    const alone = rows.filter((r) => r.status.tone === "danger").length;
    // Counts PRs nobody is on right now, whether they never had an agent or theirs is idle or on another branch.
    return alone ? `${alone} nobody is fixing` : "agents on all of them";
  }
  if (key === "review") return `${rows.reduce((n, r) => n + r.pr.unresolvedThreads, 0)} open threads`;
  if (key === "landed") {
    const lives = rows.map((r) => lastSpanOf(r.pr, ["deploy"])?.end).filter((e): e is string => Boolean(e));
    return lives.length ? `last deploy ${formatClock(Math.max(...lives.map(ms)))}` : null;
  }
  return null;
}

export type GroupBy = "stage" | "conversation" | "none";
export type OrderBy = "merge" | "activity" | "created" | "number";

export const GROUP_LABEL: Record<GroupBy, string> = { stage: "Stage", conversation: "Conversation", none: "No grouping" };
export const ORDER_LABEL: Record<OrderBy, string> = { merge: "Merge status", activity: "Last activity", created: "Created", number: "PR number" };

const lastActivity = (r: Row): number =>
  Math.max(ms(r.pr.markers.at(-1)?.at ?? r.pr.createdAt), ...r.sessions.flatMap((s) => (s.branchActivity[r.pr.branch] ?? []).map((b) => ms(b[1]))));

const isHistory = (r: Row) => sectionOf(r) === "landed" || sectionOf(r) === "quiet";

/** Pipeline position of a row: merge-status order is this, then each section's own order. */
const PIPELINE = new Map(SECTIONS.map((s, i) => [s.key, i]));

function comparator(order: OrderBy): (a: Row, b: Row) => number {
  if (order === "activity") return (a, b) => lastActivity(b) - lastActivity(a);
  if (order === "created") return (a, b) => ms(b.pr.createdAt) - ms(a.pr.createdAt);
  if (order === "number") return (a, b) => b.pr.number - a.pr.number;
  return (a, b) => PIPELINE.get(sectionOf(a))! - PIPELINE.get(sectionOf(b))! || SORT[sectionOf(a)](a, b);
}

const sorted = (rows: Row[], order: OrderBy) => keepStacksTogether(rows.toSorted(comparator(order)));

function stageGroups(rows: Row[], now: number, order: OrderBy): Group[] {
  return SECTIONS.flatMap((s) => {
    const list = sorted(
      rows.filter((r) => sectionOf(r) === s.key),
      order,
    );
    return list.length
      ? [{ ...s, rows: list, summary: sectionSummary(s.key, list, now), explain: SECTION_MEANING[s.key], summaryExplain: SUMMARY_MEANING[s.key] ?? null }]
      : [];
  });
}

function conversationGroups(rows: Row[], order: OrderBy): Group[] {
  const bySession = new Map<string, Row[]>();
  for (const r of rows) {
    const key = r.lead?.id ?? "none";
    const list = bySession.get(key) ?? [];
    list.push(r);
    bySession.set(key, list);
  }
  const groups: Group[] = [...bySession].map(([key, list]) => {
    const session = list[0].lead;
    return {
      key,
      title: session?.title ?? "No session found on this Mac",
      summary: session ? (session.state === "running" ? "working now" : `idle since ${formatClock(ms(session.end))}`) : null,
      explain: session
        ? `PRs this ${TOOL_NAME[session.tool]} session worked on, by the branches it had checked out.`
        : "PRs whose branches no agent session on this Mac has worked on.",
      summaryExplain: null,
      tone: session?.state === "running" ? "live" : "muted",
      icon: "working",
      rows: sorted(list, order),
      history: false,
      session,
    };
  });
  /** Where a conversation sits in the chosen order: its furthest-along, latest, newest or highest-numbered PR. */
  const rank = (list: Row[]): number => {
    if (order === "merge") return Math.min(...list.map((r) => PIPELINE.get(sectionOf(r))!));
    if (order === "activity") return Math.max(...list.map(lastActivity));
    if (order === "created") return Math.max(...list.map((r) => ms(r.pr.createdAt)));
    return Math.max(...list.map((r) => r.pr.number));
  };
  return groups.sort((a, b) => {
    const aNone = a.key === "none";
    const bNone = b.key === "none";
    if (aNone !== bNone) return Number(aNone) - Number(bNone);
    return (
      (order === "merge" ? rank(a.rows) - rank(b.rows) : rank(b.rows) - rank(a.rows)) ||
      Number(b.session?.state === "running") - Number(a.session?.state === "running") ||
      b.rows.length - a.rows.length
    );
  });
}

/** Group and order the board the way Linear's display options do; finished work always folds at the bottom. */
export function groupRows(rows: Row[], now: number, group: GroupBy, order: OrderBy): Group[] {
  if (group === "stage") return stageGroups(rows, now, order);
  const active = rows.filter((r) => !isHistory(r));
  const history = stageGroups(rows.filter(isHistory), now, order);
  if (group === "conversation") return [...conversationGroups(active, order), ...history];
  const all: Group = {
    key: "all",
    title: "Open work",
    summary: null,
    explain: "Every open PR in one list.",
    summaryExplain: null,
    tone: "neutral",
    icon: "open",
    rows: sorted(active, order),
    history: false,
  };
  return [all, ...history];
}

export interface SummaryPr {
  pr: number;
  title: string;
  /** Why it is in this list, in a few words. */
  why: string;
}

export interface Summary {
  needYou: { ready: number; failing: number; review: number; prs: SummaryPr[] };
  next: Array<{ pr: number; at: number; title: string; stage: string }>;
  landed: number;
  landedPrs: SummaryPr[];
  lastDeploy: number | null;
}

/** When a landed PR went live, or merged for one that never deployed. */
const liveAt = (r: Row): number => {
  const d = lastSpanOf(r.pr, ["deploy"]);
  return d?.end && d.outcome === "success" ? ms(d.end) : ms(r.pr.mergedAt ?? r.pr.createdAt);
};

export function summarize(rows: Row[]): Summary {
  const inSection = (k: SectionKey) => rows.filter((r) => sectionOf(r) === k);
  const deploys = rows.flatMap((r) => {
    const d = lastSpanOf(r.pr, ["deploy"]);
    return d?.outcome === "success" && d.end ? [d] : [];
  });
  const ready = inSection("ready");
  const failing = inSection("failing").filter((r) => r.status.tone === "danger");
  const review = inSection("review");
  const item = (r: Row, why: string | null): SummaryPr => ({ pr: r.pr.number, title: r.pr.title, why: why ?? r.status.text });
  const landed = inSection("landed");
  return {
    needYou: {
      ready: ready.length,
      failing: failing.length,
      review: review.length,
      prs: [...ready.map((r) => item(r, r.status.fact)), ...failing.map((r) => item(r, r.status.next)), ...review.map((r) => item(r, r.status.fact))],
    },
    next: rows
      .flatMap((r) =>
        r.forecast.landsAt
          ? [{ pr: r.pr.number, at: r.forecast.landsAt, title: r.pr.title, stage: r.status.text, position: r.pr.queue?.position ?? Number.MAX_SAFE_INTEGER }]
          : [],
      )
      .sort((a, b) => a.at - b.at || a.position - b.position),
    landed: landed.length,
    landedPrs: landed
      .toSorted((a, b) => liveAt(b) - liveAt(a))
      .map((r) => item(r, r.status.kind === "live" ? `live at ${r.status.fact}` : r.status.fact)),
    lastDeploy: deploys.length ? Math.max(...deploys.map((d) => ms(d.end!))) : null,
  };
}

export interface Deploy {
  at: number;
  start: number;
  url: string;
  /** The master commit it deployed, which names the images it shipped. */
  sha: string;
  /** The deploy jobs: web on Cloudflare, backend on the Swarm host. */
  jobs: Lane[];
  prs: Array<{ number: number; title: string }>;
}

/** Every production deploy in the window, with the PRs it shipped, for the marks along the time axis. */
export function deploys(rows: Row[]): Deploy[] {
  const byRun = new Map<number, Deploy>();
  for (const r of rows) {
    const d = lastSpanOf(r.pr, ["deploy"]);
    if (!r.pr.shippedBy || d?.outcome !== "success" || !d.end) continue;
    const entry = byRun.get(r.pr.shippedBy.runId) ?? { at: ms(d.end), start: ms(d.start), url: r.pr.shippedBy.url, sha: r.pr.shippedBy.sha, jobs: d.lanes ?? [], prs: [] };
    entry.prs.push({ number: r.pr.number, title: r.pr.title });
    byRun.set(r.pr.shippedBy.runId, entry);
  }
  return [...byRun.values()].sort((a, b) => a.at - b.at);
}

/** At least this much past and future stays in view, so a quiet board still shows where now is. */
const FIT_MIN_PAST = 60 * 60_000;
const FIT_MIN_FUTURE = 20 * 60_000;
/** A PR stuck open for days should not squeeze everything else into a sliver. */
const FIT_MAX_PAST = 12 * 60 * 60_000;
const FIT_MARGIN = 0.02;

/** The time range the board opens on: from the oldest work still in progress to the last expected live time. */
export function fitWindow(rows: Row[], now: number): { from: number; to: number } {
  const active = rows.filter((r) => !isHistory(r));
  // An empty filter is a valid board: show a readable slice of now instead of an infinite range.
  if (!active.length) return { from: now - FIT_MIN_PAST, to: now + FIT_MIN_FUTURE };
  const starts = active.map((r) => Math.min(ms(r.pr.createdAt), ...r.pr.spans.map((s) => ms(s.start))));
  const ends = active.flatMap((r) => r.forecast.segments.map((s) => s.end));
  const from = Math.max(now - FIT_MAX_PAST, Math.min(now - FIT_MIN_PAST, ...starts));
  const to = Math.max(now + FIT_MIN_FUTURE, ...ends);
  const pad = (to - from) * FIT_MARGIN;
  return { from: from - pad, to: to + pad };
}
