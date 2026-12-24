export type Outcome = "success" | "failure" | "cancelled" | "running" | "queued";

export type StageKind = "local" | "checks" | "ready" | "queue" | "verify" | "deploy";

export type Tool = "conductor" | "claude-code" | "opencode" | "bb";

export interface Lane {
  name: string;
  /** When the job was ready to run; until `start` it waited for a machine. Missing on runs collected before it was kept. */
  queued?: string;
  start: string;
  end: string | null;
  outcome: Outcome;
  url: string;
}

export interface Span {
  kind: StageKind;
  start: string;
  end: string | null;
  outcome: Outcome;
  label: string;
  url?: string;
  lanes?: Lane[];
  /** Merge-queue span only: the PR whose group commit this run was built on. */
  behindPr?: number;
  /** Jobs this run skipped (nx affected, event conditions); they will never run, so they are not "left". */
  skipped?: string[];
}

export type MarkerKind =
  | "opened"
  | "commit"
  | "push"
  | "gate"
  | "enqueued"
  | "ejected"
  | "merged"
  | "deployed";

export interface Marker {
  kind: MarkerKind;
  at: string;
  label: string;
  ok: boolean;
  /** Local commands: how long the command (hooks included) ran. */
  durationMs?: number;
}

export interface Session {
  id: string;
  tool: Tool;
  title: string;
  folder: string;
  branch: string | null;
  state: "running" | "idle" | "waiting";
  model: string | null;
  start: string;
  end: string;
  /** Contiguous bursts of agent activity (gaps over 10 minutes split them). */
  activity: Array<[string, string]>;
  /** The same bursts, split by the branch the session was on at the time. */
  branchActivity: Record<string, Array<[string, string]>>;
  url?: string;
  /** The last thing the agent said in the chat, and when. */
  lastWords: { text: string; at: string } | null;
  /** The last few messages each way, oldest first. */
  recent: Array<{ role: "user" | "agent"; text: string; at: string }>;
  /** What the agent is doing at the end of its transcript: talking, mid-tool, or waiting for a reply. */
  activity_state: "talking" | "tool" | "waiting" | null;
  costUsd: number | null;
  tokens: number | null;
  /** Share of the model's context window in use; near 100 means it is about to compact. */
  contextPct: number | null;
}

/** The PR's branch on this machine, against what CI and master have seen. */
/** A command an agent started that is still running, such as a test stack booting. */
export interface AgentCommand {
  command: string;
  startedAt: string;
}

export interface LocalBranch {
  worktree: string;
  /**
   * Agent commands running in this worktree now. A background agent's transcript goes quiet while a long command runs
   * and its parent session reads idle, so a live process is the one sign that it is still working.
   */
  agentCommands: AgentCommand[];
  /** Commits on this machine CI has not seen; null when the branch was never pushed. */
  unpushed: number | null;
  uncommitted: number;
  behindMaster: number;
  /** Files that would conflict merging into origin/master; empty when it merges cleanly. */
  conflicts: string[];
  mergeChecked: boolean;
}

export type NeedsYou = "ready-to-merge" | "failed-unattended" | "review-threads";

export interface Pr {
  number: number;
  title: string;
  url: string;
  /** GitHub login of the PR's author, so the board can default to one person's work. */
  author: string;
  branch: string;
  base: string;
  state: "open" | "merged" | "closed";
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  stackParent: number | null;
  stackChildren: number[];
  mergeState: string;
  unresolvedThreads: number;
  /** `state` is GitHub's word for the entry: QUEUED has no build, AWAITING_CHECKS is building, MERGEABLE built green. */
  queue: { position: number; state: string; etaSeconds: number | null; batch?: number } | null;
  /** Asked for the merge queue but not let in yet: the queue's reason. */
  queueHeld: string | null;
  spans: Span[];
  markers: Marker[];
  sessionIds: string[];
  needsYou: NeedsYou[];
  /** Present when an agent worktree on this machine has the branch checked out. */
  local: LocalBranch | null;
  /**
   * The master run that shipped this PR, or the newest one trying to, and the other PRs in it. `outcome` is whether the
   * run put its commits live, which a failed side job does not change. Null when it merged before the window.
   */
  shippedBy: { runId: number; sha: string; url: string; withPrs: number[]; outcome: Outcome } | null;
}

export interface StageMedians {
  checks: number;
  queue: number;
  verify: number;
  deploy: number;
}

/** One job as ci.yml declares it, enough to draw a run as its real dependency graph. */
export interface WorkflowJob {
  id: string;
  /** The name a run shows for it, before any matrix or reusable-workflow suffix. */
  label: string;
  /** Every prefix a run's job name can start with to belong to this job. */
  bases: string[];
  needs: string[];
  /** Runs only on some events or refs (master-only, PR-only), so absence is not "pending". */
  gated: boolean;
  reusable: boolean;
}

/** A PR that shipped through the merge queue: when it first got the label, and when it merged. */
export interface Ship {
  pr: number;
  title: string;
  author: string;
  queuedAt: string;
  mergedAt: string;
}

export interface ShipLog {
  /** The log holds every ship since this moment; null before the first read. */
  from: string | null;
  to: string | null;
  prs: Ship[];
}

export interface Snapshot {
  generatedAt: string;
  windowStart: string;
  repo: string;
  prs: Pr[];
  sessions: Session[];
  /** Median seconds per stage over the last seven days of green runs. */
  medians: StageMedians;
  p90: StageMedians;
  workflow: WorkflowJob[];
  /** Seconds each green job took in the window, keyed "stage:job name", shortest first. */
  jobDurations: Record<string, number[]>;
  /** Multiplier on estimated time left that made last window's estimates unbiased, per stage. */
  etaFactor: { checks: number; queue: number };
  /** Seconds nine in ten calibrated estimates landed within. */
  etaBand: { checks: number; queue: number };
  /** When each source last reported, so the board can say when it is behind. */
  sources: { githubAt: string; localAt: string; githubError: string | null };
  /** The board's own estimates from the last day, scored against what happened. */
  accuracy: Accuracy;
  registry: Registry;
  /** Two days of queue-to-merge times, longer than the window so one day can be set against the other. */
  ships: ShipLog;
}

/** How far the estimates the board showed were from what happened; positive bias means things landed later than shown. */
export interface AccuracyScore {
  estimates: number;
  prs: number;
  medianAbsSec: number;
  p90AbsSec: number;
  biasSec: number;
}

export interface Accuracy {
  /** "Live in" times, scored when the PR went live. */
  live: AccuracyScore | null;
  /** When a PR's checks would finish, scored when they passed. */
  checks: AccuracyScore | null;
}

/** One step of a GitHub refresh, as the server reports it while it runs. */
export interface RefreshStep {
  name: string;
  /** A count or note: "42 PRs", "31 of 40 runs". */
  detail: string | null;
  start: string;
  end: string | null;
  /** Answered from the server's cache, without asking GitHub. */
  cached: boolean;
  failed: boolean;
}

export type RefreshTrigger = "startup" | "poll" | "webhook" | "button";

/** The latest GitHub refresh, running or finished. */
export interface RefreshState {
  trigger: RefreshTrigger;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  steps: RefreshStep[];
}

/** The production images, named the way the board shows them. */
export type ImageKind = "api" | "voice" | "discord" | "slack" | "telegram" | "whatsapp" | "imessage" | "grafana";

/** One image a master commit built, as the registry holds it. */
export interface ImageBuild {
  repo: string;
  kind: ImageKind;
  label: string;
  tag: string;
  digest: string;
  createdAt: string | null;
  sizeBytes: number | null;
  platforms: string[];
  /** Production runs this image now, by its health endpoint's commit where it has one, else the registry's :latest. */
  live: boolean;
}

/**
 * What production runs for one image. "health" is the service itself reporting the commit it runs; "registry" is the
 * image :latest names, which the deploy moves only once it succeeds, so it lags a deploy in progress.
 */
export interface LiveImage {
  repo: string;
  kind: ImageKind;
  label: string;
  source: "health" | "registry";
  /** The commit it runs, as the health endpoint reports it; null where it has none. */
  commit: string | null;
  /** The health endpoint's own word ("online", "ok"), or why it could not be read. */
  status: string | null;
  healthy: boolean | null;
  /** The release tag it was built as, when that build is in the window. */
  tag: string | null;
}

export interface Registry {
  /** Images each master commit built, keyed by the commit's full sha. */
  builds: Record<string, ImageBuild[]>;
  live: LiveImage[];
  readAt: string;
}
