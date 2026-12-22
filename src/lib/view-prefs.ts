import type { AuthorFilter } from "./author.ts";
import type { GroupBy, OrderBy } from "./derive.ts";

/** How the board was last laid out in this browser, so a reload opens where it was left. */
export interface ViewPrefs {
  pxPerMin: number;
  /** The left edge of the timeline as a distance before now, so the view moves with the clock instead of freezing at a time. */
  leftBeforeNowMs: number;
  scrollTop: number;
  group: GroupBy;
  order: OrderBy;
  /** Saved by newer builds; an older view without it opens on "mine". */
  author?: AuthorFilter;
}

const KEY = "inflight:view:v1";
const GROUPS: GroupBy[] = ["stage", "conversation", "none"];
const ORDERS: OrderBy[] = ["merge", "activity", "created", "number"];

const isPrefs = (v: unknown): v is ViewPrefs => {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.pxPerMin === "number" &&
    typeof p.leftBeforeNowMs === "number" &&
    typeof p.scrollTop === "number" &&
    GROUPS.includes(p.group as GroupBy) &&
    ORDERS.includes(p.order as OrderBy)
  );
};

/** The saved layout, or null when there is none or it is from an older shape of the board. */
export function loadViewPrefs(): ViewPrefs | null {
  const raw = localStorage.getItem(KEY);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Written by something else or cut off: forget it rather than fail the board.
    localStorage.removeItem(KEY);
    return null;
  }
  return isPrefs(parsed) ? parsed : null;
}

export function saveViewPrefs(prefs: ViewPrefs): void {
  localStorage.setItem(KEY, JSON.stringify(prefs));
}
