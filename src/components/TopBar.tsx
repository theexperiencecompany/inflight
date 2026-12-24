import { Button, Dropdown, Label, Popover, Tooltip } from "@heroui/react";
import { AlertCircleIcon, MinusSignIcon, PlusSignIcon, Globe02Icon, SlidersHorizontalIcon, UserAccountIcon } from "@theexperiencecompany/gaia-icons/solid-rounded";
import type { Key } from "react";
import { AUTHOR_LABEL, type AuthorFilter, VIEWER_LOGIN } from "../lib/author.ts";
import { GROUP_LABEL, type GroupBy, ORDER_LABEL, type OrderBy, type Summary } from "../lib/derive.ts";
import type { Freshness } from "../lib/freshness.ts";
import type { TimeSplit } from "../lib/time-split.ts";
import { formatClock, formatEta, formatIn } from "../lib/time.ts";
import type { Accuracy, Pr, RefreshState, Registry, ShipLog } from "../model.ts";
import { LiveImages } from "./ImageList.tsx";
import { RefreshButton } from "./RefreshButton.tsx";
import { ScrollRow } from "./ScrollRow.tsx";
import { EjectedStat, ShipTimeStats } from "./ShipStats.tsx";
import { Hint } from "./Text.tsx";
import { Tip } from "./Tips.tsx";
import { EstimateScores, FreshnessStamp, PrList, TimeSplitChip } from "./TopBarStats.tsx";
import "./TopBar.css";

/** PRs after the next one, listed in its tooltip. */
const LATER_SHOWN = 6;

interface Props {
  summary: Summary;
  now: number;
  /** This browser's clock, for timing a refresh that is still running. */
  wall: number;
  refresh: RefreshState | null;
  registry: Registry;
  split: TimeSplit;
  accuracy: Accuracy;
  /** The PRs on the board, after the author filter. */
  prs: Pr[];
  ships: ShipLog;
  fresh: Freshness;
  group: GroupBy;
  order: OrderBy;
  author: AuthorFilter;
  onGroup: (g: GroupBy) => void;
  onOrder: (o: OrderBy) => void;
  onAuthor: (a: AuthorFilter) => void;
  onZoom: (factor: number) => void;
  onNow: () => void;
  onJump: (pr: number) => void;
  onRefresh: () => Promise<void>;
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Record<T, string>; onChange: (v: T) => void }) {
  return (
    <div className="display-row">
      <Label>{label}</Label>
      <Dropdown>
        <Button size="sm" variant="tertiary">
          {options[value]}
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={label}
            selectionMode="single"
            selectedKeys={new Set([value])}
            onAction={(key: Key) => onChange(String(key) as T)}
          >
            {(Object.keys(options) as T[]).map((k) => (
              <Dropdown.Item key={k} id={k} textValue={options[k]}>
                {options[k]}
                <Dropdown.ItemIndicator />
              </Dropdown.Item>
            ))}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </div>
  );
}

export function TopBar({ summary, now, wall, refresh, registry, split, accuracy, prs, ships, fresh, group, order, author, onGroup, onOrder, onAuthor, onZoom, onNow, onJump, onRefresh }: Props) {
  const { ready, failing, review } = summary.needYou;
  const needs = ready + failing + review;
  const parts = [ready && `${ready} to queue`, failing && `${failing} failing, nobody fixing`, review && `${review} in review`].filter(Boolean);
  const [next, ...rest] = summary.next;
  const later = rest.slice(0, LATER_SHOWN);
  return (
    <header className="topbar">
      <ScrollRow label="Board numbers">
        <Hint
          className={`tb-block tb-needs${needs ? "" : " calm"}`}
          content={
            <Tip
              wide
              title={needs ? `${needs} ${needs === 1 ? "PR needs" : "PRs need"} you` : "Nothing needs you"}
              lead="PRs only a person can move: green but not in the merge queue, failing with no agent on them, or holding unresolved review threads."
              list={summary.needYou.prs.length ? [<PrList key="prs" prs={summary.needYou.prs} />] : undefined}
            />
          }
        >
          <AlertCircleIcon size={16} />
          <span className="tb-n num">{needs}</span>
          <span className="tb-label">{needs === 1 ? "needs you" : "need you"}</span>
          {parts.length > 0 && <span className="tb-sub">{parts.join(" · ")}</span>}
        </Hint>

        <ShipTimeStats prs={prs} log={ships} author={author} now={now} />

        <EjectedStat prs={prs} log={ships} author={author} now={now} />

        <Hint
          className="tb-block tb-landed"
          content={
            <Tip
              wide
              title={`${summary.landed} landed`}
              lead="PRs merged in the window, newest first: live in production, or merged with nothing to deploy where it says so."
              list={[<PrList key="prs" prs={summary.landedPrs} />]}
              sections={registry.live.length ? [{ title: "Production runs now", body: <LiveImages live={registry.live} /> }] : undefined}
            />
          }
        >
          <span className="tb-n num">{summary.landed}</span>
          <span className="tb-label">landed</span>
          {summary.lastDeploy && <span className="tb-sub num">last deploy {formatClock(summary.lastDeploy)}</span>}
        </Hint>

        <TimeSplitChip split={split} />
      </ScrollRow>

      <div className="tb-block tb-next">
        <Globe02Icon size={16} />
        <span className="tb-label">Next live</span>
        {!next && <span className="tb-sub">nothing on its way</span>}
        {next && (
          <Tooltip delay={200} closeDelay={0}>
            <Button size="sm" variant="ghost" className="tb-next-item" onPress={() => onJump(next.pr)}>
              <span className="num tb-n">{formatIn(next.at, now)}</span>
              <span className="num tb-at">
                #{next.pr}
                {summary.next.length > 1 && ` +${summary.next.length - 1}`}
              </span>
            </Button>
            <Tooltip.Content placement="bottom end" className="max-w-xl break-normal text-sm">
              <Tip
                wide
                title={next.title}
                state={next.stage}
                facts={[["Live", formatEta(next.at, now)]]}
                listTitle={later.length ? "Then" : undefined}
                list={later.length ? [<PrList key="prs" prs={later.map((n) => ({ pr: n.pr, title: n.title, why: formatIn(n.at, now) }))} />] : undefined}
                sections={[{ title: "How good the estimates were, last 24 hours", body: <EstimateScores accuracy={accuracy} /> }]}
                hint="Click to jump to the row"
              />
            </Tooltip.Content>
          </Tooltip>
        )}
      </div>

      <div className="tb-controls">
        <Dropdown>
          <Button size="sm" variant="tertiary" aria-label="Author filter">
            <UserAccountIcon size={15} />
            {author === "mine" ? "Mine" : "Everyone"}
          </Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu
              aria-label="Author filter"
              selectionMode="single"
              selectedKeys={new Set([author])}
              onAction={(key: Key) => onAuthor(String(key) as AuthorFilter)}
            >
              <Dropdown.Item key="mine" id="mine" textValue={AUTHOR_LABEL.mine}>
                Only mine ({VIEWER_LOGIN})
                <Dropdown.ItemIndicator />
              </Dropdown.Item>
              <Dropdown.Item key="all" id="all" textValue={AUTHOR_LABEL.all}>
                Everyone
                <Dropdown.ItemIndicator />
              </Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
        <Popover>
          <Button size="sm" variant="tertiary">
            <SlidersHorizontalIcon size={15} />
            Display
          </Button>
          <Popover.Content placement="bottom end" className="display-pop">
            <Popover.Dialog>
              <Choice label="Grouping" value={group} options={GROUP_LABEL} onChange={onGroup} />
              <Choice label="Ordering" value={order} options={ORDER_LABEL} onChange={onOrder} />
            </Popover.Dialog>
          </Popover.Content>
        </Popover>
        <Button size="sm" variant="tertiary" className="tb-timeline" isIconOnly aria-label="Zoom out" onPress={() => onZoom(1 / 1.4)}>
          <MinusSignIcon size={15} />
        </Button>
        <Button size="sm" variant="tertiary" className="tb-timeline" isIconOnly aria-label="Zoom in" onPress={() => onZoom(1.4)}>
          <PlusSignIcon size={15} />
        </Button>
        <Button size="sm" variant="tertiary" className="tb-timeline" onPress={onNow}>
          Now
        </Button>
        <RefreshButton refresh={refresh} wall={wall} onRefresh={onRefresh} />
        <FreshnessStamp fresh={fresh} now={now} />
      </div>
    </header>
  );
}
