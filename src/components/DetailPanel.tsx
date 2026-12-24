import { Button } from "@heroui/react";
import { ArrowUpRight01Icon, Cancel01Icon, Github01Icon, Layers01Icon } from "@theexperiencecompany/gaia-icons/solid-rounded";
import type { Row } from "../lib/derive.ts";
import { failedLanes } from "../lib/derive.ts";
import { type Pace, paceOf, versusUsual } from "../lib/pace.ts";
import { STAGE_INK } from "../lib/stage.ts";
import { formatClock, formatDuration, formatEta, ms } from "../lib/time.ts";
import type { Snapshot, Span } from "../model.ts";
import { PrStateIcon, StatusIcon } from "./icons.tsx";
import { AgentCard, LocalCard } from "./PanelCards.tsx";
import { Hint, PrLink, Truncate } from "./Text.tsx";
import { TextTip } from "./Tips.tsx";
import "./DetailPanel.css";

interface Props {
  row: Row;
  snap: Snapshot;
  now: number;
  onClose: () => void;
  onOpenRun: (pr: number, spanStart: string) => void;
}

function StageBar({ span, pace, now, longest }: { span: Span; pace: Pace | null; now: number; longest: number }) {
  const took = (span.end ? ms(span.end) : now) - ms(span.start);
  const color = span.outcome === "failure" ? "var(--danger)" : STAGE_INK[span.kind];
  return (
    <span className="stage-bar">
      <span className="stage-fill" style={{ width: `${Math.max(2, (took / longest) * 100)}%`, background: color }} />
      {pace && (
        <Hint
          content={<TextTip text={`The tick is the usual time: ${formatDuration(pace.usual)}, from the last ${pace.runs} runs like it`} />}
          className="stage-usual"
          style={{ left: `${Math.min(100, (pace.usual / longest) * 100)}%` }}
        />
      )}
    </span>
  );
}

export function DetailPanel({ row, snap, now, onClose, onOpenRun }: Props) {
  const { pr, sessions, status, forecast, stack } = row;
  const path = pr.spans.filter((s) => s.kind !== "local");
  const longest = Math.max(...path.map((s) => (s.end ? ms(s.end) : now) - ms(s.start)), 1);
  const local = pr.markers.filter((m) => m.kind === "commit" || m.kind === "gate");
  const commits = local.filter((m) => m.kind === "commit").length;
  const hookTime = local.filter((m) => m.kind === "commit").reduce((a, m) => a + (m.durationMs ?? 0), 0);
  return (
    <aside className="panel" aria-label={`PR ${pr.number}`}>
      {/* The header is the panel's own child, so it sticks for the whole scroll, not just while its box is in view. */}
      <header className="panel-head">
        <div className="panel-meta">
          <PrStateIcon pr={pr} />
          <PrLink n={pr.number} className="panel-number" />
          <Truncate text={pr.branch} className="panel-branch" />
          <Button size="sm" variant="ghost" isIconOnly aria-label="Close" onPress={onClose}>
            <Cancel01Icon size={16} />
          </Button>
        </div>
        <h2>{pr.title}</h2>
        <div className={`callout tone-${status.tone}`}>
          <StatusIcon kind={status.kind} />
          <span className="callout-text">
            <span className="callout-main">
              {/* "Ready · ready for 46m" says one thing twice: when the fact already starts with the state, it is the line. */}
              {status.fact?.toLowerCase().startsWith(status.text.toLowerCase()) ? (
                status.fact.charAt(0).toUpperCase() + status.fact.slice(1)
              ) : (
                <>
                  {status.text}
                  {status.fact && <span className="callout-fact"> · {status.fact}</span>}
                </>
              )}
            </span>
            {status.next && !status.fact?.includes(status.next) && <span className="callout-next">Next: {status.next}</span>}
          </span>
        </div>
        <div className="panel-links">
          <a href={pr.url} target="_blank" rel="noreferrer">
            <Github01Icon size={15} /> GitHub <ArrowUpRight01Icon size={12} />
          </a>
          <span className="diffstat num">
            <span className="tone-live">+{pr.additions}</span> <span className="tone-danger">-{pr.deletions}</span> · {pr.changedFiles} files
          </span>
        </div>
      </header>

      {(sessions.length > 0 || pr.local) && (
        <section>
          {sessions.map((s) => (
            <AgentCard key={s.id} session={s} branch={pr.branch} now={now} />
          ))}
          {pr.local && <LocalCard local={pr.local} />}
        </section>
      )}

      <section>
        <h3>Path to production</h3>
        <ol className="path">
          {[...forecast.segments].reverse().map((f) => (
            <li key={`f-${f.kind}`} className="forecast">
              <div className="path-item">
                <span className="path-dot hollow" style={{ borderColor: STAGE_INK[f.kind] }} />
                <span className="path-main">
                  <span className="path-line">
                    <span className="path-label muted">{f.kind === "verify" ? "Build" : f.kind === "deploy" ? "Live" : f.kind === "queue" ? "Merges" : "Checks finish"}</span>
                    <span className="path-time num">{formatEta(f.end, now)}</span>
                  </span>
                </span>
              </div>
            </li>
          ))}
          {[...path].reverse().map((s) => {
            const lanes = failedLanes(s);
            const openable = Boolean(s.lanes?.length);
            const pace = paceOf(s, snap, now);
            const versus = pace && versusUsual(s, pace);
            const body = (
              <>
                <span className="path-dot" style={{ background: s.outcome === "failure" ? "var(--danger)" : STAGE_INK[s.kind] }} />
                <span className="path-main">
                  <span className="path-line">
                    <span className={`path-label${s.outcome === "cancelled" ? " muted" : ""}`}>{s.label}</span>
                    <span className="path-time num">
                      {formatClock(ms(s.start))} · {formatDuration((s.end ? ms(s.end) : now) - ms(s.start))}
                    </span>
                  </span>
                  <StageBar span={s} pace={pace} now={now} longest={longest} />
                  <span className="path-sub">
                    {s.outcome === "failure" && <span className="tone-danger">failed in {lanes.slice(0, 3).join(", ") || "the run"}</span>}
                    {s.outcome === "cancelled" && <span>replaced by a newer push</span>}
                    {s.outcome === "running" && <span>{s.kind === "ready" ? "checks passed, not in the queue yet" : "running now"}</span>}
                    {s.behindPr !== undefined && (
                      <span>
                        behind <PrLink n={s.behindPr} />
                      </span>
                    )}
                    {versus && <span>{versus}</span>}
                    {pace && (
                      <span className="num">
                        usually {formatDuration(pace.usual)}, fastest {formatDuration(pace.fastest)}
                      </span>
                    )}
                    {openable && <span className="path-open">view run graph</span>}
                  </span>
                  {pace && pace.reasons.length > 0 && <span className="path-why">Why: {pace.reasons.join("; ")}</span>}
                </span>
              </>
            );
            return (
              <li key={`${s.kind}-${s.start}`}>
                {openable ? (
                  <button type="button" className="path-item" onClick={() => onOpenRun(pr.number, s.start)}>
                    {body}
                  </button>
                ) : (
                  <div className="path-item">{body}</div>
                )}
              </li>
            );
          })}
        </ol>
      </section>

      {/* Only when there is something to say: a stack, PRs that shipped with it, or local work. */}
      {(stack || (pr.shippedBy && pr.shippedBy.withPrs.length > 0) || local.length > 0) && (
        <section>
          <h3>Context</h3>
          <dl className="facts">
            {stack && (
              <div className="fact-row">
                <dt>Stack</dt>
                <dd>
                  <Layers01Icon size={14} /> {stack.depth + 1} of {stack.size}
                  {pr.stackParent !== null && (
                    <>
                      , on <PrLink n={pr.stackParent} />
                    </>
                  )}
                  {pr.stackChildren.map((c) => (
                    <span key={c}>
                      , under <PrLink n={c} />
                    </span>
                  ))}
                </dd>
              </div>
            )}
            {pr.shippedBy && pr.shippedBy.withPrs.length > 0 && (
              <div className="fact-row">
                <dt>Deployed with</dt>
                <dd>
                  {pr.shippedBy.withPrs.map((n, i) => (
                    <span key={n}>
                      {i > 0 && ", "}
                      <PrLink n={n} />
                    </span>
                  ))}
                </dd>
              </div>
            )}
            {local.length > 0 && (
              <div className="fact-row">
                <dt>Local</dt>
                <dd>
                  {commits} {commits === 1 ? "commit" : "commits"}, {formatDuration(hookTime)} in hooks
                  <ul className="local-list">
                    {local.map((m) => (
                      <li key={`${m.kind}-${m.at}`} className={m.ok ? "" : "tone-danger"}>
                        <span>{m.label}</span>
                        <span className="num">
                          {formatClock(ms(m.at))} · {formatDuration(m.durationMs ?? 0)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}
    </aside>
  );
}
