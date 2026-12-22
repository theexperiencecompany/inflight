// The Mac side of the live board: every few seconds, post this machine's agent sessions and worktree state to the server.
import { LOCAL_PUSH_MS } from "../src/lib/freshness.ts";
import { collectLocal, noWorktrees, readWorktrees } from "./local-state.ts";

const SERVER = process.env.INFLIGHT_SERVER ?? "https://inflight.aryanranderiya.com:5199";
const INTERVAL_MS = Number(process.env.INFLIGHT_PUSH_MS ?? LOCAL_PUSH_MS);
const WINDOW_HOURS = 30;

/** Open PRs' branches, the only worktrees read. Empty until the board names them: the repo has far more, and reading all of them takes minutes. */
let branches: string[] = [];
let prBranches: string[] | null = null;
// Seed from the board so the first upload after a restart already has its worktrees.
try {
  const r = await fetch(`${SERVER}/snapshot.json`);
  if (r.ok) {
    const snap = (await r.json()) as { prs?: Array<{ branch: string; state: string }> };
    const prs = snap.prs ?? [];
    branches = prs.flatMap((p) => (p.state === "open" ? [p.branch] : []));
    prBranches = prs.map((p) => p.branch);
  }
} catch {
  // The server is down or still starting; its answer to the first upload names them.
}
const trees = noWorktrees();

/** Run `round` again and again, `INTERVAL_MS` from start to start; one that fails is logged and tried again. */
async function every(name: string, round: () => Promise<void>): Promise<never> {
  for (;;) {
    const started = Date.now();
    try {
      await round();
    } catch (e) {
      console.error(`[inflight push] ${new Date().toISOString()} ${name}: ${String(e)}`);
    }
    await new Promise((r) => setTimeout(r, Math.max(1_000, INTERVAL_MS - (Date.now() - started))));
  }
}

async function upload(): Promise<void> {
  const data = await collectLocal(Date.now() - WINDOW_HOURS * 3600_000, prBranches, trees);
  const res = await fetch(`${SERVER}/api/local`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  if (!res.ok) throw new Error(`server answered ${res.status}: ${await res.text()}`);
  const next = (await res.json()) as { branches: string[] | null; prBranches?: string[] | null };
  branches = next.branches ?? [];
  prBranches = next.prBranches ?? next.branches ?? null;
}

// On a busy Mac one git command can take a minute. Agent status never waits for it: each upload carries what git last said.
await Promise.all([every("upload", upload), every("worktrees", () => readWorktrees(trees, branches))]);
