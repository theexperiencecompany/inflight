import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentCommand, LocalBranch } from "../src/model.ts";

const run = promisify(execFile);
const MASTER = "refs/remotes/origin/master";

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ out: string; code: number }> {
  try {
    // --no-optional-locks: a read-only poll must never take index.lock from an agent mid-commit.
    const { stdout } = await run("git", ["--no-optional-locks", "-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024, env: env && { ...process.env, ...env } });
    return { out: stdout.trim(), code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; code?: number };
    // merge-tree exits 1 when the merge has conflicts; its output is still the answer.
    if (typeof err.code === "number") return { out: (err.stdout ?? "").trim(), code: err.code };
    throw e;
  }
}

export type Worktree = { path: string; head: string };

/** Every worktree of the repo, keyed by the branch it has checked out, with the commit it is on. */
export async function worktreesByBranch(repoRoot: string): Promise<Map<string, Worktree>> {
  const { out } = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  const map = new Map<string, Worktree>();
  let path = "";
  let head = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length);
    if (line.startsWith("branch refs/heads/") && existsSync(path)) map.set(line.slice("branch refs/heads/".length), { path, head });
  }
  return map;
}

/** The repo's shared refs and object store, read once per round instead of once per worktree. */
export type RepoState = { refs: Map<string, string>; objects: string };

export async function repoState(repoRoot: string): Promise<RepoState> {
  const [refs, common] = await Promise.all([
    git(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin"]),
    git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  const map = new Map<string, string>();
  for (const line of refs.out.split("\n")) {
    const [ref, sha] = line.split(" ");
    if (ref && sha) map.set(ref, sha);
  }
  return { refs: map, objects: join(common.out, "objects") };
}

/**
 * Answers that depend only on commits, keyed by the commits. A worktree whose HEAD, upstream and master
 * have not moved costs one `git status` per round instead of four git processes.
 */
const byCommits = new Map<string, Promise<{ out: string; code: number }>>();
const CACHE_LIMIT = 4_000;

function cached(key: string, compute: () => Promise<{ out: string; code: number }>): Promise<{ out: string; code: number }> {
  const hit = byCommits.get(key);
  if (hit) return hit;
  if (byCommits.size >= CACHE_LIMIT) byCommits.clear();
  const p = compute();
  byCommits.set(key, p);
  p.catch(() => byCommits.delete(key));
  return p;
}

/**
 * `merge-tree --write-tree` writes the merged trees and blobs into the object store. Run against the
 * shared store every few seconds for every worktree, that filled it with loose objects and kept tripping
 * `git gc --auto` repacks of the whole repo. Point its writes at a throwaway directory instead, reading
 * existing objects through the real store as an alternate.
 */
async function mergeConflicts(path: string, objects: string, master: string, head: string) {
  const scratch = mkdtempSync(join(tmpdir(), "inflight-merge-"));
  try {
    return await git(path, ["merge-tree", "--write-tree", "--name-only", "--no-messages", master, head], {
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Claude Code runs every command through a shell that sources its snapshot, kept under whichever config folder the account uses. */
const AGENT_SHELL = "/shell-snapshots/snapshot-";
/** The command the agent asked for, without the wrapper around it. A multi-line one ends at its first line, where ps breaks it. */
const AGENT_EVAL = /eval '(.*?)(?:' < \/dev\/null|$)/;
/** Watchers that keep an idle session reachable run for as long as it is open; one running says nothing about work. */
const IDLE_WATCHER = /concord-relay|concord inbox watch/;
const COMMAND_CHARS = 200;
/** Full paths: launchd starts the uploader with a PATH that has neither /usr/sbin nor much else. */
const LSOF = "/usr/sbin/lsof";
const PS = "/bin/ps";

/** Agent-started commands running now, by the directory each runs in. */
export async function agentCommands(): Promise<Map<string, AgentCommand[]>> {
  const out = new Map<string, AgentCommand[]>();
  // lsof exits 1 when a listed process has nothing to report; its output is still the answer.
  const lsof = await run(LSOF, ["-a", "-d", "cwd", "-c", "zsh", "-c", "bash", "-Fpn"], { maxBuffer: 16 * 1024 * 1024 }).catch(
    (e: { stdout?: string; code?: number }) => {
      if (e.code === 1 && typeof e.stdout === "string") return { stdout: e.stdout };
      throw e;
    },
  );
  const cwdOf = new Map<string, string>();
  let pid = "";
  for (const line of lsof.stdout.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    if (line.startsWith("n") && pid) cwdOf.set(pid, line.slice(1));
  }
  if (!cwdOf.size) return out;
  const { stdout } = await run(PS, ["-o", "pid=,lstart=,command=", "-p", [...cwdOf.keys()].join(",")], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(line);
    if (!m || !m[3].includes(AGENT_SHELL) || IDLE_WATCHER.test(m[3])) continue;
    const cwd = cwdOf.get(m[1])!;
    const command = (AGENT_EVAL.exec(m[3])?.[1] ?? m[3]).replace(/\s+/g, " ").slice(0, COMMAND_CHARS);
    const startedAt = new Date(m[2]).toISOString();
    const list = out.get(cwd) ?? [];
    // The wrapper shell and the subshell it forks both match; one command is listed once.
    if (!list.some((c) => c.command === command && c.startedAt === startedAt)) list.push({ command, startedAt });
    out.set(cwd, list);
  }
  return out;
}

const within = (dir: string, root: string) => dir === root || dir.startsWith(`${root}/`);

/** Commands running in this worktree. Agents keep worktrees inside worktrees, so a command belongs to the innermost one only. */
export function commandsIn(worktree: string, running: Map<string, AgentCommand[]>, worktrees: string[]): AgentCommand[] {
  const nested = worktrees.filter((w) => w !== worktree && within(w, worktree));
  return [...running].flatMap(([cwd, list]) => (within(cwd, worktree) && !nested.some((w) => within(cwd, w)) ? list : []));
}

/** What the branch looks like on this machine compared with what CI and master have seen. */
export async function localBranch(tree: Worktree, branch: string, running: AgentCommand[], repo: RepoState): Promise<LocalBranch> {
  const { path, head } = tree;
  const upstream = repo.refs.get(`refs/remotes/origin/${branch}`);
  const master = repo.refs.get(MASTER);
  const none = Promise.resolve({ out: "", code: 1 });
  const [ahead, dirty, behind, merge] = await Promise.all([
    upstream ? cached(`ahead ${upstream} ${head}`, () => git(path, ["rev-list", "--count", `${upstream}..${head}`])) : none,
    git(path, ["status", "--porcelain"]),
    master ? cached(`behind ${head} ${master}`, () => git(path, ["rev-list", "--count", `${head}..${master}`])) : none,
    master ? cached(`merge ${master} ${head}`, () => mergeConflicts(path, repo.objects, master, head)) : none,
  ]);
  // merge-tree prints the tree id first, then one conflicted path per line.
  const conflicts = merge.code === 1 ? merge.out.split("\n").slice(1).filter(Boolean) : [];
  return {
    worktree: path,
    agentCommands: running,
    unpushed: upstream ? Number(ahead.out) : null,
    uncommitted: dirty.out ? dirty.out.split("\n").length : 0,
    behindMaster: Number(behind.out) || 0,
    conflicts,
    mergeChecked: merge.code === 0 || merge.code === 1,
  };
}
