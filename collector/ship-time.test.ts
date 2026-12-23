import assert from "node:assert/strict";
import { test } from "node:test";
import { batchStats, ejections, shipStats } from "../src/lib/ship-time.ts";
import type { Pr, Ship } from "../src/model.ts";
import type { GqlPr } from "./github.ts";
import { emptyShipLog, recordShips, shipOf } from "./ship-log.ts";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

const event = (__typename: string, hoursAgo: number, login: string) => ({ __typename, createdAt: ago(hoursAgo), label: { name: "merge-queue" }, actor: { login } });
const merged = (number: number, mergedHoursAgo: number, nodes: ReturnType<typeof event>[]): GqlPr =>
  ({ number, title: `PR ${number}`, state: "MERGED", headRefName: "b", author: { login: "me" }, mergedAt: ago(mergedHoursAgo), comments: { nodes: [] }, timelineItems: { nodes } }) as unknown as GqlPr;
const ship = (pr: number, mergedHoursAgo: number, tookHours: number): Ship => ({ pr, title: `PR ${pr}`, author: "me", queuedAt: ago(mergedHoursAgo + tookHours), mergedAt: ago(mergedHoursAgo) });

void test("the clock starts at the first label, also after an ejection and another ship", () => {
  const g = merged(1, 1, [event("LabeledEvent", 5, "me"), event("UnlabeledEvent", 4, "gaia-merge-queue"), event("LabeledEvent", 2, "me")]);
  assert.equal(shipOf(g)?.queuedAt, ago(5));
});

void test("a PR merged without the queue is not counted", () => {
  assert.equal(shipOf(merged(1, 1, [])), null);
});

void test("an empty window has no median", () => {
  const stats = shipStats([], ago(72), NOW);
  assert.deepEqual([stats.ships.length, stats.medianMs, stats.before], [0, null, { count: 0, medianMs: null }]);
  assert.equal(shipStats([ship(1, 1, 1), ship(2, 2, 1)], ago(72), NOW).medianMs, null);
});

void test("the last day is set against the one before it", () => {
  const ships = [ship(1, 1, 1), ship(2, 2, 2), ship(3, 3, 9), ship(4, 25, 3), ship(5, 26, 4), ship(6, 30, 5), ship(7, 49, 100)];
  const stats = shipStats(ships, ago(72), NOW);
  assert.equal(stats.medianMs, 2 * HOUR);
  assert.deepEqual(stats.before, { count: 3, medianMs: 4 * HOUR });
});

void test("the day before is not compared until the log covers all of it", () => {
  assert.equal(shipStats([ship(4, 25, 3)], ago(47), NOW).before, null);
});

void test("the ship log keeps what earlier reads saw, for two days, and starts over after a gap", () => {
  const log = emptyShipLog();
  const queued = [event("LabeledEvent", 40, "me")];
  recordShips(log, [merged(1, 39, queued), merged(2, 50, [event("LabeledEvent", 51, "me")])], NOW - 66 * HOUR, ago(36), NOW - 36 * HOUR);
  const firstFrom = log.from;
  recordShips(log, [merged(3, 1, queued)], NOW - 30 * HOUR, ago(0), NOW);
  assert.deepEqual(log.prs.map((s) => s.pr), [1, 3]);
  assert.equal(log.from, firstFrom);
  log.to = ago(100);
  recordShips(log, [], NOW - 30 * HOUR, ago(0), NOW);
  assert.equal(log.from, "2026-12-22T00:00:00.000Z");
});

const run = (url: string, startHoursAgo: number, tookHours: number, outcome = "success") => ({
  kind: "queue",
  url,
  label: "Merge queue",
  outcome,
  start: ago(startHoursAgo),
  end: ago(startHoursAgo - tookHours),
});
const withSpans = (number: number, spans: unknown[], markers: unknown[] = []) => ({ number, title: `PR ${number}`, spans, markers }) as unknown as Pr;

void test("a batch run counts once however many PRs it carried, and only when green and in the window", () => {
  const shared = run("a", 3, 1);
  const stats = batchStats([withSpans(1, [shared, run("red", 5, 0.1, "failure")]), withSpans(2, [shared, run("b", 6, 2)]), withSpans(3, [run("c", 8, 3), run("old", 40, 9)])], NOW);
  assert.equal(stats.runs.length, 3);
  assert.equal(stats.medianMs, 2 * HOUR);
});

void test("ejections are counted per PR over the last day", () => {
  const out = (hoursAgo: number, why: string) => ({ kind: "ejected", at: ago(hoursAgo), label: `ejected: ${why}` });
  const list = ejections([withSpans(1, [], [out(5, "lint failed")]), withSpans(2, [], [out(9, "tests failed"), out(2, "mutation failed")]), withSpans(3, [], [out(30, "old")])], NOW);
  assert.deepEqual(list.map((e) => [e.pr, e.times, e.why]), [[2, 2, "mutation failed"], [1, 1, "lint failed"]]);
});
