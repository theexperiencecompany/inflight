import { Hint } from "./Text.tsx";
import { Tip } from "./Tips.tsx";
import type { SummaryPr } from "../lib/derive.ts";
import type { Freshness } from "../lib/freshness.ts";
import { BUCKET_FILL, BUCKET_LABEL, BUCKET_SHORT, type TimeSplit } from "../lib/time-split.ts";
import { formatClock, formatDuration } from "../lib/time.ts";
import type { Accuracy, AccuracyScore } from "../model.ts";

const pct = (share: number) => `${Math.round(share * 100)}%`;

/** Where the last day's PR time went, as one thin bar and its biggest share. */
export function TimeSplitChip({ split }: { split: TimeSplit }) {
  const top = split.parts[0];
  if (!top) return null;
  return (
    <Hint
      className="tb-block tb-split"
      content={
        <Tip
          title="Where PR time went, last 24 hours"
          state={`${formatDuration(split.totalMs)} of PR time`}
          list={split.parts.map((p) => (
            <div key={p.bucket} className="split-row">
              <span className="split-swatch" style={{ background: BUCKET_FILL[p.bucket] }} />
              <span className="split-name">{BUCKET_LABEL[p.bucket]}</span>
              <span className="num split-val">{formatDuration(p.ms)}</span>
              <span className="num split-pct">{pct(p.share)}</span>
            </div>
          ))}
          hint="Summed over every PR, so PRs in parallel add up."
        />
      }
    >
      <span className="split-bar" aria-hidden>
        {split.parts.map((p) => (
          <span key={p.bucket} style={{ flexGrow: p.share, background: BUCKET_FILL[p.bucket] }} />
        ))}
      </span>
      <span className="tb-sub">
        <span className="num tb-strong">{pct(top.share)}</span> {BUCKET_SHORT[top.bucket]}
      </span>
    </Hint>
  );
}

const bias = (s: AccuracyScore) => {
  const b = Math.round(s.biasSec / 60);
  if (b === 0) return "on time, on balance";
  return b > 0 ? `lands ${formatDuration(s.biasSec * 1000)} later than shown, on balance` : `lands ${formatDuration(-s.biasSec * 1000)} earlier than shown, on balance`;
};

function ScoreBlock({ title, score }: { title: string; score: AccuracyScore }) {
  const facts: Array<[string, string]> = [
    ["Typical miss", formatDuration(score.medianAbsSec * 1000)],
    ["9 in 10", `within ${formatDuration(score.p90AbsSec * 1000)}`],
    ["Lean", bias(score)],
    ["Scored", `${score.estimates} estimates on ${score.prs} PR${score.prs === 1 ? "" : "s"}`],
  ];
  return (
    <div className="acc-block">
      <div className="tip-section-title">{title}</div>
      <dl className="tip-facts">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className="num">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** How far off "live in" and "done in" times have been, for the Next live tooltip. */
export function EstimateScores({ accuracy }: { accuracy: Accuracy }) {
  if (!accuracy.live && !accuracy.checks) return <div className="tip-dim">Nothing scored yet: an estimate is scored once its PR goes live or its checks pass.</div>;
  return (
    <>
      {accuracy.live && <ScoreBlock title="Live in" score={accuracy.live} />}
      {accuracy.checks && <ScoreBlock title="Checks done in" score={accuracy.checks} />}
    </>
  );
}

/** "as of 04:13" while every source is current; otherwise what is behind, in the warning colour. */
export function FreshnessStamp({ fresh, now }: { fresh: Freshness; now: number }) {
  const problem = fresh.problems[0];
  return (
    <Hint
      className={`tb-stamp num${problem ? " tb-behind" : ""}`}
      content={<Tip title={problem ? "Some data is behind" : "Everything is current"} list={fresh.problems.map((p) => <div key={p}>{p}</div>)} facts={fresh.sources} />}
    >
      {problem ?? `as of ${formatClock(now)}`}
    </Hint>
  );
}

const LIST_MAX = 10;

/** A short list of PRs for a top-bar hover: number, title, and why it is listed. */
export function PrList({ prs }: { prs: SummaryPr[] }) {
  const rows = prs.slice(0, LIST_MAX).map((p) => (
    <div key={p.pr} className="tip-pr">
      <span className="num tip-dim">#{p.pr}</span>
      <span className="truncate">{p.title}</span>
      <span className="tip-dim num">{p.why}</span>
    </div>
  ));
  return (
    <>
      {rows}
      {prs.length > LIST_MAX && <div className="tip-more">{prs.length - LIST_MAX} more</div>}
    </>
  );
}
