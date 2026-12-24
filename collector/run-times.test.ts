import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lane } from "../src/model.ts";
import { runTimeline } from "../src/lib/run-times.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 0, min)).toISOString();
const lane = (name: string, queued: number | null, start: number, end: number | null): Lane => ({
  name,
  ...(queued === null ? {} : { queued: at(queued) }),
  start: at(start),
  end: end === null ? null : at(end),
  outcome: end === null ? "running" : "success",
  url: "",
});
const MIN = 60_000;

test("a job's wait for a machine is apart from its own time, and the last to finish is on top", () => {
  const run = runTimeline([lane("detect", 0, 10, 11), lane("tests", 11, 25, 30), lane("lint", 11, 12, 14)], 0);

  assert.deepEqual(run.jobs.map((j) => [j.lane.name, j.queued / MIN, j.waited / MIN, (j.end - j.start) / MIN]), [
    ["tests", 11, 14, 5],
    ["lint", 11, 1, 2],
    ["detect", 0, 10, 1],
  ]);
  assert.equal(run.total, 30 * MIN);
  assert.equal(run.typicalWait, 10 * MIN);
});

test("a run collected before waits were kept shows none, not a wait of zero", () => {
  const run = runTimeline([lane("detect", null, 0, 1), lane("tests", null, 1, 6)], 0);

  assert.equal(run.typicalWait, null);
  assert.ok(run.jobs.every((j) => j.waited === 0));
});

test("a job still running reaches to now", () => {
  const run = runTimeline([lane("tests", 0, 1, null)], Date.parse(at(9)));

  assert.equal(run.jobs[0]!.end, 9 * MIN);
});
