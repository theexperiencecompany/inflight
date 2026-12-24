import {
  AlertCircleIcon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Loading03Icon,
  MinusSignCircleIcon,
} from "@theexperiencecompany/gaia-icons/solid-rounded";
import { Button } from "@heroui/react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { buildFlow, type FlowNode, type NodeStatus } from "../lib/flow.ts";
import { paceOf, versusUsual } from "../lib/pace.ts";
import { formatClock, formatDuration, ms } from "../lib/time.ts";
import type { Pr, Snapshot, Span } from "../model.ts";
import { Hint, PrLink, Truncate } from "./Text.tsx";
import { RunTimes } from "./RunTimes.tsx";
import { NodeTip } from "./Tips.tsx";
import "./RunSheet.css";

const NODE_W = 228;
const NODE_H = 64;
const GAP_X = 64;
const GAP_Y = 14;
const PAD = 24;

interface Props {
  pr: Pr;
  span: Span;
  snap: Snapshot;
  now: number;
  onClose: () => void;
}

function NodeIcon({ status }: { status: NodeStatus }) {
  if (status === "success") return <CheckmarkCircle02Icon size={15} className="tone-live" />;
  if (status === "failure") return <AlertCircleIcon size={15} className="tone-danger" />;
  if (status === "running") return <Loading03Icon size={15} className="spin tone-queue" />;
  if (status === "queued") return <Clock01Icon size={15} className="tone-muted" />;
  return <MinusSignCircleIcon size={15} className="tone-muted" />;
}

function nodeDuration(n: FlowNode, now: number): number | null {
  if (n.start === null) return null;
  return (n.end ?? now) - n.start;
}

interface NodeProps {
  n: FlowNode;
  now: number;
  x: number;
  y: number;
  upstreamFailed: string[];
  dim: boolean;
  onFocus: (id: string | null) => void;
}

const Node = memo(function Node({ n, now, x, y, upstreamFailed, dim, onFocus }: NodeProps) {
  const took = nodeDuration(n, now);
  const usual = n.usual !== null ? n.usual * 1000 : null;
  const scaleMax = Math.max(took ?? 0, usual ?? 0, 1);
  const slow = took !== null && usual !== null && took > usual * 1.25 && usual > 30_000;
  // A job that failed only because a job it waits on failed says so, instead of naming itself.
  const ownFailures = n.failed.flatMap((j) => {
    const name = j.name.replace(`${n.label} / `, "").replace(`${n.label} `, "");
    return name !== n.label ? [name] : [];
  });
  const failedNames = ownFailures.length ? ownFailures : upstreamFailed;
  const sub =
    n.status === "pending"
      ? "not started"
      : n.failed.length
        ? ownFailures.length || !upstreamFailed.length
          ? failedNames.length
            ? `failed: ${failedNames.join(", ")}`
            : "failed here"
          : `failed because ${upstreamFailed.join(", ")} failed`
        : n.jobs.length > 1
          ? `${n.jobs.length} jobs`
          : usual
            ? `usually ${formatDuration(usual)}`
            : "";
  return (
    <Hint
      content={<NodeTip node={n} upstreamFailed={upstreamFailed} now={now} />}
      className={`node s-${n.status}${n.critical ? " critical" : ""}${dim ? " dim" : ""}${n.jobs.length ? "" : " inert"}`}
      style={{ left: x, top: y, width: NODE_W, height: NODE_H }}
      aria-label={n.label}
      onPointerEnter={() => onFocus(n.id)}
      onPointerLeave={() => onFocus(null)}
      onClick={() => {
        const job = n.failed[0] ?? n.jobs[0];
        if (job?.url) window.open(job.url, "_blank", "noreferrer");
      }}
    >
      <div className="node-top">
        <NodeIcon status={n.status} />
        <Truncate text={n.label} className="node-name" />
        {took !== null && <span className={`node-time num${slow ? " tone-attention" : ""}`}>{formatDuration(took)}</span>}
      </div>
      <div className="node-sub">
        <Truncate text={sub} className={n.failed.length ? "tone-danger" : ""} />
        {slow && usual && <span className="num tone-attention">{(took! / usual).toFixed(1)}×</span>}
      </div>
      {took !== null && (
        <span className="node-bar">
          <span className="node-fill" style={{ width: `${(took / scaleMax) * 100}%` }} />
          {usual && <span className="node-usual" style={{ left: `${(usual / scaleMax) * 100}%` }} />}
        </span>
      )}
    </Hint>
  );
});

/** Lineage highlighting waits for the pointer to settle, so scrolling past nodes never repaints the whole graph. */
const FOCUS_SETTLE_MS = 120;

export function RunSheet({ pr, span, snap, now, onClose }: Props) {
  const flow = useMemo(() => buildFlow(span, snap.workflow, snap.jobDurations, now), [span, snap, now]);
  const [focus, setFocus] = useState<string | null>(null);
  const [view, setView] = useState<"graph" | "time">("graph");
  const settle = useRef<number | undefined>(undefined);
  const onFocus = useMemo(
    () => (id: string | null) => {
      window.clearTimeout(settle.current);
      settle.current = window.setTimeout(() => setFocus(id), id ? FOCUS_SETTLE_MS : 0);
    },
    [],
  );
  useEffect(() => () => window.clearTimeout(settle.current), []);
  // Hovering a job lights its whole lineage: everything it waited on and everything waiting on it.
  const lineage = useMemo(() => {
    if (!focus) return null;
    const keep = new Set([focus]);
    const walk = (id: string, dir: "up" | "down") => {
      for (const e of flow.edges) {
        const next = dir === "up" ? (e.to === id ? e.from : null) : e.from === id ? e.to : null;
        if (next && !keep.has(next)) {
          keep.add(next);
          walk(next, dir);
        }
      }
    };
    walk(focus, "up");
    walk(focus, "down");
    return keep;
  }, [focus, flow]);
  const pos = new Map(flow.nodes.map((n) => [n.id, { x: PAD + n.layer * (NODE_W + GAP_X), y: PAD + n.order * (NODE_H + GAP_Y) }]));
  const width = PAD * 2 + flow.layers * NODE_W + (flow.layers - 1) * GAP_X;
  const height = PAD * 2 + Math.max(...flow.nodes.map((n) => n.order + 1)) * (NODE_H + GAP_Y);
  const failedAncestors = (id: string): string[] => {
    const seen = new Set<string>();
    const stack = flow.edges.flatMap((e) => (e.to === id ? [e.from] : []));
    while (stack.length) {
      const p = stack.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      stack.push(...flow.edges.flatMap((e) => (e.to === p ? [e.from] : [])));
    }
    return flow.nodes.flatMap((x) => (seen.has(x.id) && x.status === "failure" ? [x.label] : []));
  };
  const wall = (span.end ? ms(span.end) : now) - ms(span.start);
  const hold = flow.holdingUp;
  const pace = useMemo(() => paceOf(span, snap, now), [span, snap, now]);
  const versus = pace && versusUsual(span, pace);
  return (
    <section className="sheet" aria-label="Run graph">
      <header className="sheet-head">
        <div className="sheet-title">
          <PrLink n={pr.number} className="sheet-pr" />
          <span className="sheet-name">{span.label}</span>
          <span className={`sheet-outcome o-${span.end ? span.outcome : "running"}`}>{span.end ? span.outcome : "running"}</span>
        </div>
        <div className="sheet-facts num">
          <span>
            {formatClock(ms(span.start))}, {formatDuration(wall)} {span.end ? "wall clock" : "so far"}
          </span>
          <span>
            {flow.ran === flow.total ? `${flow.ran} jobs` : `${flow.ran} of ${flow.total} jobs so far`}
          </span>
          {hold && (
            <span>
              {span.end ? "slowest" : "waiting on"} <b>{hold.label}</b>
              {nodeDuration(hold, now) !== null && ` at ${formatDuration(nodeDuration(hold, now)!)}`}
            </span>
          )}
          {view === "graph" && (
            <span className="sheet-key">
              <i className="key-critical" /> Longest chain: each job waited on the one before, so together they set how long the run took
            </span>
          )}
        </div>
        <div className="sheet-actions">
          <div className="sheet-view" role="group" aria-label="View">
            <button type="button" aria-pressed={view === "graph"} onClick={() => setView("graph")}>
              Graph
            </button>
            <button type="button" aria-pressed={view === "time"} onClick={() => setView("time")}>
              Time
            </button>
          </div>
          {span.url && (
            <Button size="sm" variant="tertiary" onPress={() => window.open(span.url, "_blank", "noreferrer")}>
              Open on GitHub <ArrowUpRight01Icon size={12} />
            </Button>
          )}
          <Button size="sm" variant="ghost" isIconOnly aria-label="Close run graph" onPress={onClose}>
            <Cancel01Icon size={16} />
          </Button>
        </div>
      </header>
      {pace && (
        <p className="sheet-pace num">
          {versus && <b>{versus.charAt(0).toUpperCase() + versus.slice(1)}</b>}
          <span>
            Usually {formatDuration(pace.usual)}, fastest {formatDuration(pace.fastest)} in the last {pace.runs} runs like it
          </span>
          {pace.reasons.length > 0 && <span className="sheet-why">Why: {pace.reasons.join("; ")}</span>}
        </p>
      )}
      <div className="sheet-body">
        {view === "time" ? (
          <RunTimes span={span} now={now} />
        ) : (
        <div className="graph" style={{ width, height }}>
          <svg className="edges" width={width} height={height} aria-hidden="true">
            {flow.edges.map((e) => {
              const a = pos.get(e.from)!;
              const b = pos.get(e.to)!;
              const x1 = a.x + NODE_W;
              const y1 = a.y + NODE_H / 2;
              const x2 = b.x;
              const y2 = b.y + NODE_H / 2;
              const mid = (x1 + x2) / 2;
              return (
                <path
                  key={`${e.from}-${e.to}`}
                  className={`${e.critical ? "critical" : ""}${lineage && !(lineage.has(e.from) && lineage.has(e.to)) ? " dim" : ""}${lineage && lineage.has(e.from) && lineage.has(e.to) ? " lit" : ""}`}
                  d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
                />
              );
            })}
          </svg>
          {flow.nodes.map((n) => (
            <Node
              key={n.id}
              n={n}
              now={now}
              x={pos.get(n.id)!.x}
              y={pos.get(n.id)!.y}
              upstreamFailed={failedAncestors(n.id)}
              dim={Boolean(lineage && !lineage.has(n.id))}
              onFocus={onFocus}
            />
          ))}
        </div>
        )}
      </div>
    </section>
  );
}
