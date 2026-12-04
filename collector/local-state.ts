import { homedir } from "node:os";
import { join } from "node:path";
import type { LocalData } from "./assemble.ts";
import { pool } from "./github.ts";
import { agentCommands, localBranch, repoState, worktreesByBranch } from "./local.ts";
import { collectSessions } from "./sessions.ts";

/** The checkout whose worktrees the agents work in; every agent worktree of the repo hangs off it. */
export const REPO_ROOT = process.env.INFLIGHT_REPO_ROOT ?? join(homedir(), "Projects/gaia");

/** Sessions and worktree state from this Mac. `branches` limits the git work to branches that have an open PR. */
export async function collectLocal(sinceMs: number, branches: string[] | null): Promise<LocalData> {
  const [sessions, worktrees, running, repo] = await Promise.all([
    collectSessions(sinceMs),
    worktreesByBranch(REPO_ROOT),
    agentCommands(),
    repoState(REPO_ROOT),
  ]);
  const open = branches ? new Set(branches) : null;
  const wanted = [...worktrees.keys()].filter((b) => !open || open.has(b));
  const states = await pool(wanted, 4, (b) => localBranch(worktrees.get(b)!, b, running, repo));
  return {
    collectedAt: new Date().toISOString(),
    sessions: sessions.sessions,
    branchesBySession: Object.fromEntries([...sessions.branchesBySession].map(([id, set]) => [id, [...set]])),
    prsBySession: Object.fromEntries([...sessions.prsBySession].map(([id, set]) => [id, [...set]])),
    localEvents: sessions.localEvents,
    branches: Object.fromEntries(wanted.map((b, i) => [b, states[i]])),
  };
}
