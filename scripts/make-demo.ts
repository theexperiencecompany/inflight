// Builds public/demo-snapshot.json: every section of the board filled with a realistic state, using real merged PR
// titles and a real snapshot's workflow, job timings and run templates so ETAs, progress and run graphs all work.
// Usage: node scripts/make-demo.ts <real-snapshot.json>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { ImageBuild, ImageKind, Lane, Marker, NeedsYou, Outcome, Pr, Session, Ship, Snapshot, Span, StageKind } from "../src/model.ts";

const source = process.argv[2];
if (!source) throw new Error("usage: pnpm demo <snapshot.json>  (a real snapshot from pnpm collect)");
const real = JSON.parse(readFileSync(source, "utf8")) as Snapshot;
const NOW = Date.parse(real.generatedAt);
const MIN = 60_000;
const at = (minAgo: number) => new Date(NOW - minAgo * MIN).toISOString();

/** The longest successful run of a stage in the real snapshot, used as the shape of every demo run of that stage. */
function template(kind: StageKind): Span {
  const spans = real.prs.flatMap((p) => p.spans.filter((s) => s.kind === kind && s.outcome === "success" && s.end && s.lanes?.length));
  const best = spans.toSorted((a, b) => (b.lanes?.length ?? 0) - (a.lanes?.length ?? 0))[0];
  if (!best) throw new Error(`no ${kind} run to copy`);
  return best;
}

interface RunOpts {
  /** Minutes it took; omit for a run still going. */
  took?: number;
  outcome?: Outcome;
  failLane?: string;
  label?: string;
  behindPr?: number;
}

/** A run shaped like the real template, started `startMinAgo`, finished or cut off at now. */
function run(kind: StageKind, startMinAgo: number, o: RunOpts = {}): Span {
  const t = template(kind);
  const t0 = Date.parse(t.start);
  const scale = o.took ? (o.took * MIN) / (Date.parse(t.end!) - t0) : 1;
  const start = NOW - startMinAgo * MIN;
  const shift = (iso: string) => start + (Date.parse(iso) - t0) * scale;
  const live = o.took === undefined;
  const lanes: Lane[] = (t.lanes ?? []).flatMap((l) => {
    const s = shift(l.start);
    const e = l.end ? shift(l.end) : null;
    if (live && s > NOW) return [];
    const running = live && (e === null || e > NOW);
    const failed = o.failLane !== undefined && l.name.startsWith(o.failLane);
    return [
      {
        ...l,
        start: new Date(s).toISOString(),
        end: running ? null : new Date(e!).toISOString(),
        outcome: running ? "running" : failed ? "failure" : l.outcome,
      },
    ];
  });
  const end = live ? null : new Date(start + o.took! * MIN).toISOString();
  return {
    kind,
    start: new Date(start).toISOString(),
    end,
    outcome: live ? "running" : (o.outcome ?? "success"),
    label: o.label ?? { checks: "PR checks", queue: "Merge queue", verify: "Master build", deploy: "Deploy" }[kind as "checks"],
    url: t.url,
    lanes,
    skipped: t.skipped,
    ...(o.behindPr ? { behindPr: o.behindPr } : {}),
  };
}

const ready = (startMinAgo: number, endMinAgo: number | null): Span => ({
  kind: "ready",
  start: at(startMinAgo),
  end: endMinAgo === null ? null : at(endMinAgo),
  outcome: endMinAgo === null ? "running" : "success",
  label: "Ready, not queued",
});

const mark = (kind: Marker["kind"], minAgo: number, label: string, ok = true): Marker => ({ kind, at: at(minAgo), label, ok });

const merged = real.prs.filter((p) => p.state === "merged");
let titleIndex = 0;
const nextTitle = () => merged[titleIndex++ % merged.length];

interface PrSpec {
  openedMinAgo: number;
  spans: Span[];
  markers?: Marker[];
  state?: Pr["state"];
  draft?: boolean;
  mergedMinAgo?: number;
  queue?: Pr["queue"];
  needsYou?: NeedsYou[];
  threads?: number;
  sessions?: string[];
  stackParent?: number | null;
  stackChildren?: number[];
}

const prs: Pr[] = [];
function pr(spec: PrSpec): Pr {
  const src = nextTitle();
  const p: Pr = {
    number: src.number,
    title: src.title,
    url: src.url,
    author: "aryanranderiya",
    branch: `demo/${src.number}`,
    base: "master",
    state: spec.state ?? "open",
    isDraft: spec.draft ?? false,
    createdAt: at(spec.openedMinAgo),
    mergedAt: spec.mergedMinAgo === undefined ? null : at(spec.mergedMinAgo),
    additions: src.additions,
    deletions: src.deletions,
    changedFiles: src.changedFiles,
    stackParent: spec.stackParent ?? null,
    stackChildren: spec.stackChildren ?? [],
    mergeState: "CLEAN",
    unresolvedThreads: spec.threads ?? 0,
    queue: spec.queue ?? null,
    queueHeld: null,
    spans: spec.spans,
    markers: [mark("opened", spec.openedMinAgo, "PR opened"), ...(spec.markers ?? [])].toSorted((a, b) => a.at.localeCompare(b.at)),
    sessionIds: spec.sessions ?? [],
    needsYou: spec.needsYou ?? [],
    shippedBy: null,
    local: null,
  };
  prs.push(p);
  return p;
}

// Shipping: one deploying, one on master's build.
pr({
  openedMinAgo: 120,
  state: "merged",
  mergedMinAgo: 14,
  sessions: ["s-conductor-1"],
  spans: [run("checks", 110, { took: 16 }), ready(94, 40), run("queue", 40, { took: 26 }), run("verify", 14, { took: 9 }), run("deploy", 3)],
  markers: [mark("enqueued", 40, "added to merge queue"), mark("merged", 14, "merged")],
});
pr({
  openedMinAgo: 160,
  state: "merged",
  mergedMinAgo: 19,
  sessions: ["s-claude-1"],
  // Master is slower than 9 in 10 builds here, so the board shows its red "running slow" projection.
  spans: [run("checks", 150, { took: 18 }), ready(132, 45), run("queue", 45, { took: 25 }), run("verify", 18)],
  markers: [mark("enqueued", 45, "added to merge queue"), mark("merged", 19, "merged")],
});

// Merge queue: building, built green, waiting for a slot after an ejection.
const q1 = pr({
  openedMinAgo: 95,
  queue: { position: 1, state: "AWAITING_CHECKS", etaSeconds: null },
  sessions: ["s-conductor-1"],
  spans: [run("checks", 85, { took: 17 }), ready(68, 12), run("queue", 11)],
  markers: [mark("enqueued", 12, "added to merge queue")],
});
pr({
  openedMinAgo: 80,
  queue: { position: 2, state: "MERGEABLE", etaSeconds: null },
  sessions: ["s-claude-1"],
  spans: [run("checks", 70, { took: 15 }), ready(55, 30), run("queue", 29, { took: 22, behindPr: q1.number })],
  markers: [mark("enqueued", 30, "added to merge queue")],
});
pr({
  openedMinAgo: 150,
  queue: { position: 3, state: "QUEUED", etaSeconds: null },
  sessions: ["s-conductor-2"],
  spans: [
    run("checks", 140, { took: 16 }),
    ready(124, 95),
    run("queue", 95, { took: 21, outcome: "failure", failLane: "test-python" }),
    run("checks", 70, { took: 15 }),
    ready(55, 8),
  ],
  markers: [mark("enqueued", 95, "added to merge queue"), mark("ejected", 74, "ejected: failed checks", false), mark("enqueued", 8, "added to merge queue")],
});

// Ready, not queued: a two-PR stack and one on its own.
const base = pr({
  openedMinAgo: 150,
  needsYou: ["ready-to-merge"],
  sessions: ["s-conductor-2"],
  spans: [run("checks", 140, { took: 16 }), ready(124, null)],
  stackChildren: [],
});
const child = pr({
  openedMinAgo: 120,
  needsYou: ["ready-to-merge"],
  sessions: ["s-conductor-2"],
  spans: [run("checks", 110, { took: 18 }), ready(92, null)],
  stackParent: base.number,
  threads: 1,
});
base.stackChildren.push(child.number);
child.base = base.branch;
pr({ openedMinAgo: 70, needsYou: ["ready-to-merge"], sessions: ["s-opencode-1"], spans: [run("checks", 60, { took: 14 }), ready(46, null)] });

// Checks running: one on a PR, one on a draft.
pr({ openedMinAgo: 40, sessions: ["s-claude-1"], spans: [run("checks", 9)] });
pr({ openedMinAgo: 25, draft: true, sessions: ["s-opencode-1"], spans: [run("checks", 4)] });

// Failing: nobody on it, and an ejection an agent is already fixing.
pr({
  openedMinAgo: 140,
  needsYou: ["failed-unattended"],
  spans: [run("checks", 130, { took: 14 }), run("checks", 50, { took: 13, outcome: "failure", failLane: "lint-python" })],
});
pr({
  openedMinAgo: 140,
  sessions: ["s-conductor-1"],
  spans: [run("checks", 130, { took: 16 }), ready(114, 60), run("queue", 60, { took: 24, outcome: "failure", failLane: "mutation" })],
  markers: [mark("enqueued", 60, "added to merge queue"), mark("ejected", 36, "ejected: failed checks", false)],
});

// A failure with review threads on top.
pr({ openedMinAgo: 120, needsYou: ["review-threads"], threads: 3, spans: [run("checks", 110, { took: 15, outcome: "failure", failLane: "ts-build-test" })] });

// In review: green, held back by unresolved threads.
pr({ openedMinAgo: 75, needsYou: ["review-threads"], threads: 2, spans: [run("checks", 65, { took: 15 })] });
pr({ openedMinAgo: 55, needsYou: ["review-threads"], threads: 4, sessions: ["s-conductor-2"], spans: [run("checks", 45, { took: 16 })] });

// Agents working: no CI yet, an agent on the branch right now.
pr({ openedMinAgo: 30, sessions: ["s-opencode-2"], spans: [] });
pr({ openedMinAgo: 18, sessions: ["s-claude-2"], spans: [] });

// Drafts: green but still drafts.
pr({ openedMinAgo: 130, draft: true, spans: [run("checks", 120, { took: 14 })] });
pr({ openedMinAgo: 90, draft: true, sessions: ["s-opencode-1"], spans: [run("checks", 80, { took: 15 })] });

/** A stable made-up commit per deploy, so its images line up with the PRs it shipped. */
const demoSha = (minAgo: number) => createHash("sha1").update(`demo-${minAgo}`).digest("hex");
const tagOf = (sha: string, minAgo: number) => {
  const d = new Date(NOW - minAgo * MIN);
  return `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCDate()}.${sha.slice(0, 7)}`;
};
const IMAGE_SET: Array<[ImageBuild["repo"], ImageKind, string, number]> = [
  ["gaia", "api", "API", 1_930e6],
  ["gaia-voice-agent", "voice", "Voice agent", 742e6],
  ["gaia-bot-discord", "discord", "Discord bot", 310e6],
  ["gaia-bot-slack", "slack", "Slack bot", 305e6],
  ["gaia-bot-telegram", "telegram", "Telegram bot", 298e6],
  ["gaia-grafana", "grafana", "Grafana", 133e6],
];
/** Which images each demo deploy rebuilt: the newest rebuilt the API, an older one the bots too. */
const REBUILT: Record<number, string[]> = { 20: ["gaia", "gaia-voice-agent", "gaia-grafana"], 40: ["gaia-bot-discord", "gaia-bot-slack", "gaia-bot-telegram"], 75: ["gaia", "gaia-voice-agent"] };

// Shipped: five merges, two of them in one deploy.
for (const [i, minAgo] of [20, 40, 40, 60, 75].entries()) {
  const p = pr({
    openedMinAgo: minAgo + 80,
    state: "merged",
    mergedMinAgo: minAgo + 14,
    spans: [run("checks", minAgo + 75, { took: 15 }), ready(minAgo + 60, minAgo + 35), run("queue", minAgo + 35, { took: 21 }), run("verify", minAgo + 14, { took: 9 }), run("deploy", minAgo + 5, { took: 5 })],
    markers: [mark("enqueued", minAgo + 35, "added to merge queue"), mark("merged", minAgo + 14, "merged"), mark("deployed", minAgo, "live in production")],
  });
  p.shippedBy = { runId: 9000 + (minAgo === 40 ? 95 : i), sha: demoSha(minAgo), url: real.prs[0].url, withPrs: [], outcome: "success" };
}
const pairs = prs.filter((p) => p.shippedBy?.runId === 9095);
for (const p of pairs) p.shippedBy!.withPrs = pairs.filter((q) => q !== p).map((q) => q.number);

// Quiet: open and idle.
pr({ openedMinAgo: 900, spans: [run("checks", 880, { took: 15 })] });
pr({ openedMinAgo: 600, spans: [run("checks", 590, { took: 14 })] });

const burst = (fromMinAgo: number, toMinAgo: number): [string, string] => [at(fromMinAgo), at(toMinAgo)];
const prsOf = (id: string) => prs.filter((p) => p.sessionIds.includes(id));
/** Agents work in short bursts: one when the PR opens, one midway, and one now if the session is still going. */
function bursts(openedMinAgo: number, running: boolean): Array<[string, string]> {
  const mid = openedMinAgo / 2;
  const out: Array<[string, string]> = [burst(openedMinAgo, Math.max(openedMinAgo - 12, 1)), burst(mid, Math.max(mid - 6, 1))];
  if (running) out.push(burst(Math.min(8, openedMinAgo), 0));
  return out;
}
const session = (id: string, s: Omit<Session, "id" | "branchActivity" | "activity" | "branch">): Session => {
  const mine = prsOf(id);
  const opened = (p: Pr) => (NOW - Date.parse(p.createdAt)) / MIN;
  const running = s.state === "running";
  return {
    id,
    ...s,
    branch: mine[0]?.branch ?? null,
    activity: mine.flatMap((p, i) => bursts(opened(p), running && i === 0)),
    branchActivity: Object.fromEntries(mine.map((p, i) => [p.branch, bursts(opened(p), running && i === 0)])),
  };
};
const recent = (pairsOfText: Array<[Session["recent"][number]["role"], string, number]>) => pairsOfText.map(([role, text, minAgo]) => ({ role, text, at: at(minAgo) }));

const sessions: Session[] = [
  session("s-conductor-1", {
    tool: "conductor",
    title: "Bot images and deploy fixes",
    folder: "tripoli",
    state: "running",
    model: "opus-5-5",
    start: at(200),
    end: at(0),
    lastWords: { text: "The queue run is green on lint and unit tests; integration is still running. I'll merge as soon as it passes.", at: at(1) },
    recent: recent([
      ["user", "can you get this through the queue tonight?", 20],
      ["agent", "Yes. **Checks passed** on the last push, so I added it to the queue. It is building on top of the entry ahead of it.", 18],
      ["agent", "The queue run is green on lint and unit tests; integration is still running. I'll merge as soon as it passes.", 1],
    ]),
    activity_state: "tool",
    costUsd: 38.42,
    tokens: 134_000_000,
    contextPct: 58,
    url: "conductor://workspace",
  }),
  session("s-conductor-2", {
    tool: "conductor",
    title: "MCP token refresh",
    folder: "minnetonka",
    state: "idle",
    model: "opus-5-5",
    start: at(300),
    end: at(25),
    lastWords: { text: "Both PRs are green and stacked. Queue the bottom one and the top lands with it.", at: at(25) },
    recent: recent([["agent", "Both PRs are green and stacked. Queue the bottom one and the top lands with it.", 25]]),
    activity_state: "talking",
    costUsd: 233.87,
    tokens: 551_000_000,
    contextPct: 86,
    url: "conductor://workspace",
  }),
  session("s-claude-1", {
    tool: "claude-code",
    title: "Stream stall fallback",
    folder: "gaia",
    state: "running",
    model: "opus-5-5",
    start: at(160),
    end: at(0),
    lastWords: { text: "Writing the regression test for the 45-second stall now.", at: at(0) },
    recent: recent([["agent", "Writing the regression test for the 45-second stall now.", 0]]),
    activity_state: "talking",
    costUsd: 12.1,
    tokens: 41_000_000,
    contextPct: 31,
  }),
  session("s-opencode-2", {
    tool: "opencode",
    title: "Briefing edition layout",
    folder: "gaia",
    state: "running",
    model: "muse-spark-1.3",
    start: at(30),
    end: at(0),
    lastWords: { text: "Splitting the edition renderer so the briefing layout can be tested on its own.", at: at(0) },
    recent: recent([["agent", "Splitting the edition renderer so the briefing layout can be tested on its own.", 0]]),
    activity_state: "tool",
    costUsd: null,
    tokens: null,
    contextPct: null,
  }),
  session("s-claude-2", {
    tool: "claude-code",
    title: "Calendar trigger window",
    folder: "gaia",
    state: "running",
    model: "opus-5-5",
    start: at(18),
    end: at(0),
    lastWords: { text: "Reproducing the early trigger against a recorded calendar before touching the window.", at: at(1) },
    recent: recent([["agent", "Reproducing the early trigger against a recorded calendar before touching the window.", 1]]),
    activity_state: "talking",
    costUsd: 4.2,
    tokens: 14_000_000,
    contextPct: 12,
  }),
  session("s-opencode-1", {
    tool: "opencode",
    title: "Chip styling after HeroUI v3",
    folder: "gaia",
    state: "idle",
    model: "muse-spark-1.3",
    start: at(70),
    end: at(12),
    lastWords: null,
    recent: [],
    activity_state: null,
    costUsd: null,
    tokens: null,
    contextPct: null,
  }),
];

const builds: Record<string, ImageBuild[]> = {};
for (const [minAgo, repos] of Object.entries(REBUILT)) {
  const sha = demoSha(Number(minAgo));
  builds[sha] = IMAGE_SET.filter(([repo]) => repos.includes(repo)).map(([repo, kind, label, size]) => ({
    repo,
    kind,
    label,
    tag: repo === "gaia-grafana" ? sha : tagOf(sha, Number(minAgo)),
    digest: `sha256:${createHash("sha256").update(repo + sha).digest("hex")}`,
    createdAt: at(Number(minAgo) + 8),
    sizeBytes: size,
    platforms: ["linux/amd64"],
    live: Object.entries(REBUILT).find(([, rs]) => rs.includes(repo))?.[0] === minAgo,
  }));
}
const live = IMAGE_SET.map(([repo, kind, label]) => {
  const b = Object.values(builds).flat().find((x) => x.repo === repo && x.live);
  const reports = kind !== "voice" && kind !== "grafana";
  const commit = Object.entries(builds).find(([, list]) => list.includes(b!))?.[0].slice(0, 8) ?? null;
  return {
    repo,
    kind,
    label,
    source: reports ? ("health" as const) : ("registry" as const),
    commit: reports ? commit : null,
    status: reports ? (kind === "api" ? "online" : "ok") : null,
    healthy: reports ? true : null,
    tag: b?.tag ?? null,
  };
});

// Two days of queue-to-merge times, the last one a little quicker than the one before.
const ships: Ship[] = Array.from({ length: 48 }, (_, i) => {
  const src = merged[i % merged.length];
  const mergedMinAgo = 30 + i * 58;
  const took = (mergedMinAgo < 24 * 60 ? 28 : 35) + ((i * 7) % 13) + (i % 11 === 4 ? 45 : 0);
  return { pr: src.number, title: src.title, author: "aryanranderiya", queuedAt: at(mergedMinAgo + took), mergedAt: at(mergedMinAgo) };
}).toReversed();

const demo: Snapshot = {
  ...real,
  windowStart: at(30 * 60),
  ships: { from: at(50 * 60), to: at(0), prs: ships },
  prs,
  sessions,
  sources: { githubAt: at(0), localAt: at(0), githubError: null },
  registry: { builds, live, readAt: at(0) },
  accuracy: {
    live: { estimates: 38, prs: 7, medianAbsSec: 150, p90AbsSec: 420, biasSec: 60 },
    checks: { estimates: 61, prs: 12, medianAbsSec: 70, p90AbsSec: 210, biasSec: -20 },
  },
};
writeFileSync(new URL("../public/demo-snapshot.json", import.meta.url), JSON.stringify(demo));
console.log(`${prs.length} demo PRs, ${sessions.length} sessions`);
