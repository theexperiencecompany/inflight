import { useMemo } from "react";
import { formatDuration } from "../lib/time.ts";
import { runTimeline, WAIT_SHOWN_MS, type JobTime } from "../lib/run-times.ts";
import type { Span } from "../model.ts";
import { Hint, Truncate } from "./Text.tsx";
import "./RunTimes.css";

/** Where a run's minutes went: each job's wait for a machine, then its own time, on one clock. */
export function RunTimes({ span, now }: { span: Span; now: number }) {
  const run = useMemo(() => (span.lanes?.length ? runTimeline(span.lanes, now) : null), [span.lanes, now]);
  if (!run) return <p className="times-empty">No job of this run has started yet.</p>;
  const at = (t: number) => `${(t / run.total) * 100}%`;
  return (
    <div className="times">
      <div className="times-key">
        <span>
          <i className="t-wait" /> Waiting for a machine
        </span>
        <span>
          <i className="t-run" /> Running
        </span>
        {run.typicalWait !== null && (
          <span>
            A typical job waited <b className="num">{formatDuration(run.typicalWait)}</b> for a machine
          </span>
        )}
        <span>Last to finish on top</span>
      </div>
      <div className="times-row times-head num" aria-hidden="true">
        <span />
        <span className="times-track">
          {run.ticks.map((t) => (
            <span key={t} className="times-tick" style={{ left: at(t) }}>
              {t ? formatDuration(t) : "0m"}
            </span>
          ))}
        </span>
        <span>waited</span>
        <span>ran</span>
      </div>
      {run.jobs.map((j) => (
        <Hint
          key={`${j.lane.name}-${j.lane.start}`}
          content={<JobTip job={j} />}
          className={`times-row o-${j.lane.outcome}`}
          aria-label={j.lane.name}
          onClick={() => window.open(j.lane.url, "_blank", "noreferrer")}
        >
          <Truncate text={j.lane.name} className="times-name" />
          <span className="times-track">
            {run.ticks.map((t) => (
              <i key={t} className="times-grid" style={{ left: at(t) }} />
            ))}
            {j.waited > 0 && <i className="times-bar t-wait" style={{ left: at(j.queued), width: at(j.waited) }} />}
            <i className="times-bar t-run" style={{ left: at(j.start), width: at(j.end - j.start) }} />
          </span>
          <span className="num">{j.waited >= WAIT_SHOWN_MS ? formatDuration(j.waited) : ""}</span>
          <span className="num">{formatDuration(j.end - j.start)}</span>
        </Hint>
      ))}
    </div>
  );
}

function JobTip({ job }: { job: JobTime }) {
  return (
    <div className="times-tip">
      <b>{job.lane.name}</b>
      <span>
        Waited {formatDuration(job.waited)}, ran {formatDuration(job.end - job.start)}
        {job.lane.end ? `, ended ${formatDuration(job.end)} into the run` : ", still running"}
      </span>
      {job.lane.outcome === "failure" && <span className="tone-danger">Failed</span>}
    </div>
  );
}
