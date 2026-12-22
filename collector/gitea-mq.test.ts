import assert from "node:assert/strict";
import { test } from "node:test";
import { heldBy, queueEntry, queueEvents } from "./gitea-mq.ts";
import type { GhRun, GqlPr } from "./github.ts";

const SHA = "21046f15061a8898deccf0d0431d0b9be0c70347";
const pr = (summary: string | null, o: Partial<GqlPr> = {}, status = "IN_PROGRESS"): GqlPr =>
  ({
    state: "OPEN",
    isDraft: false,
    labels: { nodes: [{ name: "merge-queue" }] },
    comments: { nodes: [] },
    timelineItems: { nodes: [] },
    commits: { nodes: [{ commit: { checkSuites: { nodes: summary ? [{ checkRuns: { nodes: [{ summary, status, conclusion: null }] } }] : [] } } }] },
    ...o,
  }) as GqlPr;
const batch = (n: number, status: string, conclusion: string | null, created_at = "2026-12-21T17:00:00Z"): GhRun =>
  ({ id: n, event: "push", head_branch: `gitea-mq/batch/${n}`, status, conclusion, created_at }) as GhRun;

void test("where a PR is in the queue comes from the queue's check and its batch's run", () => {
  assert.equal(queueEntry(pr("Queued (position #3)"), [])?.state, "QUEUED");
  const testing = pr("Testing batch #72 (3 PRs)");
  assert.equal(queueEntry(testing, [])?.state, "QUEUED");
  assert.equal(queueEntry(testing, [batch(72, "in_progress", null)])?.state, "AWAITING_CHECKS");
  assert.equal(queueEntry(testing, [batch(72, "completed", "success")])?.state, "MERGEABLE");
  // A rebuilt batch is judged by its newest run.
  assert.equal(queueEntry(testing, [batch(72, "completed", "cancelled"), batch(72, "in_progress", null, "2026-12-21T17:16:00Z")])?.state, "AWAITING_CHECKS");
});

void test("a stack hint or a merged PR is not a queue entry", () => {
  assert.equal(queueEntry(pr("Stack detected — add the 'merge-queue' label to the topmost PR you want to merge"), []), null);
  assert.equal(queueEntry(pr("Merged via batch #74", { state: "MERGED" }, "COMPLETED"), []), null);
});

void test("a labelled PR the queue has not let in carries the queue's reason", () => {
  assert.equal(heldBy(pr("Blocked by open dependency #12")), "Blocked by open dependency #12");
  assert.equal(heldBy(pr("Blocked by open dependency #12", { labels: { nodes: [] } })), null);
});

void test("the queue removing its label is an ejection; a person removing it is not", () => {
  const event = (__typename: string, createdAt: string, login: string) => ({ __typename, createdAt, label: { name: "merge-queue" }, actor: { login } });
  const g = pr(null, {
    timelineItems: {
      nodes: [
        event("LabeledEvent", "2026-12-21T16:26:53Z", "someone"),
        event("UnlabeledEvent", "2026-12-21T17:16:13Z", "gaia-merge-queue"),
        event("UnlabeledEvent", "2026-12-21T18:00:00Z", "someone"),
      ],
    },
    comments: {
      nodes: [
        {
          createdAt: "2026-12-21T17:16:14Z",
          author: { login: "gaia-merge-queue" },
          body: `❌ Removed from merge queue: these jobs failed on \`${SHA}\`:\n\n- [test-python (integration)](https://example.test/job)\n`,
        },
      ],
    },
  });
  assert.deepEqual(
    queueEvents(g).map((e) => [e.kind, e.label, e.sha]),
    [
      ["enqueued", "added to merge queue", null],
      ["ejected", "ejected: test-python (integration) failed", SHA],
    ],
  );
});
