// Every PR that shipped through the queue, kept for two days: the refresh reads 30 hours, and comparing a day with the
// one before needs twice that. Built from the PRs already read, so it asks GitHub for nothing.
import type { Ship, ShipLog } from "../src/model.ts";
import { queueEvents } from "./gitea-mq.ts";
import type { GqlPr } from "./github.ts";

const KEEP_MS = 48 * 60 * 60_000;
/** Release PRs are not on the board, so they are not in its numbers either. */
const RELEASE_BRANCH_PREFIX = "release-please--";

export const emptyShipLog = (): ShipLog => ({ from: null, to: null, prs: [] });

/** A merged PR that was queued, timed from the first time it got the label: an ejection does not restart the clock. */
export function shipOf(g: GqlPr): Ship | null {
  if (g.state !== "MERGED" || !g.mergedAt || g.headRefName.startsWith(RELEASE_BRANCH_PREFIX)) return null;
  const queuedAt = queueEvents(g)
    .flatMap((e) => (e.kind === "enqueued" ? [e.at] : []))
    .sort()[0];
  if (!queuedAt || queuedAt > g.mergedAt) return null;
  return { pr: g.number, title: g.title, author: g.author?.login ?? "", queuedAt, mergedAt: g.mergedAt };
}

/** Folds one GitHub read into the log. `from` is how far back the log is complete, which a gap between reads resets. */
export function recordShips(log: ShipLog, gql: GqlPr[], sinceMs: number, fetchedAt: string, now: number): void {
  // PRs are searched by date, so a read holds every one updated since that day began.
  const readFrom = new Date(sinceMs).toISOString().slice(0, 10) + "T00:00:00.000Z";
  log.from = log.from && log.to && log.to >= readFrom && log.from < readFrom ? log.from : readFrom;
  log.to = fetchedAt;
  const byPr = new Map(log.prs.map((s) => [s.pr, s]));
  for (const g of gql) {
    const ship = shipOf(g);
    if (ship) byPr.set(ship.pr, ship);
  }
  const oldest = new Date(now - KEEP_MS).toISOString();
  log.prs = [...byPr.values()].filter((s) => Date.parse(s.mergedAt) >= Date.parse(oldest)).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
}
