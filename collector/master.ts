// What a master run did with the commits it carried: which run put a merged PR live, and which only tried.
import { matchScore } from "../src/lib/flow.ts";
import type { Outcome, WorkflowJob } from "../src/model.ts";
import type { GhJob, GhRun } from "./github.ts";

/** The jobs that put code on production: web on Cloudflare, the backend on Swarm. Their follow-ups (SEO pings) deploy nothing. */
export const DEPLOY_JOB = /trigger-deploy \/ deploy$|^deploy-web( \/ deploy-production)?$/;
/** The ci.yml jobs those deploys run under, so a deploy that never started can be traced to what stopped it. */
const DEPLOY_PARENTS = ["deploy-web", "trigger-build"];

export function outcome(status: string, conclusion: string | null): Outcome {
  if (status === "queued" || status === "waiting" || status === "pending") return "queued";
  if (status !== "completed") return "running";
  if (conclusion === "success") return "success";
  if (conclusion === "cancelled" || conclusion === "skipped") return "cancelled";
  return "failure";
}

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

/** A deploy that did not happen because a job it needs failed: the image build broke, so the backend never deployed. */
function deployBlocked(jobs: GhJob[], workflow: WorkflowJob[]): boolean {
  const byId = new Map(workflow.map((d) => [d.id, d]));
  const has = (def: WorkflowJob, test: (j: GhJob) => boolean) => jobs.some((j) => matchScore(j.name, def.bases) > 0 && test(j));
  const broke = (id: string, seen: Set<string>): boolean => {
    const def = byId.get(id);
    if (!def || seen.has(id)) return false;
    seen.add(id);
    return has(def, (j) => outcome(j.status, j.conclusion) === "failure") || def.needs.some((n) => broke(n, seen));
  };
  return DEPLOY_PARENTS.some((id) => {
    const def = byId.get(id);
    return def !== undefined && !has(def, (j) => DEPLOY_JOB.test(j.name) && j.conclusion === "success") && broke(id, new Set());
  });
}

/**
 * Whether a master run shipped the commits it carried. The run's own conclusion is not the answer: a side job can fail
 * after everything deployed, and a deploy that finds a newer push on master goes green in seconds without deploying.
 * "success" includes a run with nothing to deploy; "cancelled" means a newer push took over.
 */
export function shipVerdict(run: GhRun, jobs: GhJob[], workflow: WorkflowJob[], nextPushAt: string | null): Outcome {
  if (run.status !== "completed") return outcome(run.status, null);
  if (run.conclusion === "cancelled") return "cancelled";
  const deploy = deployWindow(jobs);
  if (nextPushAt && deploy?.jobs.some((j) => j.started_at! >= nextPushAt)) return "cancelled";
  if (run.conclusion === "success") return "success";
  if (deploy && deploy.outcome !== "success") return "failure";
  return !workflow.length || deployBlocked(jobs, workflow) ? "failure" : "success";
}

export interface MasterRun {
  run: GhRun;
  verdict: Outcome;
}

/** Every master run in the window, oldest first, with what it did for the commits it carried. */
export function masterRuns(runs: GhRun[], jobsByRun: Record<number, GhJob[]>, workflow: WorkflowJob[]): MasterRun[] {
  const pushes = runs.filter((r) => r.event === "push" && r.head_branch === "master").sort((a, b) => a.created_at.localeCompare(b.created_at));
  return pushes.map((run, i) => ({ run, verdict: shipVerdict(run, jobsByRun[run.id] ?? [], workflow, pushes[i + 1]?.created_at ?? null) }));
}

/**
 * The master run that ships a merged PR, and the earlier ones that tried. CI builds from the last commit that fully
 * shipped, so each run carries everything before it that has not: the first one to ship from the PR's own run onward
 * put it live, however the ones before it failed. Until one does, the newest run that was not replaced says where it is.
 */
export function shippingRun(masters: MasterRun[], sha: string, mergedAt: string | null, windowStart: string): { ship: MasterRun; tried: MasterRun[] } | null {
  // The merge queue lands several PRs in one go and master may build only the newest commit, so a PR without a run of
  // its own starts at the first run after it merged. Before the window that run is not loaded, and a later one is not it.
  let own = masters.findIndex((m) => m.run.head_sha === sha);
  if (own < 0 && mergedAt && mergedAt >= windowStart) own = masters.findIndex((m) => m.run.created_at >= mergedAt);
  if (own < 0) return null;
  const carried = masters.slice(own);
  const ship = carried.find((m) => m.verdict === "success") ?? carried.findLast((m) => m.verdict !== "cancelled") ?? carried[0];
  const before = carried.slice(0, carried.indexOf(ship));
  return { ship, tried: before.filter((m, i) => i === 0 || m.verdict !== "cancelled") };
}
