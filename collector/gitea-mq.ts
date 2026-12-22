// gaia's merge queue is gitea-mq, not GitHub's: a label asks for it, a check on the PR's head says where it is, and each
// batch builds on a branch of its own. This reads those into the same queue entry and events GitHub's queue has.
import type { Pr } from "../src/model.ts";
import type { GhRun, GqlPr } from "./github.ts";

export const QUEUE_APP_ID = 6304469;
export const QUEUE_CHECK = "gitea-mq";
export const QUEUE_LABEL = "merge-queue";
export const QUEUE_BOT = "gaia-merge-queue";

const BATCH_BRANCH = /^gitea-mq\/batch\/(\d+)$/;
const TESTING = /^Testing batch #(\d+)/;
const QUEUED = /^Queued \(position #(\d+)\)/;
const LANDING = /^(?:Merged|Merging stack) via batch #(\d+)/;
/** The queue comments a second after it takes its label off. */
const COMMENT_NEAR_MS = 2 * 60_000;

export const isBatchRun = (r: GhRun): boolean => r.event === "push" && BATCH_BRANCH.test(r.head_branch);

const checkOf = (g: GqlPr) => g.commits?.nodes[0]?.commit.checkSuites.nodes.flatMap((s) => s.checkRuns.nodes)[0] ?? null;

/** The run testing (or that tested) the batch this PR is in; a batch is rebuilt on its branch, so the newest is the one that counts. */
export function batchRun(g: GqlPr, runs: GhRun[]): { batch: number; run: GhRun | null } | null {
  const summary = checkOf(g)?.summary ?? "";
  const batch = Number((TESTING.exec(summary) ?? LANDING.exec(summary))?.[1]);
  if (!batch) return null;
  const run = runs.filter((r) => isBatchRun(r) && r.head_branch === `gitea-mq/batch/${batch}`).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return { batch, run: run ?? null };
}

/** The PR's place in the queue in GitHub's own words, or null when it is not in it. Order across PRs is set by `orderQueue`. */
export function queueEntry(g: GqlPr, runs: GhRun[]): Pr["queue"] {
  if (g.state !== "OPEN" || g.isDraft) return null;
  const check = checkOf(g);
  const summary = check?.summary ?? "";
  const inBatch = batchRun(g, runs);
  if (inBatch && (check?.status !== "COMPLETED" || LANDING.test(summary))) {
    const run = inBatch.run;
    const state = !run || (run.status === "completed" && run.conclusion !== "success") ? "QUEUED" : run.status === "completed" ? "MERGEABLE" : "AWAITING_CHECKS";
    return { position: 0, state, etaSeconds: null, batch: inBatch.batch };
  }
  if (check?.status !== "COMPLETED" && QUEUED.test(summary)) return { position: 0, state: "QUEUED", etaSeconds: null };
  return null;
}

/** Labelled for the queue but not in it: the queue's own reason, or null when it is not waiting to be let in. */
export function heldBy(g: GqlPr): string | null {
  if (g.state !== "OPEN" || !g.labels?.nodes.some((l) => l.name === QUEUE_LABEL)) return null;
  const check = checkOf(g);
  return check && check.status !== "COMPLETED" && check.summary ? check.summary : "waiting for the queue to pick it up";
}

/** Batches merge in number order and the PRs still waiting follow in the order they were added. */
export function orderQueue(prs: Pr[]): void {
  const added = (p: Pr) => p.markers.findLast((m) => m.kind === "enqueued")?.at ?? "";
  prs
    .filter((p) => p.queue && p.queue.position === 0)
    .sort((a, b) => (a.queue!.batch ?? Infinity) - (b.queue!.batch ?? Infinity) || added(a).localeCompare(added(b)) || a.number - b.number)
    .forEach((p, i) => (p.queue!.position = i + 1));
}

export interface QueueEvent {
  kind: "enqueued" | "ejected";
  at: string;
  label: string;
  /** The batch commit that failed, for an ejection that names one. */
  sha: string | null;
}

/** When the PR was added to the queue and when the queue threw it out, and why. A person taking the label off is neither. */
export function queueEvents(g: GqlPr): QueueEvent[] {
  return g.timelineItems.nodes.flatMap((t): QueueEvent[] => {
    if (t.label?.name !== QUEUE_LABEL) return [];
    if (t.__typename === "LabeledEvent") return [{ kind: "enqueued", at: t.createdAt, label: "added to merge queue", sha: null }];
    if (t.__typename !== "UnlabeledEvent" || t.actor?.login !== QUEUE_BOT) return [];
    const body = (g.comments?.nodes ?? []).find(
      (c) => c.author?.login === QUEUE_BOT && Math.abs(Date.parse(c.createdAt) - Date.parse(t.createdAt)) < COMMENT_NEAR_MS,
    )?.body;
    const job = body && /^- \[([^\]]+)\]/m.exec(body)?.[1];
    const reason = body && /Removed from merge queue: ([^\n]+)/.exec(body)?.[1];
    return [
      {
        kind: "ejected",
        at: t.createdAt,
        label: `ejected: ${job ? `${job} failed` : (reason ?? "the queue gave no reason")}`,
        sha: (body && /`([0-9a-f]{40})`/.exec(body)?.[1]) || null,
      },
    ];
  });
}
