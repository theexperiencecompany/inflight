import { AlertCircleIcon, CheckmarkCircle02Icon } from "@theexperiencecompany/gaia-icons/solid-rounded";
import type { ReactNode } from "react";
import { type Deploy, type Forecast, runningSpan } from "../lib/derive.ts";
import type { FlowNode } from "../lib/flow.ts";
import { runProgressSections } from "./run-progress.tsx";
import { useSnapshot } from "../lib/context.ts";
import { STAGE_PHRASE } from "../lib/explain.ts";
import { paceOf } from "../lib/pace.ts";
import { MEDIAN_OF, OUTCOME_LABEL, STAGE_INK, STAGE_LABEL } from "../lib/stage.ts";
import { formatClock, formatDuration, formatEta, ms } from "../lib/time.ts";
import { TOOL_NAME } from "../lib/tools.ts";
import type { Lane, Marker, Outcome, Pr, Session, Snapshot, Span } from "../model.ts";
import type { KeyMark } from "../lib/key.ts";
import { BuiltImages } from "./ImageList.tsx";
import { KeyRow } from "./Key.tsx";
import "./Tips.css";

const MAX_LIST = 8;

/** Every tooltip has the same skeleton: a title with its state, label/value facts, one list, and what a click does. */
export function Tip({ title, state, tone, lead, facts, list, listTitle, sections, hint, mark, wide = false }: {
  mark?: KeyMark;
  title: ReactNode;
  /** One plain sentence on what this means, before any numbers. */
  lead?: ReactNode;
  state?: string;
  tone?: string;
  facts?: Array<[string, ReactNode]>;
  list?: ReactNode[];
  listTitle?: string;
  /** Further titled blocks after the list, for a tip that has more than one kind of thing to list. */
  sections?: Array<{ title: string; body: ReactNode }>;
  hint?: string;
  /** A tip that is mostly a table (images, jobs, PR lists) gets more room; prose wraps at the normal width. */
  wide?: boolean;
}) {
  return (
    <div className={`tip${wide ? " tip-wide" : ""}`}>
      {mark && <KeyRow mark={mark} />}
      <div className="tip-head">
        <span className="tip-title" style={tone ? { color: tone } : undefined}>
          {title}
        </span>
        {state && <span className="tip-state">{state}</span>}
      </div>
      {lead && <p className="tip-lead">{lead}</p>}
      {facts && facts.length > 0 && (
        <dl className="tip-facts">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className="num">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {list && list.length > 0 && (
        <div className="tip-section">
          {listTitle && <div className="tip-section-title">{listTitle}</div>}
          <div className="tip-list">{list}</div>
        </div>
      )}
      {sections?.map((s) => (
        <div key={s.title} className="tip-section">
          <div className="tip-section-title">{s.title}</div>
          {s.body}
        </div>
      ))}
      {hint && <div className="tip-hint">{hint}</div>}
    </div>
  );
}

function LaneRows({ lanes, now }: { lanes: Lane[]; now: number }): ReactNode[] {
  const ranked = [...lanes]
    .map((l) => ({ ...l, dur: (l.end ? ms(l.end) : now) - ms(l.start) }))
    .sort((a, b) => Number(b.outcome === "failure") - Number(a.outcome === "failure") || b.dur - a.dur);
  const longest = Math.max(...ranked.map((l) => l.dur), 1);
  const rows = ranked.slice(0, MAX_LIST).map((l) => (
    <div key={l.name} className="tip-lane">
      <span className={`tip-lane-name${l.outcome === "failure" ? " tone-danger" : ""}`}>{l.name}</span>
      <span className="tip-lane-track">
        <span className={`tip-lane-bar o-${l.outcome}`} style={{ width: `${Math.max(4, (l.dur / longest) * 100)}%` }} />
      </span>
      <span className="tip-lane-dur num">{formatDuration(l.dur)}</span>
    </div>
  ));
  if (ranked.length > MAX_LIST) rows.push(<div key="more" className="tip-more">{ranked.length - MAX_LIST} more jobs</div>);
  return rows;
}

export function SpanTip({ span, snap, now }: { span: Span; snap: Snapshot; now: number }) {
  const end = span.end ? ms(span.end) : now;
  const pace = paceOf(span, snap, now);
  const facts: Array<[string, ReactNode]> = [
    ["When", `${formatClock(ms(span.start))} to ${span.end ? formatClock(end) : "now"}`],
    ["Took", formatDuration(end - ms(span.start))],
  ];
  if (pace) {
    facts.push(["Usually", `${formatDuration(pace.usual)}, fastest ${formatDuration(pace.fastest)} (last ${pace.runs} runs like it)`]);
    if (pace.reasons.length) facts.push(["Why", pace.reasons.join("; ")]);
  }
  if (span.behindPr !== undefined) facts.push(["Built on", `#${span.behindPr}'s queue entry`]);
  const failed = span.outcome === "failure";
  return (
    <Tip
      mark={span.kind === "local" ? { kind: "local", failed } : { kind: "stage", stage: span.kind, outcome: span.outcome }}
      title={span.label}
      tone={failed ? "var(--danger)" : STAGE_INK[span.kind]}
      state={OUTCOME_LABEL[span.outcome as Outcome]}
      lead={span.kind === "local" ? LOCAL_MARK_LEAD[span.label.startsWith("commit") ? "commit" : "gate"] : undefined}
      facts={facts}
      // A run in progress lists done, running and next, like every other progress tooltip; a finished one, its slowest jobs.
      listTitle={!span.end ? undefined : span.lanes?.length ? (failed ? "Failed and slowest jobs" : "Slowest jobs") : undefined}
      list={!span.end ? undefined : span.lanes?.length ? LaneRows({ lanes: span.lanes, now }) : undefined}
      sections={!span.end && span.lanes?.length ? runProgressSections(span, snap, now) : undefined}
      wide={Boolean(span.lanes?.length)}
      hint={span.lanes?.length ? "Click to open the run graph" : undefined}
    />
  );
}

const PROJECTED: Record<string, string> = { checks: "Checks finish", queue: "Merges", verify: "Master build done", deploy: "Live" };

/** The dashed part: what is running, whether it is slow, what it is waiting on, and when each step should land. */
export function ForecastTip({ forecast, pr, snap, now }: { forecast: Forecast; pr: Pr; snap: Snapshot; now: number }) {
  const first = forecast.segments[0];
  const live = runningSpan(pr);
  const key = live ? MEDIAN_OF[live.kind] : undefined;
  const calibrated = first.kind === "checks" || first.kind === "queue" ? first.kind : null;
  let lead: ReactNode = live ? null : "Waiting in the merge queue: it builds once a slot frees up, then merges in queue order.";
  if (live && key) {
    const took = formatDuration(now - ms(live.start));
    const usual = formatDuration(snap.medians[key] * 1000);
    const slow = formatDuration(snap.p90[key] * 1000);
    lead = first.overdue ? (
      <span className="tone-attention">
        Running slow. {STAGE_PHRASE[live.kind]} has taken {took}; 9 in 10 finish within {slow}, and it usually takes {usual}.
      </span>
    ) : (
      `${STAGE_PHRASE[live.kind]} has taken ${took} so far; it usually takes ${usual}.`
    );
  }
  const progress = live?.lanes?.length ? runProgressSections(live, snap, now) : [];
  return (
    <Tip
      // On a running stage's own pill, the key says what that pill is; on the dashes, what the dashes are.
      mark={live && !first.overdue ? { kind: "stage", stage: live.kind, outcome: "running" } : { kind: "projection", stage: first.kind, overdue: first.overdue }}
      title={forecast.landsAt ? `Live ${formatEta(forecast.landsAt, now)}` : `Checks done ${formatEta(first.end, now)}`}
      tone={first.overdue ? "var(--attention)" : forecast.landsAt ? "var(--ship)" : undefined}
      state={first.overdue ? "slower than usual" : "estimate"}
      lead={lead}
      facts={[
        // The title already says when it is live; the steps before it are what the list adds.
        ...forecast.segments.flatMap((s): Array<[string, ReactNode]> =>
          forecast.landsAt && s.end === forecast.landsAt ? [] : [[PROJECTED[s.kind] ?? STAGE_LABEL[s.kind], formatEta(s.end, now)]],
        ),
        ...(calibrated ? ([["In replays", `9 in 10 past runs at this point landed within ${formatDuration(snap.etaBand[calibrated] * 1000)} of this kind of estimate`]] as Array<[string, ReactNode]>) : []),
      ]}
      wide
      sections={progress}
      hint="Worked out from each job's typical time in the order ci.yml runs them, after any queue entries ahead."
    />
  );
}

/** Marks an agent leaves on this Mac: what each one was, in plain words. */
const LOCAL_MARK_LEAD: Partial<Record<Marker["kind"], string>> = {
  commit: "A commit on this Mac, with the commit hooks it ran.",
  push: "Pushed from this Mac, which started CI on GitHub.",
  gate: "A local CI check run on this Mac before pushing.",
};

export function MarkerTip({ marker, pr }: { marker: Marker; pr?: Pr }) {
  const facts: Array<[string, ReactNode]> = [["At", formatClock(ms(marker.at))]];
  if (marker.durationMs !== undefined) facts.push(["Took", formatDuration(marker.durationMs)]);
  if (LOCAL_MARK_LEAD[marker.kind] && pr?.local) facts.push(["Where", pr.local.worktree.split("/").slice(-2).join("/")]);
  return (
    <Tip
      mark={{ kind: "marker", marker: marker.kind, ok: marker.ok }}
      title={marker.label}
      tone={marker.ok ? undefined : "var(--danger)"}
      state={marker.ok ? undefined : "failed"}
      lead={LOCAL_MARK_LEAD[marker.kind]}
      facts={facts}
    />
  );
}

/** Local marks that say what an agent did with the branch. */
const AGENT_MARKS = new Set<Marker["kind"]>(["commit", "push", "gate"]);
/** A message or a mark this close to a stretch of work belongs to it. */
const BURST_SLACK_MS = 60_000;
const SAID_CHARS = 160;
const SAID_SHOWN = 3;

/** One stretch of an agent's work on the branch: who, when, what it did, and what it said meanwhile. */
export function ActivityTip({ session, burst, pr }: { session: Session; burst: [string, string]; pr: Pr }) {
  const from = ms(burst[0]);
  const to = ms(burst[1]);
  const within = (at: string) => ms(at) >= from - BURST_SLACK_MS && ms(at) <= to + BURST_SLACK_MS;
  // The same check run several times in a row reads as one line with a count and its time range.
  const did = pr.markers
    .filter((m) => AGENT_MARKS.has(m.kind) && within(m.at))
    .reduce<Array<{ m: Marker; count: number; last: string; ok: boolean }>>((runs, m) => {
      const prev = runs.at(-1);
      if (prev && prev.m.label === m.label && prev.m.kind === m.kind) {
        prev.count += 1;
        prev.last = m.at;
        prev.ok &&= m.ok;
      } else runs.push({ m, count: 1, last: m.at, ok: m.ok });
      return runs;
    }, []);
  const said = session.recent.filter((m) => within(m.at)).slice(-SAID_SHOWN);
  const now = session.state === "running" && session.branch === pr.branch && burst[1] === session.end;
  const facts: Array<[string, ReactNode]> = [["Agent", `${TOOL_NAME[session.tool]} · ${session.folder}`]];
  if (session.model) facts.push(["Model", session.model]);
  if (session.costUsd !== null) facts.push(["Spent", `$${session.costUsd.toFixed(2)} in the session`]);
  if (session.contextPct !== null) facts.push(["Context", `${Math.round(session.contextPct)}% full`]);
  const sections: Array<{ title: string; body: ReactNode }> = [];
  if (did.length)
    sections.push({
      title: "What it did",
      body: did.map(({ m, count, last, ok }) => (
        <div key={m.at + m.kind} className="tip-did">
          {ok ? <CheckmarkCircle02Icon size={13} className="tone-live" /> : <AlertCircleIcon size={13} className="tone-danger" />}
          <span className="truncate">
            {m.label}
            {count > 1 && <span className="tip-dim num"> × {count}</span>}
          </span>
          <span className="num tip-dim">{count > 1 ? `${formatClock(ms(m.at))} to ${formatClock(ms(last))}` : formatClock(ms(m.at))}</span>
        </div>
      )),
    });
  if (said.length)
    sections.push({
      title: "What was said",
      body: said.map((m) => (
        <div key={m.at} className="tip-said">
          <span className="tip-dim num">
            {m.role === "user" ? "You" : "Agent"} · {formatClock(ms(m.at))}
          </span>
          <span className="tip-said-text">
            {m.text.slice(0, SAID_CHARS)}
            {m.text.length > SAID_CHARS ? "…" : ""}
          </span>
        </div>
      )),
    });
  return (
    <Tip
      mark={{ kind: "activity" }}
      title={session.title}
      state={now ? "working now" : session.state === "running" ? "on another branch now" : "idle now"}
      lead={
        now
          ? `Working on this branch now, for ${formatDuration(to - from)} so far, since ${formatClock(from)}.`
          : `Worked on this branch for ${formatDuration(to - from)}, from ${formatClock(from)} to ${formatClock(to)}.`
      }
      facts={facts}
      sections={sections}
      hint="Click the row for the whole conversation"
    />
  );
}

/** Which half of production a deploy job puts live. */
const DEPLOY_TARGET: Array<[RegExp, string]> = [
  [/^deploy-web/, "Web app on Cloudflare"],
  [/trigger-deploy/, "Backend on the Swarm host"],
];

export function DeployTip({ deploy }: { deploy: Deploy }) {
  const snap = useSnapshot();
  const builds = snap.registry.builds[deploy.sha] ?? [];
  const targets = deploy.jobs.flatMap((j): Array<[string, ReactNode]> => {
    const target = DEPLOY_TARGET.find(([re]) => re.test(j.name))?.[1];
    return target && j.end ? [[target, `${OUTCOME_LABEL[j.outcome]} in ${formatDuration(ms(j.end) - ms(j.start))}`]] : [];
  });
  return (
    <Tip
      wide
      mark={{ kind: "deploy" }}
      title="Deployed to production"
      tone="var(--ship)"
      state={formatClock(deploy.at)}
      facts={[["Deploy took", formatDuration(deploy.at - deploy.start)], ["Commit", deploy.sha.slice(0, 7)], ...targets]}
      sections={[
        {
          title: builds.length ? "Images it built" : "Images",
          body: builds.length ? (
            <BuiltImages builds={builds} registry={snap.registry} />
          ) : (
            <div className="tip-dim">No backend image was rebuilt for this commit; production kept the ones it was running.</div>
          ),
        },
      ]}
      listTitle={`${deploy.prs.length} ${deploy.prs.length === 1 ? "PR" : "PRs"} in this deploy`}
      list={deploy.prs.map((p) => (
        <div key={p.number} className="tip-pr">
          <span className="num tip-dim">#{p.number}</span>
          <span>{p.title}</span>
        </div>
      ))}
      hint="Click to open the deploy run on GitHub"
    />
  );
}

export function NodeTip({ node, upstreamFailed, now }: { node: FlowNode; upstreamFailed: string[]; now: number }) {
  const usual = node.usual !== null ? node.usual * 1000 : null;
  const facts: Array<[string, ReactNode]> = [];
  if (node.start !== null) {
    facts.push(["When", `${formatClock(node.start)} to ${node.end ? formatClock(node.end) : "now"}`]);
    facts.push(["Took", formatDuration((node.end ?? now) - node.start)]);
  }
  if (usual) facts.push(["Typically", formatDuration(usual)]);
  if (node.critical) facts.push(["Pace", "on the longest chain: this run could not finish before it"]);
  const blamed = node.status === "failure" && upstreamFailed.length > 0 && node.failed.every((j) => j.name === node.label);
  if (blamed) facts.push(["Why", `failed because ${upstreamFailed.join(", ")} failed`]);
  return (
    <Tip
      title={node.label}
      tone={node.status === "failure" ? "var(--danger)" : undefined}
      state={node.status === "pending" ? "not started" : node.status}
      facts={facts}
      listTitle={node.jobs.length > 1 ? "Jobs" : undefined}
      list={node.jobs.length > 1 ? LaneRows({ lanes: node.jobs, now }) : undefined}
      hint={node.jobs.length ? "Click to open the job log" : "Starts when the jobs before it finish"}
    />
  );
}

export function TextTip({ text }: { text: string }) {
  return <div className="tip tip-text">{text}</div>;
}
