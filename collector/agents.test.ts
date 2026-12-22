import assert from "node:assert/strict";
import { test } from "node:test";
import { workingOn } from "../src/lib/tools.ts";
import type { LocalBranch, Session } from "../src/model.ts";
import { commandsIn } from "./local.ts";
import { withCommands } from "./local-state.ts";
import { openCodeBusy } from "./sessions.ts";

void test("an OpenCode session whose last turn ended is not at work, however recently its row was touched", () => {
  const now = 10_000_000;
  assert.equal(openCodeBusy(5_000, 9_000, now, now), false);
  assert.equal(openCodeBusy(9_500, 9_000, now - 600_000, now), true);
  assert.equal(openCodeBusy(9_500, null, now, now), true);
  assert.equal(openCodeBusy(null, null, now - 1_000, now), true);
  assert.equal(openCodeBusy(null, null, now - 600_000, now), false);
});

void test("a command in a nested worktree belongs to that worktree alone", () => {
  const command = { command: "mise test:one", startedAt: "2026-12-22T12:24:04Z" };
  const running = new Map([["/w/a/.context/tmp/b/apps", [command]]]);
  const trees = ["/w/a", "/w/a/.context/tmp/b"];
  assert.deepEqual(commandsIn("/w/a", running, trees), []);
  assert.deepEqual(commandsIn("/w/a/.context/tmp/b", running, trees), [command]);
});

void test("a subagent on another branch counts as work on it while the session runs", () => {
  const s = {
    state: "running",
    branch: "main-work",
    end: "2026-12-22T12:30:00Z",
    branchActivity: { side: [["2026-12-22T12:00:00Z", "2026-12-22T12:29:30Z"]], old: [["2026-12-22T11:00:00Z", "2026-12-22T11:10:00Z"]] },
  } as unknown as Session;
  assert.deepEqual(["main-work", "side", "old"].map((b) => workingOn(s, b)), [true, true, false]);
  assert.equal(workingOn({ ...s, state: "idle" }, "side"), false);
});

void test("an upload carries the commands running now, not the ones git's last read came with", () => {
  const old = { command: "finished", startedAt: "2026-12-22T12:00:00Z" };
  const now = { command: "running", startedAt: "2026-12-22T12:30:00Z" };
  const state = { worktree: "/w/a", unpushed: 2, agentCommands: [old] } as unknown as LocalBranch;
  const sent = withCommands({ paths: ["/w/a"], branches: new Map([["a", state]]) }, new Map([["/w/a", [now]]]));
  assert.deepEqual([sent.a.unpushed, sent.a.agentCommands], [2, [now]]);
});
