import { calibration, errorBand, samples } from "../src/lib/backtest.ts";
import { agentOnBranch } from "../src/lib/tools.ts";
import { type EstimateLog, track } from "./accuracy.ts";
import { batchRun, heldBy, orderQueue, queueEntry, queueEvents } from "./gitea-mq.ts";
import { emptyShipLog, recordShips } from "./ship-log.ts";
import { DEPLOY_JOB, deployWindow, type MasterRun, masterRuns, outcome, shippingRun } from "./master.ts";
import type { Lane, LocalBranch, Marker, NeedsYou, Pr, Registry, Session, ShipLog, Snapshot, Span, StageMedians, WorkflowJob } from "../src/model.ts";
import type { GhJob, GhRun, GqlPr } from "./github.ts";
import type { LocalEvent } from "./sessions.ts";
import { REPO } from "./repo.ts";

export { REPO };
const QUEUE_BRANCH = /^gh-readonly-queue\/master\/pr-(\d+)-([0-9a-f]{40})$/;
const RELEASE_BRANCH_PREFIX = "release-please--";

/** Everything GitHub contributes to a snapshot, collected on the server. */
export interface GithubData {
  sinceMs: number;
  gql: GqlPr[];
  runs: GhRun[];
  jobsByRun: Record<number, GhJob[]>;
  stats: { medians: StageMedians; p90: StageMedians };
  workflow: WorkflowJob[];
  /** When this was last confirmed against GitHub: a full read or a webhook patch. */
  fetchedAt: string;
  /** The production images each master commit built, and which of them are live, read from GHCR. */
  registry: Registry;
}

/** Everything this Mac contributes: agent sessions, what they ran, and each worktree's branch state. Plain JSON, so it can be posted. */
export interface LocalData {
  collectedAt: string;
  sessions: Session[];
  branchesBySession: Record<string, string[]>;
  prsBySession: Record<string, number[]>;
  localEvents: LocalEvent[];
  branches: Record<string, LocalBranch>;
}

function lanes(jobs: GhJob[]): Lane[] {
  return jobs
    .flatMap((j) =>
      j.conclusion !== "skipped" && j.started_at
        ? [{ name: j.name, queued: j.created_at, start: j.started_at, end: j.completed_at, outcome: outcome(j.status, j.conclusion), url: j.html_url }]
        : [],
    )
    .sort((a, b) => a.start.localeCompare(b.start));
}

export function runEnd(run: GhRun, jobs: GhJob[]): string | null {
  if (run.status !== "completed") return null;
  const ends = jobs.map((j) => j.completed_at).filter((e): e is string => Boolean(e));
  return ends.length ? ends.sort().at(-1)! : run.updated_at;
}

export function quantile(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = values.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function runSpan(kind: Span["kind"], run: GhRun, jobs: GhJob[], label: string): Span {
  return {
    kind,
    start: run.run_started_at,
    end: runEnd(run, jobs),
    outcome: outcome(run.status, run.conclusion),
    label: run.run_attempt > 1 ? `${label} (attempt ${run.run_attempt})` : label,
    url: run.html_url,
    lanes: lanes(jobs),
    skipped: jobs.flatMap((j) => (j.conclusion === "skipped" ? [j.name] : [])),
  };
}

interface Built {
  pr: Pr;
  ship: MasterRun | null;
}

function buildPr(
  g: GqlPr,
  runs: GhRun[],
  jobsByRun: Record<number, GhJob[]>,
  groupHeadToPr: Map<string, number>,
  sessions: LocalData,
  masters: MasterRun[],
  windowStart: string,
): Built {
  const spans: Span[] = [];
  const markers: Marker[] = [{ kind: "opened", at: g.createdAt, label: "PR opened", ok: true }];
  const jobs = (r: GhRun) => jobsByRun[r.id] ?? [];

  const prRuns = runs
    .filter((r) => r.event === "pull_request" && r.head_branch === g.headRefName && r.created_at >= g.createdAt)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const r of prRuns) {
    markers.push({ kind: "push", at: r.created_at, label: `pushed ${r.head_sha.slice(0, 7)}`, ok: true });
    spans.push(runSpan("checks", r, jobs(r), "PR checks"));
  }

  const queueRuns = runs
    .filter((r) => r.event === "merge_group" && QUEUE_BRANCH.exec(r.head_branch)?.[1] === String(g.number))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const r of queueRuns) {
    const base = QUEUE_BRANCH.exec(r.head_branch)![2];
    const span = runSpan("queue", r, jobs(r), "Merge queue");
    const behind = groupHeadToPr.get(base);
    if (behind) span.behindPr = behind;
    spans.push(span);
  }
  const batch = batchRun(g, runs);
  if (batch?.run) spans.push(runSpan("queue", batch.run, jobs(batch.run), `Merge queue, batch ${batch.batch}`));
  for (const e of queueEvents(g)) {
    markers.push({ kind: e.kind, at: e.at, label: e.label, ok: e.kind === "enqueued" });
    const failed = e.sha && runs.find((r) => r.head_sha === e.sha);
    // The queue cancels the rest of a batch at its first failure, so the run it failed in reads as cancelled.
    if (failed && failed.id !== batch?.run?.id) spans.push({ ...runSpan("queue", failed, jobs(failed), "Merge queue"), outcome: "failure" });
  }

  for (const t of g.timelineItems.nodes) {
    if (t.__typename === "AddedToMergeQueueEvent")
      markers.push({ kind: "enqueued", at: t.createdAt, label: "added to merge queue", ok: true });
    if (t.__typename === "RemovedFromMergeQueueEvent" && t.reason?.toLowerCase() !== "merged")
      markers.push({ kind: "ejected", at: t.createdAt, label: `ejected: ${(t.reason ?? "unknown").toLowerCase().replaceAll("_", " ")}`, ok: false });
    if (t.__typename === "MergedEvent") markers.push({ kind: "merged", at: t.createdAt, label: "merged", ok: true });
  }

  // Green checks waiting for someone to queue them is the one stretch that is on the founder.
  const greenChecks = spans.filter((s) => s.kind === "checks" && s.outcome === "success" && s.end);
  const enqueues = markers.flatMap((m) => (m.kind === "enqueued" ? [m.at] : [])).sort();
  let previousEnqueue = "";
  for (const at of enqueues) {
    const green = greenChecks.filter((s) => s.end! <= at).at(-1);
    if (green && green.end! > previousEnqueue)
      spans.push({ kind: "ready", start: green.end!, end: at, outcome: "success", label: "Ready, not queued" });
    previousEnqueue = at;
  }
  // An outdated thread points at code that is gone; only live, unresolved ones ask anything of anyone.
  const unresolved = g.reviewThreads.nodes.filter((t) => !t.isResolved && !t.isOutdated).length;
  const queue = g.mergeQueueEntry
    ? { position: g.mergeQueueEntry.position, state: g.mergeQueueEntry.state, etaSeconds: g.mergeQueueEntry.estimatedTimeToMerge }
    : queueEntry(g, runs);
  const held = queue ? null : heldBy(g);
  const lastGreen = greenChecks.at(-1);
  const lastCi = [...spans.filter((s) => s.kind === "checks" || s.kind === "queue")].sort((a, b) => a.start.localeCompare(b.start)).at(-1);
  const ejectedAt = markers.flatMap((m) => (m.kind === "ejected" ? [m.at] : [])).sort().at(-1) ?? "";
  // The queue turns away a PR with open threads or a conflict, so neither is ready however green its checks are.
  const waitingToQueue =
    g.state === "OPEN" &&
    !g.isDraft &&
    !queue &&
    !held &&
    !unresolved &&
    g.mergeStateStatus !== "DIRTY" &&
    lastGreen !== undefined &&
    lastCi === lastGreen &&
    lastGreen.end! > ejectedAt;
  if (waitingToQueue)
    spans.push({ kind: "ready", start: lastGreen.end! > previousEnqueue ? lastGreen.end! : previousEnqueue, end: null, outcome: "running", label: "Ready, not queued" });

  const shipping = g.mergeCommit && g.state === "MERGED" ? shippingRun(masters, g.mergeCommit.oid, g.mergedAt, windowStart) : null;
  for (const { run, verdict } of shipping?.tried ?? [])
    spans.push({
      kind: "verify",
      start: run.run_started_at,
      end: runEnd(run, jobs(run)),
      outcome: verdict,
      label: "Master build",
      url: run.html_url,
      lanes: lanes(jobs(run)),
    });
  if (shipping) {
    const { run, verdict } = shipping.ship;
    const mj = jobs(run);
    const deploy = deployWindow(mj);
    spans.push({
      kind: "verify",
      start: run.run_started_at,
      end: deploy?.start ?? runEnd(run, mj),
      outcome: verdict === "failure" && deploy?.outcome !== "failure" ? "failure" : deploy ? "success" : outcome(run.status, run.conclusion),
      label: "Master build",
      url: run.html_url,
      lanes: lanes(mj.filter((j) => !DEPLOY_JOB.test(j.name))),
    });
    if (deploy) {
      // Web can be done while the backend's images still build, and its deploy is not listed until they are: the
      // deploy is over when the run is.
      const going = run.status !== "completed" && deploy.outcome !== "failure";
      spans.push({
        kind: "deploy",
        start: deploy.start,
        end: going ? null : deploy.end,
        outcome: going ? "running" : deploy.outcome,
        label: "Deploy",
        url: run.html_url,
        lanes: lanes(deploy.jobs),
      });
      if (verdict === "success" && deploy.end) markers.push({ kind: "deployed", at: deploy.end, label: "live in production", ok: true });
    }
  }

  const sessionIds = sessions.sessions.flatMap((s) =>
    sessions.branchesBySession[s.id]?.includes(g.headRefName) || sessions.prsBySession[s.id]?.includes(g.number) ? [s.id] : [],
  );
  for (const e of sessions.localEvents) {
    if (e.branch !== g.headRefName) continue;
    markers.push({ kind: e.kind, at: e.at, label: e.label, ok: e.ok, durationMs: e.durationMs });
    if (e.durationMs > 60_000)
      spans.push({
        kind: "local",
        start: e.at,
        end: new Date(Date.parse(e.at) + e.durationMs).toISOString(),
        outcome: e.ok ? "success" : "failure",
        label: e.label,
      });
  }

  const needsYou: NeedsYou[] = [];
  const open = g.state === "OPEN" && !g.isDraft;
  const onPr = new Set(sessionIds);
  const agentLive = agentOnBranch(
    sessions.sessions.filter((s) => onPr.has(s.id)),
    g.headRefName,
    sessions.branches[g.headRefName] ?? null,
  );
  if (waitingToQueue) needsYou.push("ready-to-merge");
  if (open && lastCi?.outcome === "failure" && !agentLive) needsYou.push("failed-unattended");
  if (open && unresolved > 0) needsYou.push("review-threads");

  return {
    pr: {
      number: g.number,
      title: g.title,
      url: g.url,
      author: g.author?.login ?? "",
      branch: g.headRefName,
      base: g.baseRefName,
      state: g.state === "MERGED" ? "merged" : g.state === "CLOSED" ? "closed" : "open",
      isDraft: g.isDraft,
      createdAt: g.createdAt,
      mergedAt: g.mergedAt,
      additions: g.additions,
      deletions: g.deletions,
      changedFiles: g.changedFiles,
      stackParent: null,
      stackChildren: [],
      mergeState: g.mergeStateStatus,
      unresolvedThreads: unresolved,
      queue,
      queueHeld: held,
      spans: spans.sort((a, b) => a.start.localeCompare(b.start)),
      markers: markers.sort((a, b) => a.at.localeCompare(b.at)),
      sessionIds,
      needsYou,
      shippedBy: null,
      local: null,
    },
    ship: shipping?.ship ?? null,
  };
}

/** Which PRs each master run shipped together; buildPr already chose the run that ships each one. */
function linkShipping(built: Built[]): void {
  for (const b of built) {
    if (!b.ship) continue;
    const { run, verdict } = b.ship;
    const withPrs = built.flatMap((o) => (o !== b && o.ship?.run.id === run.id ? [o.pr.number] : []));
    b.pr.shippedBy = { runId: run.id, sha: run.head_sha, url: run.html_url, withPrs, outcome: verdict };
  }
}

/** A stack is open work: a merged or closed PR is never a member, so a landed parent or dead child drops out. */
function linkStacks(prs: Pr[]): void {
  const open = prs.filter((p) => p.state === "open");
  const byBranch = new Map(open.map((p) => [p.branch, p]));
  for (const p of open) {
    if (p.base === "master") continue;
    const parent = byBranch.get(p.base);
    if (!parent) continue;
    p.stackParent = parent.number;
    parent.stackChildren.push(p.number);
  }
}

/** Every green job's duration in the window, by "stage:job name", shortest first. */
function jobDurations(prs: Pr[]): Record<string, number[]> {
  const byKey = new Map<string, number[]>();
  for (const p of prs)
    for (const s of p.spans)
      for (const l of s.lanes ?? []) {
        if (l.outcome !== "success" || !l.end) continue;
        const key = `${s.kind}:${l.name}`;
        const list = byKey.get(key) ?? [];
        list.push(Math.round((Date.parse(l.end) - Date.parse(l.start)) / 1000));
        byKey.set(key, list);
      }
  return Object.fromEntries([...byKey].map(([key, secs]) => [key, secs.sort((a, b) => a - b)]));
}

/** A queue run is only "behind" a PR whose group was still unmerged when the run started. */
function dropMergedQueueParents(prs: Pr[]): void {
  const mergedAt = new Map(prs.map((p) => [p.number, p.mergedAt]));
  for (const p of prs)
    for (const s of p.spans) {
      if (s.behindPr === undefined) continue;
      const m = mergedAt.get(s.behindPr);
      if (m && m <= s.start) delete s.behindPr;
    }
}

/** Nothing from the Mac in this long means it is asleep or offline, and so are the agents on it. */
const LOCAL_GONE_MS = 5 * 60_000;

/** The Mac's last report, without claiming its agents are still at work once it has gone quiet. */
function onlyCurrent(local: LocalData, now: number): LocalData {
  if (now - Date.parse(local.collectedAt) < LOCAL_GONE_MS) return local;
  return {
    ...local,
    sessions: local.sessions.map((s) => (s.state === "running" ? { ...s, state: "idle" } : s)),
    branches: Object.fromEntries(Object.entries(local.branches).map(([b, v]) => [b, { ...v, agentCommands: [] }])),
  };
}

/** One snapshot from the two halves: GitHub's runs and PRs, and this Mac's agents and worktrees. */
export function assemble(gh: GithubData, reported: LocalData, githubError: string | null, log: EstimateLog | null, ships: ShipLog = emptyShipLog()): Snapshot {
  const since = new Date(gh.sinceMs).toISOString();
  const groupHeadToPr = new Map<string, number>();
  for (const r of gh.runs) {
    const m = QUEUE_BRANCH.exec(r.head_branch);
    if (m) groupHeadToPr.set(r.head_sha, Number(m[1]));
  }
  const now = Date.now();
  recordShips(ships, gh.gql, gh.sinceMs, gh.fetchedAt, now);
  const local = onlyCurrent(reported, now);
  const masters = masterRuns(gh.runs, gh.jobsByRun, gh.workflow);
  const built = gh.gql.map((g) => buildPr(g, gh.runs, gh.jobsByRun, groupHeadToPr, local, masters, since));
  linkShipping(built);
  const prs = built.flatMap(({ pr: p }) =>
    !p.branch.startsWith(RELEASE_BRANCH_PREFIX) && (p.spans.length > 0 || p.markers.some((m) => m.at >= since) || p.sessionIds.length > 0) ? [p] : [],
  );
  linkStacks(prs);
  orderQueue(prs);
  for (const p of prs) if (p.state === "open") p.local = local.branches[p.branch] ?? null;
  dropMergedQueueParents(prs);
  const linked = new Set(prs.flatMap((p) => p.sessionIds));
  const durations = jobDurations(prs);
  const replay = samples({ prs, workflow: gh.workflow, jobDurations: durations });
  const etaFactor = calibration(replay);
  const snap: Snapshot = {
    generatedAt: new Date(now).toISOString(),
    windowStart: since,
    repo: REPO,
    prs,
    sessions: local.sessions.filter((s) => linked.has(s.id) || s.end >= since),
    medians: gh.stats.medians,
    p90: gh.stats.p90,
    workflow: gh.workflow,
    jobDurations: durations,
    etaFactor,
    etaBand: errorBand(replay, etaFactor),
    sources: { githubAt: gh.fetchedAt, localAt: local.collectedAt, githubError },
    accuracy: { live: null, checks: null },
    registry: gh.registry,
    ships,
  };
  if (log) snap.accuracy = track(log, snap, now);
  return snap;
}
