import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentCommand, LocalBranch } from "../src/model.ts";
import type { LocalData } from "./assemble.ts";
import { pool } from "./github.ts";
import { agentCommands, commandsIn, localBranch, repoState, worktreesByBranch } from "./local.ts";
import { collectSessions } from "./sessions.ts";

/** The checkout whose worktrees the agents work in; every agent worktree of the repo hangs off it. */
export const REPO_ROOT = process.env.INFLIGHT_REPO_ROOT ?? join(homedir(), "Projects/gaia");

/** What git last said about this Mac's worktrees, filled in one worktree at a time so a slow one only delays itself. */
export interface Worktrees {
  /** Every worktree of the repo, to tell which one a command runs in. */
  paths: string[];
  branches: Map<string, LocalBranch>;
}

export const noWorktrees = (): Worktrees => ({ paths: [], branches: new Map() });

/** Read each wanted branch's worktree into `into`; null reads them all. */
export async function readWorktrees(into: Worktrees, wanted: string[] | null): Promise<void> {
  const [worktrees, repo] = await Promise.all([worktreesByBranch(REPO_ROOT), repoState(REPO_ROOT)]);
  into.paths = [...worktrees.values()].map((w) => w.path);
  const open = wanted ? new Set(wanted) : null;
  const names = [...worktrees.keys()].filter((b) => !open || open.has(b));
  const kept = new Set(names);
  for (const b of into.branches.keys()) if (!kept.has(b)) into.branches.delete(b);
  await pool(names, 4, async (b) => into.branches.set(b, await localBranch(worktrees.get(b)!, b, [], repo)));
}

/** The worktrees as git last saw them, with the commands agents are running in each right now. */
export function withCommands(trees: Worktrees, running: Map<string, AgentCommand[]>): Record<string, LocalBranch> {
  return Object.fromEntries([...trees.branches].map(([b, v]) => [b, { ...v, agentCommands: commandsIn(v.worktree, running, trees.paths) }]));
}

/** What the agents on this Mac are doing now, beside whatever git has said so far. `prBranches` keeps sessions for every recent PR. */
export async function collectLocal(sinceMs: number, prBranches: string[] | null, trees: Worktrees): Promise<LocalData> {
  const known = prBranches?.length ? new Set(prBranches) : null;
  const [sessions, running] = await Promise.all([collectSessions(sinceMs, known), agentCommands()]);
  return {
    collectedAt: new Date().toISOString(),
    sessions: sessions.sessions,
    branchesBySession: Object.fromEntries([...sessions.branchesBySession].map(([id, set]) => [id, [...set]])),
    prsBySession: Object.fromEntries([...sessions.prsBySession].map(([id, set]) => [id, [...set]])),
    localEvents: sessions.localEvents,
    branches: withCommands(trees, running),
  };
}
