import type { Pr, Session, StageKind } from "../model.ts";
import type { SectionKey, Status } from "./derive.ts";
import { workingOn } from "./tools.ts";

/** What a section holds and why it is on the board, for the hover on its header. */
export const SECTION_MEANING: Record<SectionKey, string> = {
  shipping: "Merged into master. Master builds the merge commit, then deploys it to production.",
  queue: "In the merge queue: each batch is tested on top of master and the batches ahead, then merged in order.",
  ready: "Checks passed and nothing blocks them, but nobody has added them to the merge queue yet.",
  checks: "CI is running on the latest push.",
  failing: "The latest CI run or merge-queue run failed. Red means no agent on this Mac has the branch open.",
  review: "Unresolved review threads hold these back.",
  working: "No CI to show, but an agent is on the branch right now. A PR with CI running sits with its CI; its agent chip says \"working\" there.",
  drafts: "Drafts: GitHub will not queue them until they are marked ready.",
  landed: "Live in production, newest first.",
  quiet: "Open, but nothing has happened on them lately: no CI, no agent.",
};

/** What a section's one-line summary is counting. */
export const SUMMARY_MEANING: Partial<Record<SectionKey, string>> = {
  shipping: "When the last PR in this section should be live in production.",
  queue: "When the last PR in the queue should be live, merging in queue order.",
  ready: "The PR that has waited longest since its checks passed.",
  checks: "When the soonest of these runs should finish.",
  failing: "How many failing PRs nobody is fixing right now: no agent on this Mac, or one that is idle or on another branch.",
  review: "Unresolved review threads across these PRs.",
  landed: "When the most recent deploy finished.",
};

/** Whose move it is: the thing a glance at a stuck PR needs most. */
const WAITING_ON: Partial<Record<Status["kind"], string>> = {
  deploying: "the deploy job",
  building: "master's build",
  queued: "the merge queue",
  checks: "CI",
  green: "someone to add it to the merge queue",
  threads: "review replies",
  draft: "someone to mark it ready",
  working: "the agent",
  open: "nobody is on it",
};

/** One plain sentence on what the PR's state means and what happens next. */
export function statusMeaning(status: Status, pr: Pr): string {
  switch (status.kind) {
    case "live":
      return "Live in production.";
    case "deploying":
      return "Merged and built; the deploy job is putting it live now.";
    case "building":
      return status.text === "Merged"
        ? "Merged, but master's build for the merge commit has not started yet."
        : "Merged. Master is building the merge commit; the deploy follows.";
    case "merged":
      return pr.shippedBy ? "Merged, but no deploy ran: nothing in it ships to production." : "Merged before the hours this board covers.";
    case "queued":
      if (!pr.queue && pr.queueHeld) return "Asked to merge, but the queue has not let it in yet.";
      if (pr.queue?.state === "QUEUED") return "In the merge queue, not building yet: the queue builds a few batches at a time, so it waits for a slot.";
      if (pr.queue?.state === "MERGEABLE") return "Its merge-queue build passed. It merges as soon as the entries ahead of it merge.";
      return "Building in the merge queue: tested on top of master and every entry ahead of it.";
    case "checks":
      return "CI is running on the latest push.";
    case "failed":
      if (pr.state === "merged")
        return status.text === "Partly live"
          ? `Merged and partly deployed: ${status.fact ?? "a job failed"}, so the rest is not live. The next green master run ships it.`
          : `Merged but not live: ${status.fact ?? "master's run failed"}. The next green master run ships it.`;
      if (pr.mergeState === "DIRTY" && status.text === "Conflicts") return "Checks passed, but it conflicts with master, so the queue will not take it.";
      return `CI failed on the latest push (${status.fact}).`;
    case "ejected":
      return `The merge queue threw it out after testing it on top of master: ${status.fact}.`;
    case "green":
      return status.next?.startsWith("lands with")
        ? "Checks passed, but it sits on a PR below it in the stack, which has to land first. Queue the stack together."
        : "Checks passed and nothing blocks it. It waits for someone to add it to the merge queue.";
    case "threads":
      return "Unresolved review threads hold it back.";
    case "draft":
      return "A draft. GitHub will not queue it until it is marked ready for review.";
    case "working":
      return "An agent is working on the branch; there is no CI run to show yet.";
    case "closed":
      return "Closed without merging.";
    case "open":
      return "Open, with no CI and no agent activity lately.";
  }
}

export function waitingOn(status: Status, agentOn: boolean): string | null {
  if (status.kind === "failed" || status.kind === "ejected") return agentOn ? "the agent on the branch" : "a fix, and no agent is on it";
  return WAITING_ON[status.kind] ?? null;
}

/** How each running stage reads in a sentence. */
export const STAGE_PHRASE: Record<StageKind, string> = {
  checks: "CI",
  queue: "The merge-queue run",
  verify: "Master's build",
  deploy: "The deploy",
  ready: "The wait",
  local: "The local check",
};

export const prStateLabel = (pr: Pr): string => (pr.state === "open" ? (pr.isDraft ? "Draft PR" : "Open PR") : pr.state === "merged" ? "Merged PR" : "Closed PR");

/** Why nobody is fixing a failing PR, said so it never contradicts the agent chip beside it. */
export function agentAbsence(lead: Session | undefined, pr: Pr): { short: string; detail: string } {
  if (!lead)
    return {
      short: "no agent on it",
      detail: "No Conductor, Claude Code or OpenCode session on this Mac has worked on this branch lately, so nothing here is fixing or watching it.",
    };
  if (lead.state === "running" && !workingOn(lead, pr.branch))
    return {
      short: "agent on another branch",
      detail: `"${lead.title}" worked on this branch earlier, but it is working on ${lead.branch ?? "another branch"} now, so nothing is fixing this one.`,
    };
  if (lead.state === "waiting")
    return { short: "agent waiting for you", detail: `"${lead.title}" worked on this branch and is waiting for a reply before it does anything else.` };
  return { short: "agent idle", detail: `"${lead.title}" worked on this branch but has finished its turn, so nothing is fixing it until someone asks.` };
}
