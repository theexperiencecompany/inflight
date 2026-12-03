// One-shot snapshot on this machine: GitHub and local data together, written to public/snapshot.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assemble } from "./assemble.ts";
import { collectGithub, emptyCache } from "./github-state.ts";
import { collectLocal } from "./local-state.ts";
import { silentProgress } from "./refresh-progress.ts";

const HOURS = Number(process.argv[2] ?? 30);
const OUT = join(dirname(fileURLToPath(import.meta.url)), "../public/snapshot.json");

const sinceMs = Date.now() - HOURS * 3600_000;
const gh = await collectGithub(sinceMs, emptyCache(), silentProgress());
const local = await collectLocal(sinceMs, null, gh.gql.map((p) => p.headRefName));
const snapshot = assemble(gh, local, null, null);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(snapshot, null, 2));
console.log(`${snapshot.prs.length} PRs, ${snapshot.sessions.length} sessions, ${gh.runs.length} CI runs -> ${OUT}`);
