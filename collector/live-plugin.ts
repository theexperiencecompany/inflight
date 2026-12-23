import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Http2SecureServer } from "node:http2";
import type { Connect, Plugin } from "vite";
import type { RefreshState, RefreshTrigger, ShipLog, Snapshot } from "../src/model.ts";
import { GITHUB_POLL_MS, HEARTBEAT_MS } from "../src/lib/freshness.ts";
import { emptyLog, type EstimateLog } from "./accuracy.ts";
import { assemble, type GithubData, type LocalData } from "./assemble.ts";
import type { GhJob, GhRun } from "./github.ts";
import { emptyShipLog } from "./ship-log.ts";
import { collectGithub, emptyCache, jobsKey } from "./github-state.ts";
import { trackProgress } from "./refresh-progress.ts";

const WINDOW_HOURS = 30;
/** PR, queue and review events need a re-read; one per burst keeps API use to a handful of calls. */
const WEBHOOK_DEBOUNCE_MS = 1_500;
/** A webhook burst patches the board many times a second; clients hear about it at most this often. */
const BROADCAST_EVERY_MS = 1_000;
/** Refresh progress moves once per run's jobs; a few updates a second is enough to watch it. */
const PROGRESS_EVERY_MS = 250;
/** Only ci.yml's runs are on the board. */
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const MAX_BODY_BYTES = 25 * 1024 * 1024;
/**
 * GitHub delivers to a listener of its own that answers nothing but signed webhook posts, so the public tunnel
 * (Tailscale Funnel) can point at it while the board itself stays on the tailnet.
 */
const WEBHOOK_PORT = Number(process.env.INFLIGHT_WEBHOOK_PORT ?? 5198);

/** The last GitHub and Mac data, on disk, so a restart shows the board as it was instead of a blank one. */
const STATE_FILE = process.env.INFLIGHT_STATE ?? join(homedir(), ".cache/inflight/state.json");
/** The saved state is several MB; writing it once per half minute is plenty for surviving a restart. */
const SAVE_EVERY_MS = 30_000;

interface SavedState {
  github: GithubData | null;
  local: LocalData | null;
  estimates?: EstimateLog;
  ships?: ShipLog;
}

function loadState(): SavedState {
  if (!existsSync(STATE_FILE)) return { github: null, local: null };
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as SavedState;
}

function saveState(state: SavedState): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  // Write beside it, then rename over it: a crash mid-write can never leave a half file to load at the next start.
  const partial = `${STATE_FILE}.partial`;
  writeFileSync(partial, JSON.stringify(state));
  renameSync(partial, STATE_FILE);
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
/**
 * Vite re-imports this plugin whenever a file it depends on changes, while the old instance is still shutting down.
 * The webhook port is opened once per process and kept on globalThis; each plugin instance only swaps in its handler.
 */
const shared = globalThis as typeof globalThis & { inflightHooks?: { server: Server; handler: Handler } };
function webhookListener(handler: Handler): void {
  if (!shared.inflightHooks) {
    const holder: { server: Server; handler: Handler } = { server: createServer((req, res) => holder.handler(req, res)), handler };
    holder.server.listen(WEBHOOK_PORT, "127.0.0.1");
    shared.inflightHooks = holder;
  }
  shared.inflightHooks.handler = handler;
}

const EMPTY_LOCAL: LocalData = { collectedAt: new Date(0).toISOString(), sessions: [], branchesBySession: {}, prsBySession: {}, localEvents: [], branches: {} };

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) reject(new Error("body too large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function signatureOk(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

/**
 * The live board in the dev server: GitHub webhooks and the Mac uploader push in, the board streams out.
 * GitHub data refreshes on each webhook burst (finished runs' jobs are cached, so a refresh costs a few calls);
 * local data arrives every few seconds from the uploader.
 */
export function livePlugin(): Plugin {
  const secret = process.env.INFLIGHT_WEBHOOK_SECRET;
  const cache = emptyCache();
  const saved = loadState();
  let github: GithubData | null = saved.github;
  // State saved before fetchedAt existed: its age is unknown, so it reads as behind until the first refresh lands.
  if (github) github.fetchedAt ??= new Date(0).toISOString();
  // Saved before images were read: none known until the first refresh reads the registry.
  if (github) github.registry ??= { builds: {}, live: [], readAt: new Date(0).toISOString() };
  // Finished runs' jobs never change: seed the cache from the saved state so a restart re-fetches only live runs.
  for (const r of saved.github?.runs ?? []) if (r.status === "completed" && saved.github!.jobsByRun[r.id]) cache.jobs.set(jobsKey(r), saved.github!.jobsByRun[r.id]);
  let local: LocalData = saved.local ?? EMPTY_LOCAL;
  // State saved before agent commands were reported: none known until the Mac's next upload.
  for (const b of Object.values(local.branches)) b.agentCommands ??= [];
  const estimates: EstimateLog = saved.estimates ?? emptyLog();
  const ships: ShipLog = saved.ships ?? emptyShipLog();
  let githubError: string | null = null;
  let broadcast: NodeJS.Timeout | undefined;
  let snapshot: Snapshot | null = null;
  let snapshotBody: string | null = null;
  let refreshing: Promise<void> | null = null;
  let refresh: RefreshState | null = null;
  let progressTimer: NodeJS.Timeout | undefined;
  const refreshEvent = () => `event: refresh\ndata: ${JSON.stringify(refresh)}\n\n`;
  const sendProgress = () => {
    progressTimer ??= setTimeout(() => {
      progressTimer = undefined;
      const msg = refreshEvent();
      for (const c of clients) c.write(msg);
    }, PROGRESS_EVERY_MS);
  };
  let debounce: NodeJS.Timeout | undefined;
  const clients = new Set<ServerResponse>();
  let lastSave = 0;

  const publish = () => {
    if (!github) return;
    snapshot = assemble(github, local, githubError, estimates, ships);
    // Serialized once per change, not once per request: every board that opens or reloads reads the same ~1 MB.
    snapshotBody = JSON.stringify(snapshot);
    if (Date.now() - lastSave > SAVE_EVERY_MS) {
      lastSave = Date.now();
      saveState({ github, local, estimates, ships });
    }
    broadcast ??= setTimeout(() => {
      broadcast = undefined;
      const msg = `data: ${JSON.stringify({ generatedAt: snapshot?.generatedAt })}\n\n`;
      for (const c of clients) c.write(msg);
    }, BROADCAST_EVERY_MS);
  };
  const refreshGithub = (trigger: RefreshTrigger) => {
    if (refreshing) return refreshing;
    const run: RefreshState = { trigger, startedAt: new Date().toISOString(), endedAt: null, error: null, steps: [] };
    refresh = run;
    sendProgress();
    const progress = trackProgress((steps) => {
      run.steps = steps;
      sendProgress();
    });
    const end = (error: string | null) => {
      run.endedAt = new Date().toISOString();
      run.error = error;
      sendProgress();
    };
    refreshing = collectGithub(Date.now() - WINDOW_HOURS * 3600_000, cache, progress)
      .then((g) => {
        github = g;
        githubError = null;
        end(null);
        publish();
      })
      .catch((e: unknown) => {
        console.error("[inflight] GitHub refresh failed:", e);
        githubError = e instanceof Error ? e.message : String(e);
        end(githubError);
        publish();
      })
      .finally(() => (refreshing = null));
    return refreshing;
  };

  const scheduleRefresh = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => void refreshGithub("webhook"), WEBHOOK_DEBOUNCE_MS);
  };

  /**
   * Job and run events carry the job or run itself, so they patch the board at once with no API call;
   * anything else (PRs, the queue, reviews, deploys) schedules a debounced re-read.
   */
  const applyEvent = (event: string, payload: Record<string, unknown>): boolean => {
    if (!github) return false;
    if (event === "workflow_job") {
      const job = payload.workflow_job as (GhJob & { run_id: number }) | undefined;
      const run = job && github.runs.find((r) => r.id === job.run_id);
      if (!job || !run) return false;
      const jobs = github.jobsByRun[run.id] ?? [];
      const slim: GhJob = { name: job.name, html_url: job.html_url, status: job.status, conclusion: job.conclusion, started_at: job.started_at, completed_at: job.completed_at };
      const i = jobs.findIndex((j) => j.html_url === job.html_url);
      github.jobsByRun[run.id] = i >= 0 ? jobs.with(i, slim) : [...jobs, slim];
      return true;
    }
    if (event === "workflow_run") {
      const run = payload.workflow_run as (GhRun & { path?: string }) | undefined;
      if (!run || run.path !== CI_WORKFLOW_PATH) return false;
      const i = github.runs.findIndex((r) => r.id === run.id);
      if (i < 0) return false;
      const known = github.runs[i];
      github.runs[i] = { ...known, status: run.status, conclusion: run.conclusion, updated_at: run.updated_at, run_started_at: run.run_started_at, run_attempt: run.run_attempt };
      // A re-run starts its jobs over: the ones on the board are the last attempt's, so read them again.
      return run.status !== "completed" && run.run_attempt === known.run_attempt;
    }
    return false;
  };

  const onWebhook = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    if (!secret) return json(res, 500, { error: "INFLIGHT_WEBHOOK_SECRET is not set" });
    if (!signatureOk(secret, body, req.headers["x-hub-signature-256"] as string | undefined)) return json(res, 401, { error: "bad signature" });
    const event = String(req.headers["x-github-event"] ?? "");
    const patched = applyEvent(event, JSON.parse(body.toString("utf8")) as Record<string, unknown>);
    if (patched && github) {
      github.fetchedAt = new Date().toISOString();
      publish();
    }
    else scheduleRefresh();
    return json(res, 202, { event, patched });
  };

  /** The live board's endpoints and background work, the same on the dev server and on the production preview. */
  const attach = (server: { middlewares: Connect.Server; httpServer: Server | Http2SecureServer | null }) => {
      publish();
      void refreshGithub("startup");
      webhookListener((req, res) => {
        if (req.method === "POST" && req.url?.split("?")[0] === "/api/github")
          onWebhook(req, res).catch((e: unknown) => json(res, 500, { error: String(e) }));
        else json(res, 404, { error: "not found" });
      });
      const poll = setInterval(() => void refreshGithub("poll"), GITHUB_POLL_MS);
      server.httpServer?.on("close", () => clearInterval(poll));

      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split("?")[0];
        try {
          if (url === "/snapshot.json" && req.method === "GET") {
            if (!snapshot) await refreshGithub("startup");
            if (!snapshotBody) return json(res, 503, { error: "first GitHub refresh failed; see the server log" });
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.setHeader("cache-control", "no-store");
            return res.end(snapshotBody);
          }
          if (url === "/api/refresh" && req.method === "POST") {
            await refreshGithub("button");
            return json(res, 200, { ok: true });
          }
          if (url === "/api/stream" && req.method === "GET") {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
            res.write(": connected\n\n");
            if (refresh) res.write(refreshEvent());
            clients.add(res);
            // A named event rather than a comment, so the board can tell a quiet stream from a dead one.
            const beat = setInterval(() => res.write("event: ping\ndata: {}\n\n"), HEARTBEAT_MS);
            req.on("close", () => {
              clearInterval(beat);
              clients.delete(res);
            });
            return;
          }
          if (url === "/api/local" && req.method === "POST") {
            local = JSON.parse((await readBody(req)).toString("utf8")) as LocalData;
            publish();
            // Tell the uploader which branches matter: open ones need git, all recent ones need their sessions kept.
            const open = snapshot?.prs.flatMap((p) => (p.state === "open" ? [p.branch] : [])) ?? null;
            const prBranches = snapshot?.prs.map((p) => p.branch) ?? null;
            return json(res, 200, { branches: open, prBranches });
          }
          if (url === "/api/github" && req.method === "POST") return await onWebhook(req, res);
        } catch (e) {
          return json(res, 500, { error: String(e) });
        }
        next();
      });
  };

  return { name: "inflight-live", configureServer: attach, configurePreviewServer: attach };
}
