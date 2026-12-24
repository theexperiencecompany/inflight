import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lane, Pr, Snapshot, Span } from "../src/model.ts";
import { paceOf, versusUsual } from "../src/lib/pace.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 0, min)).toISOString();
const lane = (name: string, queued: number, start: number, end: number | null): Lane => ({
  name,
  queued: at(queued),
  start: at(start),
  end: end === null ? null : at(end),
  outcome: end === null ? "running" : "success",
  url: "",
});
let runs = 0;
const run = (from: number, lanes: Lane[], to: number | null, over: Partial<Span> = {}): Span => ({
  kind: "queue",
  start: at(from),
  end: to === null ? null : at(to),
  outcome: to === null ? "running" : "success",
  label: `Merge queue, batch ${runs}`,
  url: `run/${runs++}`,
  lanes,
  ...over,
});
/** A batch where nothing waits: detect for a minute, then tests until the end. */
const plain = (from: number, minutes: number): Span => run(from, [lane("detect", from, from, from + 1), lane("tests", from + 1, from + 1, from + minutes)], from + minutes);
const board = (...groups: Span[][]): Snapshot => ({ prs: groups.map((spans) => ({ spans }) as Pr) }) as Snapshot;
const past = () => [plain(0, 6), plain(10, 7), plain(20, 5), plain(30, 6), plain(40, 9)];
const NOW = Date.parse(at(1000));
const MIN = 60_000;

test("a run is set against the usual and the fastest of the runs like it, not against itself", () => {
  const slow = plain(100, 10);
  const pace = paceOf(slow, board([...past(), slow]), NOW)!;

  assert.deepEqual([pace.took, pace.usual, pace.fastest, pace.runs], [10 * MIN, 6 * MIN, 5 * MIN, 5]);
  assert.equal(versusUsual(slow, pace), "4m slower");
});

test("a small batch that skipped most jobs is not the fastest of the full ones", () => {
  const slow = plain(100, 10);
  const tiny = run(50, [lane("detect", 50, 50, 51)], 51);

  assert.equal(paceOf(slow, board([...past(), tiny, slow]), NOW)!.fastest, 5 * MIN);
});

test("a run carried by several PRs counts once", () => {
  const slow = plain(100, 10);
  const shared = plain(0, 6);

  assert.equal(paceOf(slow, board([shared, slow], [shared], [shared]), NOW), null);
});

test("waiting for machines is the reason when that is where the time went, with the runs that held them", () => {
  const slow = run(100, [lane("detect", 100, 100, 101), lane("tests", 101, 108, 113)], 113);
  const other = run(99, [lane("detect", 99, 99, 120)], 120, { kind: "checks" });

  assert.deepEqual(paceOf(slow, board([...past(), slow, other]), NOW)!.reasons, ["waited 7m for free machines while at least 1 other run used them"]);
});

test("a wait on a job that did not hold the run up is not a reason", () => {
  const slow = run(100, [lane("detect", 100, 100, 101), lane("tests", 101, 101, 113), lane("lint", 101, 108, 109)], 113);

  const withLint = past().map((s) => ({ ...s, lanes: [...s.lanes!, { ...s.lanes![0]!, name: "lint" }] }));

  assert.deepEqual(paceOf(slow, board([...withLint, slow]), NOW)!.reasons, ["tests took 12m, usually 5m"]);
});

test("a slow run with no job out of the ordinary names where the time went", () => {
  const slow = run(100, [lane("detect", 100, 100, 101), lane("new job", 101, 101, 113)], 113);

  assert.deepEqual(paceOf(slow, board([...past(), slow]), NOW)!.reasons, ["longest jobs: new job 12m, detect 1m"]);
});

test("a run as fast as usual has no reason", () => {
  const usual = plain(100, 6);
  const pace = paceOf(usual, board([...past(), usual]), NOW)!;

  assert.deepEqual(pace.reasons, []);
  assert.equal(versusUsual(usual, pace), "as usual");
});

test("a live run stuck waiting says so before it is late", () => {
  const live = run(100, [lane("detect", 100, 100, 101), { name: "tests", start: at(101), end: null, outcome: "queued", url: "" }], null);
  const pace = paceOf(live, board([...past(), live]), Date.parse(at(104)))!;

  assert.equal(versusUsual(live, pace), null);
  assert.deepEqual(pace.reasons, ["waited 3m for free machines"]);
});

test("too few runs to compare with says nothing", () => {
  const slow = plain(100, 10);

  assert.equal(paceOf(slow, board([plain(0, 6), plain(10, 6), slow]), NOW), null);
});
