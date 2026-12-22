import { Loading03Icon } from "@theexperiencecompany/gaia-icons/solid-rounded";
import type { ReactNode } from "react";
import { useSnapshot } from "../lib/context.ts";
import type { Row } from "../lib/derive.ts";
import { agentAbsence, statusMeaning, waitingOn } from "../lib/explain.ts";
import { formatClock, formatDuration, ms } from "../lib/time.ts";
import { agentOnBranch, TOOL_NAME, workingOn } from "../lib/tools.ts";
import type { AgentCommand, Pr, Session } from "../model.ts";
import { ToolIcon } from "./icons.tsx";
import { Tip } from "./Tips.tsx";

const LAST_WORDS_CHARS = 160;

/** A command an agent left running in the branch's worktree, and for how long. */
function CommandLine({ command, now }: { command: AgentCommand; now: number }) {
  return (
    <div className="tip-agent">
      <Loading03Icon size={14} className="spin" />
      <span className="truncate">{command.command}</span>
      <span className="tip-dim num">running {formatDuration(now - ms(command.startedAt))}</span>
    </div>
  );
}

/** One agent session in a list: its tool, its tab title, and where it is now. */
function AgentLine({ session, pr }: { session: Session; pr: Pr }) {
  const here = workingOn(session, pr.branch);
  return (
    <div className="tip-agent">
      <ToolIcon tool={session.tool} size={14} />
      <span className="truncate">{session.title}</span>
      <span className="tip-dim num">{here ? "working now" : `idle since ${formatClock(ms(session.end))}`}</span>
    </div>
  );
}

/**
 * The row's state: what it means, what it is doing now, what comes next, whose move it is, and the agents that worked
 * on it. `withTitle` heads it with the PR's title, for the compact shipped rows where the title is all there is.
 */
export function StatusTip({ row, withTitle = false }: { row: Row; withTitle?: boolean }) {
  const { status, pr } = row;
  const agentOn = agentOnBranch(row.sessions, pr.branch, pr.local);
  const now = ms(useSnapshot().generatedAt);
  const facts: Array<[string, ReactNode]> = [];
  if (status.fact) facts.push([status.kind === "live" ? "Live since" : "Now", status.fact]);
  if (status.next && status.next !== status.fact) facts.push(["Next", status.next]);
  const who = waitingOn(status, agentOn);
  if (who) facts.push(["Waiting on", who]);
  return (
    <Tip
      title={withTitle ? pr.title : <span className={`tone-${status.tone}`}>{status.text}</span>}
      state={withTitle ? status.text : undefined}
      lead={statusMeaning(status, pr)}
      facts={facts}
      listTitle={row.sessions.length || pr.local?.agentCommands.length ? "Agents on it" : undefined}
      list={[
        ...row.sessions.map((s) => <AgentLine key={s.id} session={s} pr={pr} />),
        ...(pr.local?.agentCommands ?? []).map((c) => <CommandLine key={c.startedAt + c.command} command={c} now={now} />),
      ]}
      hint="Click the row for its full path to production and the conversation"
    />
  );
}

/** The agent chip: which session it is, whether it is on this branch right now, and what it last said. */
export function AgentTip({ session, pr, now }: { session: Session; pr: Pr; now: number }) {
  const here = workingOn(session, pr.branch);
  const facts: Array<[string, ReactNode]> = [["Folder", session.folder]];
  if (session.model) facts.push(["Model", session.model]);
  if (session.lastWords)
    facts.push([
      "Last said",
      `${formatDuration(now - ms(session.lastWords.at))} ago: ${session.lastWords.text.slice(0, LAST_WORDS_CHARS)}${session.lastWords.text.length > LAST_WORDS_CHARS ? "…" : ""}`,
    ]);
  if (session.costUsd !== null) facts.push(["Spent", `$${session.costUsd.toFixed(2)}`]);
  if (session.contextPct !== null) facts.push(["Context", `${Math.round(session.contextPct)}% full`]);
  return (
    <Tip
      title={session.title}
      state={here ? "working now" : session.state === "running" ? "on another branch" : `idle since ${formatClock(ms(session.end))}`}
      lead={
        here
          ? `A ${TOOL_NAME[session.tool]} session working on this PR's branch right now, itself or through a subagent.`
          : `A ${TOOL_NAME[session.tool]} session that worked on this branch earlier and is not on it now.`
      }
      facts={facts}
      hint="Click the row for the conversation"
    />
  );
}

export function NoAgentTip({ row }: { row: Row }) {
  const why = agentAbsence(row.lead, row.pr);
  return <Tip title={why.short} lead={why.detail} />;
}

export function AgentFixingTip() {
  return <Tip title="Agent fixing" lead="An agent on this Mac has the branch checked out and is working, so the failure is being handled." />;
}

export function EjectedTip({ pr }: { pr: Pr }) {
  const ejections = pr.markers.filter((m) => m.kind === "ejected");
  return (
    <Tip
      title={`Ejected ${ejections.length}×`}
      tone="var(--danger)"
      lead="The merge queue tested this PR on top of master and the entries ahead, the run failed, and the queue took it out."
      list={ejections.map((m) => (
        <div key={m.at}>
          <span className="num">{formatClock(ms(m.at))}</span> <span className="tip-dim">{m.label}</span>
        </div>
      ))}
      listTitle="When"
    />
  );
}

/** Every PR in the stack, bottom first, read from the parent and child links. */
function stackMembers(root: Pr, byNumber: Map<number, Pr>): Pr[] {
  const out: Pr[] = [];
  const walk = (p: Pr) => {
    out.push(p);
    for (const c of p.stackChildren) {
      const child = byNumber.get(c);
      if (child) walk(child);
    }
  };
  walk(root);
  return out;
}

export function StackTip({ row, prs }: { row: Row; prs: Pr[] }) {
  const stack = row.stack!;
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const root = byNumber.get(stack.root);
  const members = root ? stackMembers(root, byNumber) : [row.pr];
  return (
    <Tip
      title={`Stack ${stack.index}`}
      state={`${stack.depth + 1} of ${stack.size}`}
      lead="Stacked PRs build on each other and land bottom first, so a PR higher up waits for the ones below it."
      listTitle="Bottom first"
      list={members.map((p) => (
        <div key={p.number} className={`tip-pr${p.number === row.pr.number ? " tip-strong" : ""}`}>
          <span className="num tip-dim">#{p.number}</span>
          <span>{p.title}</span>
        </div>
      ))}
    />
  );
}

export function ThreadsTip({ n }: { n: number }) {
  return <Tip title={`${n} unresolved review ${n === 1 ? "thread" : "threads"}`} lead="Comments on the PR nobody has resolved yet. Resolve them on GitHub before it merges." />;
}

/** For a landed PR: what the note after its bar is measuring. */
export function ShippedNoteTip() {
  return (
    <Tip
      title="How it shipped"
      facts={[
        ["Queue", "how long its merge-queue run took"],
        ["Live after merge", "from the merge to the deploy finishing"],
      ]}
    />
  );
}
