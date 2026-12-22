import type { StageMedians } from "../src/model.ts";
import { type GithubData, quantile, REPO } from "./assemble.ts";
import { isBatchRun } from "./gitea-mq.ts";
import { fetchPrs, type GhJob, type GhRun, listCiRuns, listJobs, listPrNumbers, pool } from "./github.ts";
import { deployWindow } from "./master.ts";
import type { Progress } from "./refresh-progress.ts";
import { collectRegistry, emptyRegistryCache, type RegistryCache } from "./registry.ts";
import { fetchWorkflow } from "./workflow.ts";

const MEDIAN_DAYS = 7;
const WORKFLOW_PATH = ".github/workflows/ci.yml";
/** Stage medians and ci.yml change slowly; re-reading them once an hour keeps a webhook-driven refresh cheap. */
const SLOW_DATA_TTL_MS = 60 * 60_000;

/** What the server keeps between refreshes so each one only asks GitHub for what can have changed. */
export interface GithubCache {
  /** A finished attempt's jobs never change, so they are fetched once; a re-run is a new attempt under the same run id. */
  jobs: Map<string, GhJob[]>;
  stats: { at: number; value: { medians: StageMedians; p90: StageMedians } } | null;
  workflow: { at: number; value: GithubData["workflow"] } | null;
  registry: RegistryCache;
}

export const jobsKey = (r: GhRun): string => `${r.id}:${r.run_attempt}`;

export const emptyCache = (): GithubCache => ({ jobs: new Map(), stats: null, workflow: null, registry: emptyRegistryCache() });

async function stageStats(jobsOf: (r: GhRun) => Promise<GhJob[]>): Promise<{ medians: StageMedians; p90: StageMedians }> {
  const since = new Date(Date.now() - MEDIAN_DAYS * 86400_000).toISOString().slice(0, 10);
  const runs = (await listCiRuns(REPO, since, "&status=success")).filter((r) => r.run_attempt === 1);
  const secs = (r: GhRun) => (Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 1000;
  const checks = runs.flatMap((r) => (r.event === "pull_request" ? [secs(r)] : []));
  const queue = runs.flatMap((r) => (r.event === "merge_group" || isBatchRun(r) ? [secs(r)] : []));
  const master = runs.filter((r) => r.event === "push" && r.head_branch === "master").slice(0, 25);
  const split = await pool(master, 6, async (r) => {
    const jobs = await jobsOf(r);
    // Timed the same way the board draws a deploy; a skipped job's one-second stamps once made "usually 0s".
    const deploy = deployWindow(jobs);
    if (!deploy?.end || deploy.outcome !== "success") return null;
    return {
      verify: (Date.parse(deploy.start) - Date.parse(r.run_started_at)) / 1000,
      deploy: (Date.parse(deploy.end) - Date.parse(deploy.start)) / 1000,
    };
  });
  const s = split.filter((x): x is { verify: number; deploy: number } => x !== null);
  const at = (q: number): StageMedians => ({
    checks: quantile(checks, q),
    queue: quantile(queue, q),
    verify: quantile(s.map((x) => x.verify), q),
    deploy: quantile(s.map((x) => x.deploy), q),
  });
  return { medians: at(0.5), p90: at(0.9) };
}


export async function collectGithub(sinceMs: number, cache: GithubCache, progress: Progress): Promise<GithubData> {
  const since = new Date(sinceMs).toISOString();
  const jobsOf = async (r: GhRun): Promise<GhJob[]> => {
    const hit = cache.jobs.get(jobsKey(r));
    if (hit) return hit;
    const jobs = await listJobs(REPO, r.id);
    if (r.status === "completed") cache.jobs.set(jobsKey(r), jobs);
    return jobs;
  };
  const fresh = <T,>(entry: { at: number; value: T } | null) => (entry && Date.now() - entry.at < SLOW_DATA_TTL_MS ? entry.value : null);
  const slow = <T,>(name: string, entry: { at: number; value: T } | null, read: () => Promise<T>, store: (value: T) => void): Promise<T> => {
    const hit = fresh(entry);
    if (hit) {
      progress.cached(name, `read ${Math.round((Date.now() - entry!.at) / 60_000)}m ago, kept for an hour`);
      return Promise.resolve(hit);
    }
    return progress.step(name, async () => {
      const value = await read();
      store(value);
      return value;
    });
  };
  const [numbers, runs, stats, workflow] = await Promise.all([
    progress.step("PRs touched in the window", async (note) => {
      const n = await listPrNumbers(REPO, since.slice(0, 10));
      note(`${n.length} PRs`);
      return n;
    }),
    progress.step("CI runs", async (note) => {
      const r = await listCiRuns(REPO, since.slice(0, 19));
      note(`${r.length} runs`);
      return r;
    }),
    slow("Usual stage times (last 7 days)", cache.stats, () => stageStats(jobsOf), (value) => (cache.stats = { at: Date.now(), value })),
    slow("ci.yml job graph", cache.workflow, () => fetchWorkflow(REPO, WORKFLOW_PATH), (value) => (cache.workflow = { at: Date.now(), value })),
  ]);
  const masterShas = [...new Set(runs.flatMap((r) => (r.event === "push" && r.head_branch === "master" ? [r.head_sha] : [])))];
  const [gql, jobsList, registry] = await Promise.all([
    progress.step("PR details, queue and reviews", async (note) => {
      note(`${numbers.length} PRs`);
      return fetchPrs(REPO, numbers);
    }),
    progress.step("Jobs of each run", async (note) => {
      const known = runs.filter((r) => cache.jobs.has(jobsKey(r))).length;
      let done = 0;
      const tell = () => note(`${done} of ${runs.length} runs, ${known} from cache`);
      tell();
      return pool(runs, 8, async (r) => {
        const jobs = await jobsOf(r);
        done += 1;
        tell();
        return jobs;
      });
    }),
    progress.step("Production images (GHCR)", async (note) => {
      const read = await collectRegistry(masterShas, cache.registry);
      note(`${Object.values(read.builds).flat().length} builds of ${read.live.length} images`);
      return read;
    }),
  ]);
  return {
    sinceMs,
    gql,
    runs,
    jobsByRun: Object.fromEntries(runs.map((r, i) => [r.id, jobsList[i]])),
    stats,
    workflow,
    registry,
    fetchedAt: new Date().toISOString(),
  };
}
