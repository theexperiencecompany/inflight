import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DetailPanel } from "./components/DetailPanel.tsx";
import { RunSheet } from "./components/RunSheet.tsx";
import { Timeline } from "./components/Timeline.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { type AuthorFilter, VIEWER_LOGIN } from "./lib/author.ts";
import { buildRows, deploys, fitWindow, type GroupBy, groupRows, type OrderBy, summarize } from "./lib/derive.ts";
import { SnapshotContext } from "./lib/context.ts";
import { freshness, type StreamHealth } from "./lib/freshness.ts";
import { DEMO, refreshNow, useLive, useWallClock } from "./lib/live.ts";
import { timeSplit } from "./lib/time-split.ts";
import { loadViewPrefs, saveViewPrefs } from "./lib/view-prefs.ts";
import { HOUR, makeScale, MINUTE, ms } from "./lib/time.ts";
import type { RefreshState, Snapshot } from "./model.ts";

/** On load the board shows this much history, so a second display needs no scrolling. */
const MIN_PX_PER_MIN = 0.3;
const MAX_PX_PER_MIN = 24;
/** Trackpad pinch arrives as ctrl+wheel with small deltas; this turns them into a smooth scale factor. */
const PINCH_SENSITIVITY = 0.012;
/** Room kept right of the last expected time for the row's end label ("live in 17m", "lint-python needs a fix"). */
const END_LABEL_PX = 150;
/** Scrolling fires dozens of events a second; the layout is saved once it settles. */
const SAVE_VIEW_AFTER_MS = 300;
/** Demo mode always opens fitted, so screenshots come out the same. */
const SAVED_VIEW = DEMO ? null : loadViewPrefs();

const gutterWidth = () => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gutter"));
const clampZoom = (z: number) => Math.min(MAX_PX_PER_MIN, Math.max(MIN_PX_PER_MIN, z));

interface OpenRun {
  pr: number;
  spanStart: string;
}

function Board({ snap, stream, refresh, loadError, onRefresh }: { snap: Snapshot; stream: StreamHealth | null; refresh: RefreshState | null; loadError: string | null; onRefresh: () => Promise<void> }) {
  const now = ms(snap.generatedAt);
  const clock = useWallClock();
  // A demo snapshot is frozen at the moment it was made; judge its freshness by that moment, not today.
  const fresh = freshness(snap, stream, DEMO ? now : clock, loadError);
  const [pxPerMin, setPxPerMin] = useState<number | null>(SAVED_VIEW ? clampZoom(SAVED_VIEW.pxPerMin) : null);
  const [group, setGroup] = useState<GroupBy>(SAVED_VIEW?.group ?? "stage");
  const [order, setOrder] = useState<OrderBy>(SAVED_VIEW?.order ?? "merge");
  // The demo's made-up PRs belong to nobody, so "mine" would show an empty board.
  const [author, setAuthor] = useState<AuthorFilter>(SAVED_VIEW?.author ?? (DEMO ? "all" : "mine"));
  const [selected, setSelected] = useState<number | null>(null);
  const [run, setRun] = useState<OpenRun | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // A saved view reopens at the same distance before now; otherwise the first fit below places it.
  const anchor = useRef<{ t: number; offset: number } | null>(SAVED_VIEW ? { t: now - SAVED_VIEW.leftBeforeNowMs, offset: 0 } : null);

  const rows = useMemo(() => buildRows(snap, now), [snap, now]);
  // The board is one person's desk by default; everyone else's PRs are one choice away.
  const visible = useMemo(() => (author === "all" ? rows : rows.filter((r) => r.pr.author === VIEWER_LOGIN)), [rows, author]);
  const prs = useMemo(() => visible.map((r) => r.pr), [visible]);
  const split = useMemo(() => timeSplit(prs, now), [prs, now]);
  const groups = useMemo(() => groupRows(visible, now, group, order), [visible, now, group, order]);
  const summary = useMemo(() => summarize(visible), [visible]);
  const deployMarks = useMemo(() => deploys(visible), [visible]);
  const ordered = useMemo(() => groups.flatMap((g) => (g.history ? [] : g.rows)), [groups]);
  const start = Math.floor(ms(snap.windowStart) / HOUR) * HOUR;

  // First paint: fit the work in progress, from its oldest start to its last expected live time, to this display.
  const fit = useMemo(() => fitWindow(visible, now), [visible, now]);
  const nowAt = (now - fit.from) / (fit.to - fit.from);
  useLayoutEffect(() => {
    if (pxPerMin !== null || !scrollRef.current) return;
    const track = scrollRef.current.clientWidth - gutterWidth() - END_LABEL_PX;
    setPxPerMin(clampZoom(track / ((fit.to - fit.from) / MINUTE)));
    anchor.current = { t: fit.from, offset: 0 };
  }, [pxPerMin, fit]);

  // The timeline ends where the last expected live time and its label end; there is nothing to scroll to past that.
  const end = fit.to + (END_LABEL_PX / (pxPerMin ?? 1)) * MINUTE;
  const scale = useMemo(() => makeScale(start, end, pxPerMin ?? 1), [start, end, pxPerMin]);

  useLayoutEffect(() => {
    if (!anchor.current || !scrollRef.current || pxPerMin === null) return;
    scrollRef.current.scrollLeft = scale.x(anchor.current.t) - anchor.current.offset;
    anchor.current = null;
  }, [scale, pxPerMin]);

  useLayoutEffect(() => {
    if (SAVED_VIEW && scrollRef.current) scrollRef.current.scrollTop = SAVED_VIEW.scrollTop;
  }, []);

  const saveView = useEffectEvent(() => {
    const el = scrollRef.current;
    if (!el || pxPerMin === null || DEMO) return;
    const left = scale.start + (el.scrollLeft / pxPerMin) * MINUTE;
    saveViewPrefs({ pxPerMin, leftBeforeNowMs: now - left, scrollTop: el.scrollTop, group, order, author });
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(saveView, SAVE_VIEW_AFTER_MS);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      el.removeEventListener("scroll", onScroll);
    };
  }, []);
  // Grouping, ordering and the author filter change no scroll position, so they save on their own.
  useEffect(() => saveView(), [group, order, author]);

  const zoomAt = useCallback(
    (factor: number, clientX?: number) => {
      const el = scrollRef.current;
      if (!el || pxPerMin === null) return;
      const rect = el.getBoundingClientRect();
      const g = gutterWidth();
      const offset = (clientX ?? rect.left + g + (rect.width - g) / 2) - rect.left - g;
      const t = scale.start + ((el.scrollLeft + offset) / scale.pxPerMin) * MINUTE;
      anchor.current = { t, offset };
      setPxPerMin(clampZoom(pxPerMin * factor));
    },
    [pxPerMin, scale],
  );

  const onWheel = useEffectEvent((e: WheelEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    zoomAt(Math.exp(-e.deltaY * PINCH_SENSITIVITY), e.clientX);
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const listener = (e: WheelEvent) => onWheel(e);
    el.addEventListener("wheel", listener, { passive: false });
    return () => el.removeEventListener("wheel", listener);
  }, []);

  const toNow = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollLeft = scale.x(now) - (el.clientWidth - gutterWidth() - END_LABEL_PX) * nowAt;
  }, [now, scale, nowAt]);

  const jump = useCallback((pr: number | null) => {
    setSelected(pr);
    if (pr !== null) scrollRef.current?.querySelector(`[data-pr="${pr}"]`)?.scrollIntoView({ block: "nearest" });
  }, []);
  const toggle = useCallback((pr: number) => setSelected((cur) => (cur === pr ? null : pr)), []);
  const openRun = useCallback((pr: number, spanStart: string) => setRun({ pr, spanStart }), []);

  const onKey = useEffectEvent((e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !ordered.length) return;
      const i = ordered.findIndex((r) => r.pr.number === selected);
      if (e.key === "j" || e.key === "ArrowDown") jump(ordered[Math.min(ordered.length - 1, i + 1)].pr.number);
      else if (e.key === "k" || e.key === "ArrowUp") jump(ordered[Math.max(0, i - 1)].pr.number);
      else if (e.key === "Escape") {
        if (run) setRun(null);
        else jump(null);
      } else if (e.key === "n") toNow();
      else if (e.key === "=" || e.key === "+") zoomAt(1.4);
      else if (e.key === "-") zoomAt(1 / 1.4);
      else if (e.key === "g") setGroup((g) => (g === "stage" ? "conversation" : "stage"));
      else return;
      e.preventDefault();
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const selectedRow = visible.find((r) => r.pr.number === selected);
  const runPr = run ? visible.find((r) => r.pr.number === run.pr)?.pr : undefined;
  const runSpan = runPr?.spans.find((s) => s.start === run?.spanStart);
  return (
    <SnapshotContext.Provider value={snap}>
      <TopBar
        summary={summary}
        now={now}
        wall={clock}
        refresh={refresh}
        registry={snap.registry}
        split={split}
        accuracy={snap.accuracy}
        prs={prs}
        ships={snap.ships}
        fresh={fresh}
        group={group}
        order={order}
        author={author}
        onGroup={setGroup}
        onOrder={setOrder}
        onAuthor={setAuthor}
        onZoom={zoomAt}
        onNow={toNow}
        onJump={jump}
        onRefresh={onRefresh}
      />
      <Timeline
        groups={groups}
        deploys={deployMarks}
        scale={scale}
        now={now}
        selected={selected}
        showState={group !== "stage"}
        onSelect={toggle}
        onOpenRun={openRun}
        scrollRef={scrollRef}
        stale={fresh.stale}
      />
      {selectedRow && <DetailPanel row={selectedRow} snap={snap} now={now} onClose={() => jump(null)} onOpenRun={openRun} />}
      {runPr && runSpan && <RunSheet pr={runPr} span={runSpan} snap={snap} now={now} onClose={() => setRun(null)} />}
    </SnapshotContext.Provider>
  );
}

export default function App() {
  const { snap, error, stream, refresh } = useLive();
  if (error && !snap) return <div className="boot tone-danger">{error}</div>;
  if (!snap) return <div className="boot">Loading</div>;
  return <Board snap={snap} stream={stream} refresh={refresh} loadError={error} onRefresh={refreshNow} />;
}
