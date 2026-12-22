import type { LocalBranch, Session, Tool } from "../model.ts";

export const TOOL_NAME: Record<Tool, string> = {
  conductor: "Conductor",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  bb: "bb",
};

/** The one session that best answers "who is on this": a live one, else the latest. */
export function leadSession(sessions: Session[], branch: string): Session | undefined {
  return sessions.toSorted(
    (a, b) => Number(workingOn(b, branch)) - Number(workingOn(a, branch)) || b.end.localeCompare(a.end),
  )[0];
}

/** A session and its subagents work on several branches at once; one touched this close to its latest activity is still in hand. */
const SAME_TIME_MS = 2 * 60_000;

/** A session counts as on a PR right now only while it is running, with itself or a subagent on that PR's branch. */
export const workingOn = (s: Session, branch: string): boolean => {
  if (s.state !== "running") return false;
  const last = s.branchActivity[branch]?.at(-1)?.[1];
  return s.branch === branch || (last !== undefined && Date.parse(s.end) - Date.parse(last) < SAME_TIME_MS);
};

/** Someone is on the branch right now: a session running on it, or a command an agent started still running in its worktree. */
export const agentOnBranch = (sessions: Session[], branch: string, local: LocalBranch | null): boolean =>
  sessions.some((s) => workingOn(s, branch)) || (local?.agentCommands.length ?? 0) > 0;
