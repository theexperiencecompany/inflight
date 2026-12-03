// The Mac side of the live board: every few seconds, post this machine's agent sessions and worktree state to the server.
import { LOCAL_PUSH_MS } from "../src/lib/freshness.ts";
import { collectLocal } from "./local-state.ts";

const SERVER = process.env.INFLIGHT_SERVER ?? "https://inflight.aryanranderiya.com:5199";
const INTERVAL_MS = Number(process.env.INFLIGHT_PUSH_MS ?? LOCAL_PUSH_MS);
const WINDOW_HOURS = 30;

let branches: string[] | null = null;
let prBranches: string[] | null = null;
for (;;) {
  const started = Date.now();
  try {
    const data = await collectLocal(Date.now() - WINDOW_HOURS * 3600_000, branches, prBranches);
    const res = await fetch(`${SERVER}/api/local`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    if (!res.ok) throw new Error(`server answered ${res.status}: ${await res.text()}`);
    const next = (await res.json()) as { branches: string[] | null; prBranches?: string[] | null };
    branches = next.branches;
    prBranches = next.prBranches ?? next.branches ?? null;
  } catch (e) {
    console.error(`[inflight push] ${new Date().toISOString()} ${String(e)}`);
  }
  await new Promise((r) => setTimeout(r, Math.max(1_000, INTERVAL_MS - (Date.now() - started))));
}
