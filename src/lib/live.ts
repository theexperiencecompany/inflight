import { useSyncExternalStore } from "react";
import type { RefreshState, Snapshot } from "../model.ts";
import { LOCAL_PUSH_MS, type StreamHealth } from "./freshness.ts";
import { paced } from "./reload-pace.ts";

/**
 * `?demo`, or a build with VITE_INFLIGHT_DEMO=1 (the public demo site), shows the bundled demo snapshot with no live
 * updates.
 */
export const DEMO = import.meta.env.VITE_INFLIGHT_DEMO === "1" || new URLSearchParams(location.search).has("demo");
const SNAPSHOT_URL = DEMO ? "/demo-snapshot.json" : "/snapshot.json";
const STREAM_URL = "/api/stream";
const REFRESH_URL = "/api/refresh";

/** `stream` is null in demo mode, which has no server to hear from. */
export type LiveState = { snap: Snapshot | null; error: string | null; stream: StreamHealth | null; refresh: RefreshState | null };

/**
 * The board's one source of data: the latest snapshot, refetched whenever the server announces a new one over SSE.
 * It lives outside React so components read it with useSyncExternalStore instead of fetching in effects.
 */
let state: LiveState = { snap: null, error: null, stream: DEMO ? null : { connected: false, lastHeardAt: null }, refresh: null };
const listeners = new Set<() => void>();
let stream: EventSource | null = null;

function set(next: Partial<LiveState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

async function load(): Promise<void> {
  try {
    const r = await fetch(SNAPSHOT_URL, { cache: "no-store" });
    if (!r.ok) throw new Error(`snapshot request failed: ${r.status}`);
    set({ snap: (await r.json()) as Snapshot, error: null });
  } catch (e) {
    set({ error: String(e) });
  }
}

/** A change shows within this long; the Mac's own data is no fresher. Refresh loads at once. */
const reload = paced(load, LOCAL_PUSH_MS, () => document.hidden);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stream && DEMO && !state.snap) void load();
  if (!stream && !DEMO) {
    void load();
    document.addEventListener("visibilitychange", reload);
    stream = new EventSource(STREAM_URL);
    const heard = () => set({ stream: { connected: true, lastHeardAt: Date.now() } });
    stream.onopen = heard;
    stream.addEventListener("ping", heard);
    // The server's GitHub refresh, step by step, for the Refresh button's progress.
    stream.addEventListener("refresh", (e) => {
      heard();
      set({ refresh: JSON.parse((e as MessageEvent<string>).data) as RefreshState });
    });
    stream.onmessage = () => {
      heard();
      reload();
    };
    // EventSource reconnects by itself; until it does, the board says it is cut off.
    stream.onerror = () => set({ stream: { connected: false, lastHeardAt: state.stream?.lastHeardAt ?? null } });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stream?.close();
      stream = null;
      document.removeEventListener("visibilitychange", reload);
    }
  };
}

export const useLive = (): LiveState => useSyncExternalStore(subscribe, () => state);

/** Ask the server to re-read GitHub now; the new snapshot arrives through the stream like any other. */
export async function refreshNow(): Promise<void> {
  const r = await fetch(REFRESH_URL, { method: "POST" });
  if (!r.ok) throw new Error(`refresh failed: ${r.status}`);
  await load();
}

/** The wall clock, ticking every few seconds, for "how long ago" that must move even when no data arrives. */
const CLOCK_TICK_MS = 5_000;
let wall = Date.now();
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | undefined;
function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener);
  clockTimer ??= setInterval(() => {
    wall = Date.now();
    for (const l of clockListeners) l();
  }, CLOCK_TICK_MS);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}
export const useWallClock = (): number => useSyncExternalStore(subscribeClock, () => wall);
