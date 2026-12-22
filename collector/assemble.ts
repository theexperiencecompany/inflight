import { calibration, errorBand, samples } from "../src/lib/backtest.ts";
import { agentOnBranch } from "../src/lib/tools.ts";
import { type EstimateLog, track } from "./accuracy.ts";
import type { Lane, LocalBranch, Marker, NeedsYou, Outcome, Pr, Registry, Session, Snapshot, Span, StageMedians, WorkflowJob } from "../src/model.ts";
import type { GhJob, GhRun, GqlPr } from "./github.ts";
import type { LocalEvent } from "./sessions.ts";
import { REPO } from "./repo.ts";

export { REPO };
const QUEUE_BRANCH = /^gh-readonly-queue\/master\/pr-(\d+)-([0-9a-f]{40})$/;
const DEPLOY_JOB = /trigger-deploy \/ deploy$|^deploy-web/;

/**
 * A master run's deploy as one stretch: from the first deploy job's start to the last one's end, across web on
 * Cloudflare and the backend on Swarm. Skipped jobs never deployed anything and are left out; null when none ran.
 */
export function deployWindow(jobs: GhJob[]): { start: string; end: string | null; outcome: Outcome; jobs: GhJob[] } | null {
  const ran = jobs.filter((j) => DEPLOY_JOB.test(j.name) && j.started_at && j.conclusion !== "skipped");
  if (!ran.length) return null;
  const outcomes = ran.map((j) => outcome(j.status, j.conclusion));
  const done = ran.every((j) => j.completed_at);
  return {
    start: ran.map((j) => j.started_at!).sort()[0],
    end: done ? ran.map((j) => j.completed_at!).sort().at(-1)! : null,
    outcome: outcomes.includes("failure") ? "failure" : outcomes.includes("running") || outcomes.includes("queued") ? "running" : outcomes.includes("cancelled") ? "cancelled" : "success",
    jobs: ran,
  };
}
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

export function outcome(status: string, conclusion: string | null): Outcome {
  if (status === "queued" || status === "waiting" || status === "pending") return "queued";
  if (status !== "completed") return "running";
  if (conclusion === "success") return "success";
  if (conclusion === "cancelled" || conclusion === "skipped") return "cancelled";
  return "failure";
}

function lanes(jobs: GhJob[]): Lane[] {
  return jobs
    .flatMap((j) =>
      j.conclusion !== "skipped" && j.started_at
        ? [{ name: j.name, start: j.started_at, end: j.completed_at, outcome: outcome(j.status, j.conclusion), url: j.html_url }]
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
  master: GhRun | null;
}

function buildPr(
  g: GqlPr,
  runs: GhRun[],
  jobsByRun: Record<number, GhJob[]>,
  groupHeadToPr: Map<string, number>,
  sessions: LocalData,
): Built {
  const spans: Span[] = [];
  const markers: Marker[] = [{ kind: "opened", at: g.createdAt, label: "PR opened", ok: true }];
  const jobs = (r: GhRun) => jobsByRun[r.id] ?? [];

  const prRuns = runs
    .filter((r) => r.event === "pull_request" && r.head_branch === g.headRefName)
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
  const inQueue = g.mergeQueueEntry !== null;
  const lastGreen = greenChecks.at(-1);
  const lastCi = [...spans.filter((s) => s.kind === "checks" || s.kind === "queue")].sort((a, b) => a.start.localeCompare(b.start)).at(-1);
  const waitingToQueue =
    g.state === "OPEN" && !g.isDraft && !inQueue && lastGreen !== undefined && lastCi === lastGreen && lastGreen.end! > previousEnqueue;
  if (waitingToQueue)
    spans.push({ kind: "ready", start: lastGreen.end!, end: null, outcome: "running", label: "Ready, not queued" });

  let master: GhRun | null = null;
  if (g.mergeCommit && g.state === "MERGED") {
    // The merge queue lands several PRs in one push and master builds only the newest commit, so a PR without a run
    // of its own ships in the first master run that started at or after it merged.
    const pushes = runs.filter((r) => r.event === "push" && r.head_branch === "master").sort((a, b) => a.created_at.localeCompare(b.created_at));
    const own =
      pushes.find((r) => r.head_sha === g.mergeCommit!.oid) ??
      (g.mergedAt ? (pushes.find((r) => r.created_at >= g.mergedAt!) ?? null) : null);
    // Master cancels a run a newer push supersedes; the newer run builds this commit too and is the one that ships it.
    master = own?.conclusion === "cancelled" ? (pushes.find((r) => r.created_at > own.created_at && r.conclusion !== "cancelled") ?? own) : own;
    // A failed deploy leaves the commit on master, so the first later run that deploys green ships it.
    const failed = master !== null && deployWindow(jobs(master))?.outcome === "failure" ? master : null;
    if (failed) master = pushes.find((r) => r.created_at > failed.created_at && deployWindow(jobs(r))?.outcome === "success") ?? failed;
    for (const superseded of [own, failed])
      if (superseded && master && superseded !== master)
        spans.push({
          kind: "verify",
          start: superseded.run_started_at,
          end: runEnd(superseded, jobs(superseded)),
          outcome: outcome(superseded.status, superseded.conclusion),
          label: "Master build",
          url: superseded.html_url,
          lanes: lanes(jobs(superseded)),
        });
    if (master) {
      const mj = jobs(master);
      const deploy = deployWindow(mj);
      const verifyEnd = deploy?.start ?? runEnd(master, mj);
      spans.push({
        kind: "verify",
        start: master.run_started_at,
        end: verifyEnd,
        outcome: deploy ? "success" : outcome(master.status, master.conclusion),
        label: "Master build",
        url: master.html_url,
        lanes: lanes(mj.filter((j) => !DEPLOY_JOB.test(j.name))),
      });
      if (deploy) {
        spans.push({
          kind: "deploy",
          start: deploy.start,
          end: deploy.end,
          outcome: deploy.outcome,
          label: "Deploy",
          url: master.html_url,
          lanes: lanes(deploy.jobs),
        });
        if (deploy.end && deploy.outcome === "success") markers.push({ kind: "deployed", at: deploy.end, label: "live in production", ok: true });
      }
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

  // An outdated thread points at code that is gone; only live, unresolved ones ask anything of anyone.
  const unresolved = g.reviewThreads.nodes.filter((t) => !t.isResolved && !t.isOutdated).length;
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
      queue: g.mergeQueueEntry
        ? { position: g.mergeQueueEntry.position, state: g.mergeQueueEntry.state, etaSeconds: g.mergeQueueEntry.estimatedTimeToMerge }
        : null,
      spans: spans.sort((a, b) => a.start.localeCompare(b.start)),
      markers: markers.sort((a, b) => a.at.localeCompare(b.at)),
      sessionIds,
      needsYou,
      shippedBy: null,
      local: null,
    },
    master,
  };
}

/** Which PRs each master run shipped together; buildPr already chose the run that ships each one. */
function linkShipping(built: Built[]): void {
  const shipper = new Map(built.flatMap((b) => (b.master ? [[b.pr.number, b.master] as const] : [])));
  for (const b of built) {
    const ship = shipper.get(b.pr.number);
    if (!ship) continue;
    const withPrs = [...shipper].flatMap(([n, r]) => (r.id === ship.id && n !== b.pr.number ? [n] : []));
    b.pr.shippedBy = { runId: ship.id, sha: ship.head_sha, url: ship.html_url, withPrs, outcome: outcome(ship.status, ship.conclusion) };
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

/** One snapshot from the two halves: GitHub's runs and PRs, and this Mac's agents and worktrees. */
export function assemble(gh: GithubData, local: LocalData, githubError: string | null, log: EstimateLog | null): Snapshot {
  const since = new Date(gh.sinceMs).toISOString();
  const groupHeadToPr = new Map<string, number>();
  for (const r of gh.runs) {
    const m = QUEUE_BRANCH.exec(r.head_branch);
    if (m) groupHeadToPr.set(r.head_sha, Number(m[1]));
  }
  const built = gh.gql.map((g) => buildPr(g, gh.runs, gh.jobsByRun, groupHeadToPr, local));
  linkShipping(built);
  const prs = built.flatMap(({ pr: p }) =>
    !p.branch.startsWith(RELEASE_BRANCH_PREFIX) && (p.spans.length > 0 || p.markers.some((m) => m.at >= since) || p.sessionIds.length > 0) ? [p] : [],
  );
  linkStacks(prs);
  for (const p of prs) if (p.state === "open") p.local = local.branches[p.branch] ?? null;
  dropMergedQueueParents(prs);
  const linked = new Set(prs.flatMap((p) => p.sessionIds));
  const durations = jobDurations(prs);
  const replay = samples({ prs, workflow: gh.workflow, jobDurations: durations });
  const etaFactor = calibration(replay);
  const now = Date.now();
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
  };
  if (log) snap.accuracy = track(log, snap, now);
  return snap;
}
