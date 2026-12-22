import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workingOn } from "../src/lib/tools.ts";
import type { LocalBranch, Session } from "../src/model.ts";
import { commandsIn } from "./local.ts";
import { withCommands } from "./local-state.ts";
import { openCodeBusy, readFile } from "./sessions.ts";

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

void test("a transcript is read on from where it stopped, whatever the last write left unfinished", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "inflight-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "s.jsonl");
  const line = (type: string, minute: number, block: object) =>
    `${JSON.stringify({ type, timestamp: `2026-12-22T12:0${minute}:00Z`, gitBranch: "work", cwd: "/w", message: { content: [block] } })}\n`;
  const said = (minute: number, text: string) => line("assistant", minute, { type: "text", text });
  const read = () => readFile(path, "s", 0, false);

  writeFileSync(path, line("assistant", 1, { type: "tool_use", id: "t1", name: "Bash", input: { command: "git push origin work" } }));
  assert.equal((await read()).times.length, 1);
  // The push's result arrives in a later read, and the write after it stops inside a multi-byte character.
  const next = Buffer.from(said(3, "caf\u00e9 done"));
  const cut = next.indexOf(0xc3) + 1;
  appendFileSync(path, Buffer.concat([Buffer.from(line("user", 2, { type: "tool_result", tool_use_id: "t1", content: "" })), next.subarray(0, cut)]));
  const mid = await read();
  assert.deepEqual([mid.times.length, mid.events.map((e) => [e.label, e.durationMs])], [2, [["push", 60_000]]]);
  appendFileSync(path, next.subarray(cut));
  const all = await read();
  assert.deepEqual([all.times.length, all.events.length, all.lastWords?.text], [3, 1, "caf\u00e9 done"]);
  assert.equal((await read()).times.length, 3);

  writeFileSync(path, said(4, "new"));
  assert.deepEqual([(await read()).times.length, (await read()).lastWords?.text], [1, "new"]);
});
