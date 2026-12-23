import { type ReactNode, useMemo } from "react";
import { Hint } from "./Text.tsx";
import { Tip } from "./Tips.tsx";
import { PrList } from "./TopBarStats.tsx";
import { type AuthorFilter, VIEWER_LOGIN } from "../lib/author.ts";
import { batchStats, ejections, MIN_SAMPLE, median, shipStats } from "../lib/ship-time.ts";
import { formatDuration } from "../lib/time.ts";
import type { Pr, ShipLog } from "../model.ts";

const SLOWEST_SHOWN = 5;
const TREND_BARS = 20;
const TREND_HEIGHT = 18;
const NONE = "–";

const tooFew = (n: number) => `${n === 0 ? "No" : `Only ${n}`} in the last 24 hours, too few for a median (needs ${MIN_SAMPLE}).`;

/** One bar per recent ship, oldest first. The scale stops at twice the median so one stuck PR cannot flatten the rest. */
function Trend({ values }: { values: number[] }) {
  const cap = median(values) * 2;
  return (
    <span className="tb-trend" aria-hidden>
      {values.map((v, i) => (
        // The list only ever shifts as a whole, so position is the identity.
        <span key={i} style={{ height: Math.max(2, Math.min(1, v / cap) * TREND_HEIGHT) }} />
      ))}
    </span>
  );
}

function Stat({ value, label, sub, tip, children }: { value: string; label: string; sub?: ReactNode; tip: ReactNode; children?: ReactNode }) {
  return (
    <Hint className="tb-block" content={tip}>
      {children}
      <span className="tb-n num">{value}</span>
      <span className="tb-label">{label}</span>
      {sub}
    </Hint>
  );
}

interface Props {
  prs: Pr[];
  log: ShipLog;
  author: AuthorFilter;
  now: number;
}

const whoseOf = (author: AuthorFilter) => (author === "mine" ? "your PRs" : "everyone's PRs");

/** The log outlives the board's window, so it is filtered by author rather than by the rows on screen. */
function useShipStats({ log, author, now }: Props) {
  return useMemo(() => shipStats(author === "all" ? log.prs : log.prs.filter((s) => s.author === VIEWER_LOGIN), log.from, now), [log, author, now]);
}

/** How long shipping takes, and how much of that is checking. */
export function ShipTimeStats(props: Props) {
  const { prs, author, now } = props;
  const ship = useShipStats(props);
  const batch = useMemo(() => batchStats(prs, now), [prs, now]);
  const whose = whoseOf(author);

  const took = ship.ships.map((s) => s.ms);
  const before = ship.before;
  const change = ship.medianMs !== null && before && before.medianMs !== null ? ship.medianMs - before.medianMs : null;
  const slower = change !== null && change >= 60_000;
  const faster = change !== null && change <= -60_000;
  const compare =
    before === null
      ? "not known yet: the board has not kept two full days"
      : before.medianMs === null
        ? `too few to compare: ${before.count} shipped`
        : `${formatDuration(before.medianMs)} over ${before.count} PRs`;
  const slowest = ship.ships.toSorted((a, b) => b.ms - a.ms).slice(0, SLOWEST_SHOWN);
  const longest = batch.runs.toSorted((a, b) => b.ms - a.ms).slice(0, SLOWEST_SHOWN);

  return (
    <>
      <Stat
        value={ship.medianMs === null ? NONE : formatDuration(ship.medianMs)}
        label="to ship"
        sub={(slower || faster) && <span className={`tb-sub num ${slower ? "tone-attention" : "tone-live"}`}>{`${formatDuration(Math.abs(change!))} ${slower ? "slower" : "faster"}`}</span>}
        tip={
          <Tip
            wide
            title="Time to ship, median"
            state={`${ship.ships.length} shipped`}
            lead={`From the first time a PR got the merge-queue label to its merge, for ${whose} merged in the last 24 hours. An ejection does not restart the clock. PRs merged without the label are not counted.`}
            facts={[
              ["Last 24 hours", ship.medianMs === null ? tooFew(ship.ships.length) : formatDuration(ship.medianMs)],
              ["The 24 before", compare],
            ]}
            listTitle={slowest.length ? "Slowest" : undefined}
            list={slowest.length ? [<PrList key="prs" prs={slowest.map((s) => ({ pr: s.pr, title: s.title, why: formatDuration(s.ms) }))} />] : undefined}
            hint={took.length >= MIN_SAMPLE ? `Bars: the last ${Math.min(TREND_BARS, took.length)} ships, oldest first.` : undefined}
          />
        }
      >
        {took.length >= MIN_SAMPLE && <Trend values={took.slice(-TREND_BARS)} />}
      </Stat>

      <Stat
        value={batch.medianMs === null ? NONE : formatDuration(batch.medianMs)}
        label="checks"
        tip={
          <Tip
            wide
            title="Merge batch checks, median"
            state={`${batch.runs.length} green ${batch.runs.length === 1 ? "run" : "runs"}`}
            lead={`How long the merge queue's CI run itself took, over green runs carrying ${whose} that finished in the last 24 hours. The rest of the time to ship is waiting, retries and fixes.`}
            facts={batch.medianMs === null ? [["Median", tooFew(batch.runs.length)]] : undefined}
            listTitle={longest.length ? "Slowest" : undefined}
            list={longest.map((r) => (
              <div key={r.url + r.prs[0]} className="tip-pr">
                <span className="num tip-dim">#{r.prs[0]}</span>
                <span className="truncate">{r.prs.length > 1 ? `${r.title}, and ${r.prs.length - 1} more` : r.title}</span>
                <span className="tip-dim num">{formatDuration(r.ms)}</span>
              </div>
            ))}
          />
        }
      />
    </>
  );
}

/** How often the queue says no. */
export function EjectedStat(props: Props) {
  const { prs, author, now } = props;
  const shipped = useShipStats(props).ships.length;
  const out = useMemo(() => ejections(prs, now), [prs, now]);
  return (
    <Stat
      value={String(out.length)}
      label="ejected"
      sub={<span className="tb-sub num">of {shipped} shipped</span>}
      tip={
        <Tip
          wide
          title="Thrown out of the merge queue"
          state="last 24 hours"
          lead={`${out.length} of ${whoseOf(author)} ejected at least once, beside the ${shipped} that shipped through the queue in the same time. An ejected PR may have shipped later, or not yet.`}
          listTitle={out.length ? "Most often" : undefined}
          list={out.length ? [<PrList key="prs" prs={out.map((e) => ({ pr: e.pr, title: e.title, why: e.times > 1 ? `${e.times}×, ${e.why}` : e.why }))} />] : undefined}
        />
      }
    />
  );
}
