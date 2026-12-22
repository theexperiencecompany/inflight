import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MarkerKind, Session, Tool } from "../src/model.ts";
import { REPO } from "./repo.ts";

const HOME = homedir();
const CLAUDE_PROJECTS = join(HOME, ".claude/projects");
const CONDUCTOR_DB = join(HOME, "Library/Application Support/com.conductor.app/conductor.db");
const OPENCODE_DB = join(HOME, ".local/share/opencode/opencode.db");
const ACTIVITY_GAP_MS = 10 * 60 * 1000;

/** A command an agent ran locally that matters to a PR's path to master. */
export interface LocalEvent {
  sessionId: string;
  branch: string | null;
  kind: Extract<MarkerKind, "commit" | "push" | "gate">;
  at: string;
  durationMs: number;
  ok: boolean;
  label: string;
}

export interface SessionData {
  sessions: Session[];
  /** Every branch each session was on while it worked, for linking to PRs. */
  branchesBySession: Map<string, Set<string>>;
  /** Conductor's own workspace-to-PR links. */
  prsBySession: Map<string, Set<number>>;
  localEvents: LocalEvent[];
}

const GATE_PATTERNS: Array<[RegExp, string]> = [
  [/mise (?:run )?ci:local(?:\s+--only[ =](\S+))?/, "ci:local"],
  [/mise (?:run )?test:one/, "test:one"],
  [/mise (?:run )?mutation:one/, "mutation:one"],
  [/mise (?:run )?(?:lint:py|lint|type-check|ratchets)\b/, "lint"],
  [/mise (?:run )?pre-commit\b/, "pre-commit"],
];

function classify(command: string): { kind: LocalEvent["kind"]; label: string } | null {
  if (/\bgit commit\b/.test(command)) return { kind: "commit", label: "commit + hooks" };
  if (/\bgit push\b/.test(command)) return { kind: "push", label: "push" };
  for (const [re, name] of GATE_PATTERNS) {
    const m = command.match(re);
    if (m) return { kind: "gate", label: m[1] ? `${name} ${m[1]}` : name };
  }
  return null;
}

function isGaiaPath(path: string): boolean {
  return path.split("/").some((seg) => seg === "gaia" || seg.startsWith("gaia."));
}

function bursts(times: number[]): Array<[string, string]> {
  const sorted = times.toSorted((a, b) => a - b);
  const out: Array<[string, string]> = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (const t of sorted.slice(1)) {
    if (t - prev > ACTIVITY_GAP_MS) {
      out.push([new Date(start).toISOString(), new Date(prev).toISOString()]);
      start = t;
    }
    prev = t;
  }
  if (start !== undefined) out.push([new Date(start).toISOString(), new Date(prev).toISOString()]);
  return out;
}

interface ConductorSession {
  id: string;
  costUsd: number | null;
  tokens: number | null;
  contextPct: number | null;
  title: string;
  claudeSessionId: string | null;
  status: string;
  model: string | null;
  workspaceId: string;
  folder: string;
  branch: string | null;
  prs: number[];
}

function readConductor(): Map<string, ConductorSession> {
  const db = new DatabaseSync(CONDUCTOR_DB, { readOnly: true });
  const links = new Map<string, number[]>();
  for (const row of db
    .prepare("select workspace_id, number from workspace_pull_requests where unlinked_at is null")
    .all() as Array<{ workspace_id: string; number: number }>) {
    links.set(row.workspace_id, [...(links.get(row.workspace_id) ?? []), row.number]);
  }
  const rows = db
    .prepare(
      `select s.id, s.title, s.claude_session_id, s.status, s.model, s.estimated_cost_usd, s.total_tokens,
              s.context_used_percent, w.id as workspace_id,
              w.directory_name, w.branch
         from sessions s join workspaces w on w.id = s.workspace_id`,
    )
    .all() as Array<Record<string, string | number | null>>;
  db.close();
  const byClaudeId = new Map<string, ConductorSession>();
  for (const r of rows) {
    if (!r.claude_session_id) continue;
    byClaudeId.set(r.claude_session_id as string, {
      id: r.id as string,
      costUsd: r.estimated_cost_usd as number | null,
      tokens: r.total_tokens as number | null,
      contextPct: r.context_used_percent as number | null,
      title: r.title as string,
      claudeSessionId: r.claude_session_id as string,
      status: r.status as string,
      model: r.model as string | null,
      workspaceId: r.workspace_id as string,
      folder: r.directory_name as string,
      branch: r.branch as string | null,
      prs: links.get(r.workspace_id as string) ?? [],
    });
  }
  return byClaudeId;
}

interface TranscriptRead {
  cwd: string;
  title: string | null;
  firstPrompt: string | null;
  times: number[];
  timesByBranch: Map<string, number[]>;
  branches: Set<string>;
  /** PRs this session opened, from `gh pr create`; survives a branch rename. */
  prs: Set<number>;
  lastBranch: string | null;
  events: LocalEvent[];
  lastWords: { text: string; at: string } | null;
  midTool: boolean;
  recent: Array<{ role: "user" | "agent"; text: string; at: string }>;
}

/** Branches a command creates or pushes: agents open side worktrees and push branches they never check out here. */
const BRANCH_IN_COMMAND = [
  /git\s+(?:-C\s+\S+\s+)?(?:worktree\s+add|checkout|switch)\b[^\n;&|]*?\s(?:-[bBcC]|--create)\s+([^\s;&|'"]+)/g,
  /\bwt\s+switch\b[^\n;&|]*?(?:--create|-c)\s+([^\s;&|'"]+)/g,
  /gh\s+pr\s+create\b[^\n;&|]*?--head[= ]([^\s;&|'"]+)/g,
  /git\s+(?:-C\s+\S+\s+)?push\s+(?:-u\s+|--set-upstream\s+|-f\s+|--force-with-lease\s+)*origin\s+(?:HEAD:)?([^\s;&|'"]+)/g,
];

const NOT_A_BRANCH = new Set(["HEAD", "master", "main"]);
const GH_PR_CREATE = /(?:^|[;&|]\s*)gh\s+pr\s+create\b/;

function branchesIn(command: string): string[] {
  return BRANCH_IN_COMMAND.flatMap((re) =>
    [...command.matchAll(re)]
      .map((m) => m[1].replace(/^refs\/heads\//, "").replace(/^origin\//, ""))
      .filter((b) => !NOT_A_BRANCH.has(b)),
  );
}

/** A PR URL for the watched repo, wherever an agent printed it. */
const PR_URL = new RegExp(`https?://github\\.com/${REPO.replace(/[/.]/g, "\\$&")}/pull/(\\d+)`, "g");

function prsIn(text: string): number[] {
  return [...text.matchAll(PR_URL)].map((m) => Number(m[1]));
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b && typeof b === "object" && "text" in b && typeof b.text === "string" ? [b.text] : [])).join("\n");
}

/** How much conversation the panel shows, and how long one message may run before it is cut. */
const RECENT_MESSAGES = 12;
const MESSAGE_CHARS = 700;

/** What a person or the agent actually said: typed text, never tool output, harness reminders or command wrappers. */
function spokenText(type: unknown, content: unknown): string[] {
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? (content as Array<Record<string, unknown>>).flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
        : [];
  return type === "user" || type === "assistant" ? texts.flatMap((t) => {
        const trimmed = t.trim();
        return trimmed && !trimmed.startsWith("<") ? [trimmed] : [];
      }) : [];
}

function remember(out: TranscriptRead, role: "user" | "agent", text: string, at: string): void {
  out.recent.push({ role, text: text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS)}…` : text, at });
  if (out.recent.length > RECENT_MESSAGES) out.recent.shift();
}

const emptyRead = (): TranscriptRead => ({
  cwd: "",
  title: null,
  firstPrompt: null,
  times: [],
  timesByBranch: new Map(),
  branches: new Set(),
  prs: new Set(),
  lastBranch: null,
  events: [],
  lastWords: null,
  midTool: false,
  recent: [],
});

/** A transcript as far as it has been read. Agents only append, so the next read carries on from `offset`. */
interface Reading {
  inode: number;
  /** Bytes read, up to the end of the last whole line. */
  offset: number;
  out: TranscriptRead;
  /** Commands whose results had not been written yet. */
  pending: Map<string, { at: string; branch: string | null; kind: LocalEvent["kind"]; label: string }>;
  pendingPr: Set<string>;
}

const NEWLINE = 0x0a;

/** The whole lines after `reading.offset`, moving it past each; a line still being written waits for the next read. */
async function* newLines(path: string, reading: Reading): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  for await (const chunk of createReadStream(path, { start: reading.offset }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl >= 0; nl = chunk.indexOf(NEWLINE, from)) {
      const line = Buffer.concat([...parts, chunk.subarray(from, nl)]);
      parts = [];
      from = nl + 1;
      reading.offset += line.length + 1;
      yield line.toString("utf8");
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  }
}

/** Reads what a transcript has gained into `reading`; a subagent's file adds its branches and work to the session that spawned it. */
async function readTranscript(path: string, sessionId: string, sinceMs: number, reading: Reading, subagent: boolean): Promise<void> {
  const { out, pending, pendingPr } = reading;
  for await (const line of newLines(path, reading)) {
    if (!line) continue;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a write cut short by a crash leaves a broken line behind
    }
    if (d.type === "ai-title" && typeof d.aiTitle === "string") out.title ??= d.aiTitle;
    if (d.type === "custom-title" && typeof d.customTitle === "string") out.title = d.customTitle;
    if (d.type !== "user" && d.type !== "assistant") continue;
    if (d.isSidechain && !subagent) continue;
    if (typeof d.cwd === "string" && !subagent) out.cwd = d.cwd;
    const ts = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
    const branch = typeof d.gitBranch === "string" && d.gitBranch !== "HEAD" ? d.gitBranch : null;
    // A branch and a PR link outlive the activity window: a long-lived session that opened a still-open PR
    // belongs to that conversation even after it has moved on to another branch.
    if (branch) out.branches.add(branch);
    const inWindow = !Number.isNaN(ts) && ts >= sinceMs;
    if (inWindow) {
      out.times.push(ts);
      if (branch) {
        const branchTimes = out.timesByBranch.get(branch) ?? [];
        branchTimes.push(ts);
        out.timesByBranch.set(branch, branchTimes);
        if (!subagent) out.lastBranch = branch;
      }
    }
    const content = (d.message as { content?: unknown } | undefined)?.content;
    if (inWindow && !subagent)
      for (const text of spokenText(d.type, content)) remember(out, d.type === "user" ? "user" : "agent", text, d.timestamp as string);
    if (inWindow && typeof content === "string" && d.type === "user" && !subagent) out.firstPrompt ??= content.slice(0, 120);
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (inWindow && !subagent && d.type === "assistant" && block.type === "text" && typeof block.text === "string" && block.text.trim())
        out.lastWords = { text: block.text.trim(), at: d.timestamp as string };
      if (inWindow && !subagent && d.type === "assistant") out.midTool = block.type === "tool_use";
      if (inWindow && !subagent && d.type === "user" && block.type === "tool_result") out.midTool = false;
      if (block.type === "tool_use" && block.name === "Bash") {
        const command = String((block.input as { command?: string })?.command ?? "");
        for (const b of branchesIn(command)) {
          out.branches.add(b);
          if (!inWindow) continue;
          const branchTimes = out.timesByBranch.get(b) ?? [];
          branchTimes.push(ts);
          out.timesByBranch.set(b, branchTimes);
          if (!subagent) out.lastBranch = b;
        }
        if (GH_PR_CREATE.test(command)) pendingPr.add(block.id as string);
        const c = classify(command);
        if (c && inWindow) pending.set(block.id as string, { at: d.timestamp as string, branch, ...c });
      }
      if (block.type === "tool_result") {
        if (pendingPr.delete(block.tool_use_id as string))
          for (const n of prsIn(resultText(block.content))) out.prs.add(n);
        const p = pending.get(block.tool_use_id as string);
        if (!p) continue;
        pending.delete(block.tool_use_id as string);
        out.events.push({
          sessionId,
          branch: p.branch,
          kind: p.kind,
          at: p.at,
          durationMs: ts - Date.parse(p.at),
          ok: block.is_error !== true,
          label: p.label,
        });
      }
    }
  }
}

/** Transcripts by path. They run to 100 MB and more, so a round reads only what agents appended since the last one. */
const readings = new Map<string, Reading>();

export async function readFile(path: string, sessionId: string, sinceMs: number, subagent: boolean): Promise<TranscriptRead> {
  const { size, ino } = statSync(path);
  let reading = readings.get(path);
  // A shorter or different file was rewritten, not appended to: start over.
  if (!reading || reading.inode !== ino || size < reading.offset) {
    reading = { inode: ino, offset: 0, out: emptyRead(), pending: new Map(), pendingPr: new Set() };
    readings.set(path, reading);
  }
  if (size > reading.offset) await readTranscript(path, sessionId, sinceMs, reading, subagent);
  return reading.out;
}

/** A session's own transcript, with its subagents' branches, work and local checks folded in. */
async function readSession(file: string, sessionId: string, sinceMs: number): Promise<TranscriptRead | null> {
  const main = await readFile(file, sessionId, sinceMs, false);
  const out: TranscriptRead = {
    ...main,
    times: [...main.times],
    timesByBranch: new Map([...main.timesByBranch].map(([b, t]) => [b, [...t]])),
    branches: new Set(main.branches),
    prs: new Set(main.prs),
    events: [...main.events],
  };
  const subagents = join(file.replace(/\.jsonl$/, ""), "subagents");
  if (existsSync(subagents))
    for (const f of readdirSync(subagents).filter((x) => x.endsWith(".jsonl"))) {
      const path = join(subagents, f);
      if (statSync(path).mtimeMs < sinceMs) continue;
      const sub = await readFile(path, sessionId, sinceMs, true);
      out.times.push(...sub.times);
      for (const [b, t] of sub.timesByBranch) out.timesByBranch.set(b, [...(out.timesByBranch.get(b) ?? []), ...t]);
      for (const b of sub.branches) out.branches.add(b);
      for (const n of sub.prs) out.prs.add(n);
      out.events.push(...sub.events);
    }
  // A reading lives as long as the uploader, so what has left the window since it was read is dropped here.
  const inWindow = (t: number) => t >= sinceMs;
  out.times = out.times.filter(inWindow);
  out.timesByBranch = new Map([...out.timesByBranch].flatMap(([b, t]) => (t.some(inWindow) ? [[b, t.filter(inWindow)] as const] : [])));
  out.events = out.events.filter((e) => inWindow(Date.parse(e.at)));
  return out.times.length ? out : null;
}

function currentBranch(dir: string): string | null {
  if (!existsSync(dir)) return null;
  try {
    return execFileSync("git", ["-C", dir, "branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null; // the folder is no longer a git checkout
  }
}

/**
 * OpenCode stamps when a turn began and when it ended and never clears either, so a session is at work only while the
 * start is the later one. Older sessions have no stamps; for them, a write in the last two minutes stands in.
 */
export function openCodeBusy(busyAt: number | null, idleAt: number | null, updatedAt: number, now: number): boolean {
  if (busyAt) return busyAt > (idleAt ?? 0);
  return !idleAt && now - updatedAt < 2 * 60 * 1000;
}

/** OpenCode stores the model as JSON like {"id": "..."}; anything else means no model is known. */
function modelId(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && "id" in parsed && typeof parsed.id === "string" ? parsed.id : null;
  } catch {
    return null; // a model column that is not JSON names no model
  }
}

function readOpenCodeMessages(db: DatabaseSync, sessionId: string, directory: string, sinceMs: number): TranscriptRead {
  const out = emptyRead();
  out.cwd = directory;
  const rows = db
    .prepare("select type, time_created, data from session_message where session_id = ? and time_created >= ? order by seq")
    .all(sessionId, sinceMs) as Array<{ type: string; time_created: number; data: string }>;
  const pendingPr = new Set<string>();
  let activeBranch: string | null = null;
  const at = (ts: number) => new Date(ts).toISOString();
  const seenOn = (branch: string, ts: number) => {
    const times = out.timesByBranch.get(branch) ?? [];
    times.push(ts);
    out.timesByBranch.set(branch, times);
  };
  for (const row of rows) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = Number(row.time_created);
    if (row.type === "location-switched") {
      if (!Number.isNaN(ts) && ts >= sinceMs) out.times.push(ts);
      const location = (d.location as { directory?: unknown } | undefined)?.directory;
      if (typeof location === "string") {
        out.cwd = location;
        const branch = currentBranch(location);
        if (branch) {
          activeBranch = branch;
          out.branches.add(branch);
          out.lastBranch = branch;
          seenOn(branch, ts);
        }
      }
      continue;
    }
    if (row.type === "user") {
      if (!Number.isNaN(ts) && ts >= sinceMs) out.times.push(ts);
      const text = typeof d.text === "string" ? d.text.trim() : "";
      if (text) {
        remember(out, "user", text, at(ts));
        out.firstPrompt ??= text.slice(0, 120);
      }
      if (activeBranch) seenOn(activeBranch, ts);
      continue;
    }
    if (row.type !== "assistant") continue;
    if (!Number.isNaN(ts) && ts >= sinceMs) out.times.push(ts);
    const content = Array.isArray(d.content) ? (d.content as Array<Record<string, unknown>>) : [];
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        out.lastWords = { text: block.text.trim(), at: at(ts) };
        remember(out, "agent", block.text.trim(), out.lastWords.at);
      }
      if (block.type !== "tool") continue;
      out.midTool = true;
      const toolId = typeof block.id === "string" ? block.id : "";
      const state = block.state as { input?: Record<string, unknown>; content?: unknown; status?: string } | undefined;
      const command = typeof state?.input?.command === "string" ? state.input.command : "";
      if (command) {
        for (const branch of branchesIn(command)) {
          out.branches.add(branch);
          activeBranch = branch;
          out.lastBranch = branch;
          seenOn(branch, ts);
        }
        if (toolId && GH_PR_CREATE.test(command)) pendingPr.add(toolId);
      }
      if (toolId && pendingPr.delete(toolId)) {
        for (const n of prsIn(resultText(state?.content))) out.prs.add(n);
      }
      if (state?.status === "completed") out.midTool = false;
    }
    if (activeBranch) seenOn(activeBranch, ts);
  }
  return out;
}

interface OpenCodeSession {
  session: Session;
  branches: Set<string>;
  prs: Set<number>;
}

function readOpenCode(sinceMs: number, knownBranches: Set<string> | null): OpenCodeSession[] {
  if (!existsSync(OPENCODE_DB)) return [];
  const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
  const rows = db
    .prepare(
      `select id, title, directory, model, time_created, time_updated, time_busy, time_idle, cost, tokens_input, tokens_output
         from session_v2 where time_updated >= ? and parent_id is null and time_archived is null and tokens_input > 0`,
    )
    .all(sinceMs) as Array<Record<string, string | number | null>>;
  const out = rows.flatMap((r) => {
    const directory = String(r.directory);
    const read = readOpenCodeMessages(db, String(r.id), directory, sinceMs);
    const branch = read.lastBranch ?? currentBranch(directory);
    if (branch) {
      read.branches.add(branch);
      read.lastBranch ??= branch;
    }
    const relevant = isGaiaPath(directory) || read.prs.size > 0 || [...read.branches].some((b) => (knownBranches ? knownBranches.has(b) : true));
    if (!relevant) return [];
    const start = read.times.length ? new Date(Math.min(...read.times)).toISOString() : new Date(Number(r.time_created)).toISOString();
    const end = read.times.length ? new Date(Math.max(...read.times)).toISOString() : new Date(Number(r.time_updated)).toISOString();
    return [
      {
        session: {
          id: String(r.id),
          tool: "opencode" as const,
          title: String(r.title || "Untitled"),
          folder: basename(directory),
          branch: read.lastBranch,
          state: openCodeBusy(r.time_busy as number | null, r.time_idle as number | null, Number(r.time_updated), Date.now()) ? ("running" as const) : ("idle" as const),
          model: modelId(r.model),
          start,
          end,
          activity: bursts(read.times.length ? read.times : [Number(r.time_created), Number(r.time_updated)]),
          branchActivity: Object.fromEntries([...read.timesByBranch].map(([b, times]) => [b, bursts(times)])),
          lastWords: read.lastWords,
          recent: read.recent,
          activity_state: read.midTool ? ("tool" as const) : read.lastWords ? ("talking" as const) : null,
          costUsd: Number(r.cost) || null,
          tokens: Number(r.tokens_input) + Number(r.tokens_output) || null,
          contextPct: null,
        },
        branches: read.branches,
        prs: read.prs,
      },
    ];
  });
  db.close();
  return out;
}

function conductorState(status: string): Session["state"] {
  if (status === "working") return "running";
  if (status === "needs_user" || status === "waiting_for_user") return "waiting";
  return "idle";
}

export async function collectSessions(sinceMs: number, knownBranches: Set<string> | null = null): Promise<SessionData> {
  const conductor = readConductor();
  const data: SessionData = {
    sessions: [],
    branchesBySession: new Map(),
    prsBySession: new Map(),
    localEvents: [],
  };
  const isWatched = (cwd: string, branches: Set<string>, prs: Set<number>) =>
    isGaiaPath(cwd) || prs.size > 0 || [...branches].some((b) => (knownBranches ? knownBranches.has(b) : true));
  const files = readdirSync(CLAUDE_PROJECTS, { withFileTypes: true })
    .flatMap((d) => {
      if (!d.isDirectory()) return [];
      const full = join(CLAUDE_PROJECTS, d.name);
      return readdirSync(full).flatMap((f) => (f.endsWith(".jsonl") ? [join(full, f)] : []));
    });
  for (const file of files) {
    if (statSync(file).mtimeMs < sinceMs) continue;
    const claudeId = basename(file, ".jsonl");
    const t = await readSession(file, claudeId, sinceMs);
    if (!t || !isWatched(t.cwd, t.branches, t.prs)) continue;
    const c = conductor.get(claudeId);
    const tool: Tool = c ? "conductor" : t.cwd.includes("/.bb-plugins/") ? "bb" : "claude-code";
    const id = c?.id ?? claudeId;
    const times = t.times;
    data.sessions.push({
      id,
      tool,
      title: c?.title ?? t.title ?? t.firstPrompt ?? "Untitled",
      folder: c?.folder ?? basename(t.cwd),
      branch: t.lastBranch ?? c?.branch ?? null,
      state: c ? conductorState(c.status) : Date.now() - Math.max(...times) < 2 * 60 * 1000 ? "running" : "idle",
      model: c?.model ?? null,
      start: new Date(Math.min(...times)).toISOString(),
      end: new Date(Math.max(...times)).toISOString(),
      activity: bursts(times),
      branchActivity: Object.fromEntries([...t.timesByBranch].map(([b, ts]) => [b, bursts(ts)])),
      url: c ? `conductor://workspace?id=${c.workspaceId}&session=${c.id}` : undefined,
      lastWords: t.lastWords,
      recent: t.recent,
      activity_state: t.midTool ? "tool" : t.lastWords ? "talking" : null,
      costUsd: c?.costUsd ?? null,
      tokens: c?.tokens ?? null,
      contextPct: c?.contextPct ?? null,
    });
    data.branchesBySession.set(id, t.branches);
    const prs = new Set([...(c?.prs ?? []), ...t.prs]);
    if (prs.size) data.prsBySession.set(id, prs);
    data.localEvents.push(...t.events.map((e) => ({ ...e, sessionId: id })));
  }
  for (const o of readOpenCode(sinceMs, knownBranches)) {
    data.sessions.push(o.session);
    data.branchesBySession.set(o.session.id, o.branches);
    if (o.prs.size) data.prsBySession.set(o.session.id, o.prs);
  }
  return data;
}
