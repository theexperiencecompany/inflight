import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowJob } from "../src/model.ts";
import type { GhJob, GhRun } from "./github.ts";
import { masterRuns, shippingRun } from "./master.ts";

const def = (id: string, needs: string[] = []): WorkflowJob => ({ id, label: id, bases: [id], needs, gated: false, reusable: false });
const WORKFLOW = [
  def("detect"),
  def("changelog-sync", ["detect"]),
  def("web-build", ["detect"]),
  def("quality-gate", ["web-build"]),
  def("build-images", ["detect"]),
  def("trigger-build", ["quality-gate", "build-images"]),
  def("deploy-web", ["quality-gate", "web-build"]),
];
const at = (min: number) => new Date(Date.UTC(2026, 11, 21, 12, min)).toISOString().replace(".000", "");
const run = (id: number, min: number, conclusion: string | null): GhRun => ({
  id,
  event: "push",
  head_branch: "master",
  head_sha: `sha${id}`,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  created_at: at(min),
  run_started_at: at(min),
  updated_at: at(min + 20),
  html_url: `run/${id}`,
  run_attempt: 1,
});
const job = (name: string, conclusion: string, min = 0): GhJob => ({
  name,
  html_url: name,
  status: "completed",
  conclusion,
  started_at: at(min),
  completed_at: at(min + 5),
});
const WEB = "deploy-web / deploy-production";
const BACKEND = "trigger-build / trigger-deploy / deploy";
const ships = (runs: GhRun[], jobs: Record<number, GhJob[]>, sha = "sha1", mergedAt: string | null = null, windowStart = at(0)) => {
  const s = shippingRun(masterRuns(runs, jobs, WORKFLOW), sha, mergedAt, windowStart);
  return s && [s.ship.run.id, s.ship.verdict, s.tried.map((t) => [t.run.id, t.verdict])];
};

void test("a run that broke before any deploy started hands its PRs to the next run that ships", () => {
  const jobs = { 1: [job("web-build / cf-build", "failure"), job("deploy-web", "skipped")], 2: [job(WEB, "success", 40), job(BACKEND, "success", 42)] };
  assert.deepEqual(ships([run(1, 1, "failure"), run(2, 30, "success")], jobs), [2, "success", [[1, "failure"]]]);
});

void test("a failed run stays failed until something ships it, and follows the newest attempt", () => {
  const broke = [job("web-build / cf-build", "failure")];
  assert.deepEqual(ships([run(1, 1, "failure")], { 1: broke }), [1, "failure", []]);
  assert.deepEqual(ships([run(1, 1, "failure"), run(2, 30, "failure")], { 1: broke, 2: broke }), [2, "failure", [[1, "failure"]]]);
  assert.deepEqual(ships([run(1, 1, "failure"), run(2, 30, null)], { 1: broke, 2: [] }), [2, "running", [[1, "failure"]]]);
});

void test("web live with a broken backend image is not shipped", () => {
  const jobs = [job(WEB, "success", 10), job("build-images / docker-release", "failure"), job("trigger-build / trigger-deploy", "skipped")];
  assert.deepEqual(ships([run(1, 1, "failure")], { 1: jobs }), [1, "failure", []]);
});

void test("a side job failing after everything deployed does not undo it", () => {
  const jobs = [job(WEB, "success", 10), job(BACKEND, "success", 12), job("changelog-sync", "failure"), job("deploy-web / IndexNow (post-deploy)", "failure", 16)];
  assert.deepEqual(ships([run(1, 1, "failure")], { 1: jobs }), [1, "success", []]);
});

void test("a deploy that started after a newer push skipped itself", () => {
  const jobs = { 1: [job(BACKEND, "success", 15)], 2: [job(BACKEND, "success", 30)] };
  assert.deepEqual(ships([run(1, 1, "success"), run(2, 14, "success")], jobs), [2, "success", [[1, "cancelled"]]]);
});

void test("a run still going has not shipped, even with web already deployed", () => {
  assert.deepEqual(ships([run(1, 1, null)], { 1: [job(WEB, "success", 10)] }), [1, "running", []]);
});

void test("a PR without a run of its own ships in the next one, but only when that run is known", () => {
  const runs = [run(1, 10, "success")];
  assert.deepEqual(ships(runs, { 1: [] }, "other", at(9)), [1, "success", []]);
  assert.equal(ships(runs, { 1: [] }, "other", at(3), at(5)), null);
});
