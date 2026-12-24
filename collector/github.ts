import { execFileSync } from "node:child_process";
import { QUEUE_APP_ID, QUEUE_BOT, QUEUE_CHECK } from "./gitea-mq.ts";

const API = "https://api.github.com";
const PER_PAGE = 100;
/** The reason and the first failed job are at the top of the queue's comment. */
const QUEUE_COMMENT_CHARS = 600;

/** A GitHub call that has not answered in this long has hung; without a limit it stalls the whole refresh for minutes. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Secondary limits answer in seconds; a hostile Retry-After must not stall a refresh for minutes. */
const SECONDARY_WAIT_CAP_MS = 90_000;
/** A primary limit resets hourly. Wait out a reset this close so the refresh finishes; otherwise fail and let the poll retry. */
const PRIMARY_WAIT_CAP_MS = 60_000;

/** GitHub counts limits per token and per bucket, so every token has its own hourly budget for each kind of call. */
type Bucket = "core" | "search" | "graphql";

interface Slot {
  token: string;
  /** Epoch ms until which this token's bucket is empty. 0 means usable now. */
  coolUntil: Record<Bucket, number>;
  /** A 401 means the token is revoked: never send it again in this process. */
  revoked: boolean;
}

const emptyCooldowns = (): Record<Bucket, number> => ({ core: 0, search: 0, graphql: 0 });

/**
 * GITHUB_TOKENS is a comma- or whitespace-separated list. GITHUB_TOKEN and then the gh CLI's login keep the
 * single-token setup working unchanged.
 */
function tokenList(): string[] {
  const listed = (process.env.GITHUB_TOKENS ?? "")
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (listed.length) return [...new Set(listed)];
  const single = process.env.GITHUB_TOKEN?.trim();
  if (single) return [single];
  try {
    const gh = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
    return gh ? [gh] : [];
  } catch {
    return [];
  }
}

/** One anonymous slot (60 requests/hour) keeps a tokenless run working. */
const configured = tokenList();
const slots: Slot[] = (configured.length ? configured : [""]).map((token) => ({ token, coolUntil: emptyCooldowns(), revoked: false }));
let cursor = 0;

/** Only the tail is ever logged: enough to tell tokens apart, not enough to use one. */
const mask = (token: string) => (token ? `…${token.slice(-4)}` : "anonymous");

if (configured.length) console.log(`[inflight] GitHub: ${slots.length} token(s) in rotation (${slots.map((s) => mask(s.token)).join(", ")})`);
else console.log("[inflight] GitHub: no token, 60 requests/hour shared with this IP");

function bucketOf(path: string): Bucket {
  if (path === "graphql" || path.includes("/graphql")) return "graphql";
  if (path.includes("/search/")) return "search";
  return "core";
}

/** The next token with room in `bucket`, round-robin, or null when every live token is cooling. */
function pick(bucket: Bucket): Slot | null {
  const now = Date.now();
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[(cursor + i) % slots.length];
    if (!slot.revoked && slot.coolUntil[bucket] <= now) {
      cursor = (cursor + i + 1) % slots.length;
      return slot;
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function messageOf(body: string): string {
  try {
    return (JSON.parse(body) as { message?: string }).message ?? body;
  } catch {
    return body;
  }
}

/** What GitHub asks us to wait for a secondary limit, or 0 when the refusal is something else. */
function secondaryWait(res: Response, body: string): number {
  const retry = res.headers.get("retry-after");
  if (retry) {
    const secs = Number(retry);
    const ms = Number.isFinite(secs) ? (secs + 1) * 1000 : Date.parse(retry) - Date.now();
    if (Number.isFinite(ms)) return Math.min(Math.max(ms, 1_000), SECONDARY_WAIT_CAP_MS);
  }
  const message = body.toLowerCase();
  if (message.includes("secondary rate limit") || message.includes("abuse detection")) return 30_000;
  return 0;
}

async function send(path: string, init: { method?: string; body?: string }, slot: Slot): Promise<Response> {
  const url = path.startsWith("http") ? path : `${API}/${path}`;
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(slot.token ? { authorization: `Bearer ${slot.token}` } : {}),
    },
  });
}

/**
 * One API call, retried on another token when GitHub says this token's budget is gone.
 * `retryOn` lists statuses that mean "this token can't do this call", so another token gets a turn
 * (webhook management is admin-only, while the read tokens are not).
 * Returns the token that answered, so GraphQL can bench it for its own bucket too.
 */
async function request(
  path: string,
  init: { method?: string; body?: string } = {},
  retryOn: readonly number[] = [],
): Promise<{ res: Response; slot: Slot }> {
  const bucket = bucketOf(path);
  let serverErrors = 0;
  let last: string | null = null;
  for (let turn = 0; turn <= slots.length + 3; turn++) {
    const slot = pick(bucket);
    if (!slot) {
      const live = slots.filter((s) => !s.revoked);
      if (!live.length) throw new Error("GitHub rejected every configured token (401)");
      const until = Math.min(...live.map((s) => s.coolUntil[bucket]));
      const wait = until - Date.now();
      if (wait > 0 && wait <= PRIMARY_WAIT_CAP_MS) {
        console.warn(`[inflight] GitHub ${bucket} budget is empty; waiting ${Math.ceil(wait / 1000)}s for the reset`);
        await sleep(wait);
        continue;
      }
      throw new Error(`GitHub ${bucket} rate limit: all ${live.length} token(s) empty until ${new Date(until).toISOString()}`);
    }

    const res = await send(path, init, slot);
    if (res.ok) return { res, slot };

    const body = await res.text();
    const message = messageOf(body);
    last = `${res.status} for ${path}: ${message.slice(0, 300)}`;

    if (res.status === 401) {
      slot.revoked = true;
      console.warn(`[inflight] GitHub token ${mask(slot.token)} is no longer valid (401); dropping it`);
      continue;
    }

    // GitHub 502s a call now and then; one retry is cheaper than failing the whole refresh.
    if ((res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) && serverErrors++ < 2) {
      await sleep(500 * 2 ** serverErrors);
      continue;
    }

    if (res.status === 403 || res.status === 429) {
      const wait = secondaryWait(res, body);
      if (wait > 0) {
        console.warn(`[inflight] GitHub secondary rate limit; waiting ${Math.ceil(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      if (/rate limit/i.test(message)) {
        const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000 || Date.now() + 60_000;
        const spent = res.headers.get("x-ratelimit-resource");
        const spentBucket: Bucket = spent === "search" || spent === "graphql" ? spent : bucket;
        slot.coolUntil[spentBucket] = Math.max(slot.coolUntil[spentBucket], reset);
        console.warn(`[inflight] GitHub ${spentBucket} budget is empty on ${mask(slot.token)} until ${new Date(reset).toISOString()}; rotating`);
        continue;
      }
    }

    if (retryOn.includes(res.status)) continue;
    throw new Error(`GitHub ${res.status} for ${path}: ${message.slice(0, 300)}`);
  }
  throw new Error(`GitHub ${last ?? `no token left to try for ${path}`}`);
}

export async function getJson<T>(path: string): Promise<T> {
  return (await (await request(path)).res.json()) as T;
}

/** Every page of a list endpoint, following the Link header. */
async function allPages<T>(path: string, take: (page: unknown) => T[]): Promise<T[]> {
  const out: T[] = [];
  let next: string | null = `${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}`;
  while (next) {
    const { res } = await request(next);
    out.push(...take(await res.json()));
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
  }
  return out;
}

async function graphql<T>(query: string): Promise<T> {
  for (let turn = 0; turn <= slots.length + 1; turn++) {
    const { res, slot } = await request("graphql", { method: "POST", body: JSON.stringify({ query }) });
    const body = (await res.json()) as { data: T; errors?: Array<{ type?: string; message?: string }> };
    if (!body.errors) return body.data;
    if (body.errors.some((e) => /rate limit|RATE_LIMITED/i.test(`${e.type ?? ""} ${e.message ?? ""}`))) {
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000 || Date.now() + 60_000;
      slot.coolUntil.graphql = Math.max(slot.coolUntil.graphql, reset);
      console.warn(`[inflight] GitHub GraphQL budget is empty on ${mask(slot.token)} until ${new Date(reset).toISOString()}; rotating`);
      continue;
    }
    throw new Error(`GitHub GraphQL: ${JSON.stringify(body.errors).slice(0, 300)}`);
  }
  throw new Error("GitHub GraphQL: every token's budget is empty");
}

export async function pool<I, O>(items: I[], size: number, fn: (item: I) => Promise<O>): Promise<O[]> {
  const out: O[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

export interface GhRun {
  id: number;
  event: string;
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  run_started_at: string;
  updated_at: string;
  html_url: string;
  run_attempt: number;
}

export interface GhJob {
  name: string;
  created_at?: string;
  html_url: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export async function listCiRuns(repo: string, since: string, extra = ""): Promise<GhRun[]> {
  return allPages(`repos/${repo}/actions/workflows/ci.yml/runs?created=>=${since}${extra}`, (p) => (p as { workflow_runs: GhRun[] }).workflow_runs);
}

export async function listJobs(repo: string, runId: number): Promise<GhJob[]> {
  return allPages(`repos/${repo}/actions/runs/${runId}/jobs`, (p) => (p as { jobs: GhJob[] }).jobs);
}

export interface GqlPr {
  number: number;
  title: string;
  url: string;
  author: { login: string } | null;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  headRefName: string;
  baseRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeStateStatus: string;
  mergeCommit: { oid: string } | null;
  statusCheckRollup: { state: string } | null;
  mergeQueueEntry: { position: number; state: string; estimatedTimeToMerge: number | null } | null;
  reviewThreads: { nodes: Array<{ isResolved: boolean; isOutdated: boolean }> };
  timelineItems: {
    nodes: Array<{ __typename: string; createdAt: string; reason?: string; label?: { name: string }; actor?: { login: string } | null }>;
  };
  /** The queue fields are absent in state saved before they were read. */
  labels?: { nodes: Array<{ name: string }> };
  /** Only the merge queue's own comments, which say why it took a PR out. */
  comments?: { nodes: Array<{ createdAt: string; author: { login: string } | null; body: string }> };
  /** The merge queue's check on the head commit. */
  commits?: { nodes: Array<{ commit: { checkSuites: { nodes: Array<{ checkRuns: { nodes: Array<{ summary: string | null; status: string; conclusion: string | null }> } }> } } }> };
}

const PR_FIELDS = `
  number title url state isDraft createdAt mergedAt headRefName baseRefName
  author { login }
  additions deletions changedFiles mergeStateStatus
  mergeCommit { oid }
  statusCheckRollup { state }
  mergeQueueEntry { position state estimatedTimeToMerge }
  reviewThreads(first: 100) { nodes { isResolved isOutdated } }
  labels(first: 30) { nodes { name } }
  comments(last: 30) { nodes { createdAt author { login } body } }
  commits(last: 1) { nodes { commit { checkSuites(first: 1, filterBy: { appId: ${QUEUE_APP_ID} }) { nodes {
    checkRuns(first: 1, filterBy: { checkName: "${QUEUE_CHECK}", checkType: LATEST }) { nodes { summary status conclusion } }
  } } } } }
  timelineItems(last: 60, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, MERGED_EVENT, LABELED_EVENT, UNLABELED_EVENT]) {
    nodes {
      __typename
      ... on AddedToMergeQueueEvent { createdAt }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
      ... on MergedEvent { createdAt }
      ... on LabeledEvent { createdAt label { name } actor { login } }
      ... on UnlabeledEvent { createdAt label { name } actor { login } }
    }
  }`;

export async function fetchPrs(repo: string, numbers: number[]): Promise<GqlPr[]> {
  const [owner, name] = repo.split("/");
  const chunks: number[][] = [];
  for (let i = 0; i < numbers.length; i += 10) chunks.push(numbers.slice(i, i + 10));
  const results = await pool(chunks, 3, async (chunk) => {
    const body = chunk.map((n) => `pr${n}: pullRequest(number: ${n}) { ${PR_FIELDS} }`).join("\n");
    const query = `query { repository(owner: "${owner}", name: "${name}") { ${body} } }`;
    const res = await graphql<{ repository: Record<string, GqlPr> }>(query);
    // Other bots' comments run to many KB each and would be saved with every PR.
    return Object.values(res.repository).map((p) => ({
      ...p,
      comments: { nodes: (p.comments?.nodes ?? []).flatMap((c) => (c.author?.login === QUEUE_BOT ? [{ ...c, body: c.body.slice(0, QUEUE_COMMENT_CHARS) }] : [])) },
    }));
  });
  return results.flat();
}

export async function listPrNumbers(repo: string, sinceDate: string): Promise<number[]> {
  const [touched, open] = await Promise.all([
    allPages(`search/issues?q=${encodeURIComponent(`repo:${repo} is:pr updated:>=${sinceDate}`)}`, (p) => (p as { items: Array<{ number: number }> }).items),
    allPages(`repos/${repo}/pulls?state=open`, (p) => p as Array<{ number: number }>),
  ]);
  return [...new Set([...touched, ...open].map((x) => x.number))].sort((a, b) => b - a);
}

/** Every event the board reads: PRs and the queue, review threads, CI runs and their jobs, and deploys. */
export const WEBHOOK_EVENTS = [
  "pull_request",
  "pull_request_review",
  "pull_request_review_thread",
  "merge_group",
  "workflow_run",
  "workflow_job",
  "check_suite",
  "deployment_status",
  "push",
];
const WEBHOOK_MARKER = "/api/github";

/**
 * Create the board's webhook on the repo, or move the existing one to `url`; returns its id.
 * Managing hooks is admin-only while the read tokens are not, so a 404 from one token just means "try the next".
 */
export async function ensureWebhook(repo: string, url: string, secret: string): Promise<number> {
  const { res: list } = await request(`repos/${repo}/hooks`, {}, [403, 404]);
  const hooks = (await list.json()) as Array<{ id: number; config: { url?: string } }>;
  const existing = hooks.find((h) => h.config.url?.endsWith(WEBHOOK_MARKER) && h.config.url.includes("trycloudflare.com"));
  const body = JSON.stringify({ active: true, events: WEBHOOK_EVENTS, config: { url, content_type: "json", secret, insecure_ssl: "0" } });
  const { res } = existing
    ? await request(`repos/${repo}/hooks/${existing.id}`, { method: "PATCH", body }, [403, 404])
    : await request(`repos/${repo}/hooks`, { method: "POST", body: JSON.stringify({ name: "web", ...JSON.parse(body) }) }, [403, 404]);
  return ((await res.json()) as { id: number }).id;
}
