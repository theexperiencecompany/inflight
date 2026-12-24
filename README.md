[![inflight](public/og.png)](https://inflight-demo.heygaia.io)

# inflight

One timeline of every pull request on its way to production: which agent is on it, where it is (checks, merge queue, master build, deploy), how long each stage is taking against recent runs, and when it should be live. Built for a second display: glanceable, live, and honest about what it does not know.

**[Live demo](https://inflight-demo.heygaia.io)** (made-up data)

Each row is a PR. The rail is the PR's life; stages sit on it, dashed parts are forecasts, and the thin line underneath shows when a local agent (Conductor, Claude Code, OpenCode) was working that branch.

![The board: every open PR grouped by where it is, from shipping to quiet](docs/board.png)

Click a row for its path to production and the agent conversation behind it:

![A PR's panel: queue position, the agent's last messages, and each stage with its timing](docs/panel.png)

Click a run on the rail for its job graph, with the longest chain highlighted:

![A merge-queue run as a job graph](docs/run-graph.png)

**Time**, beside **Graph**, puts the run's jobs on one clock: how long each waited for a machine (amber) and how long it ran (blue), the last to finish on top. A run that is mostly amber was short of machines, not slow.

## What it shows

### The board

- **Sections by where a PR is**: Shipping, Merge queue, Ready not queued, Checks running, Failing, In review, Agents working, Drafts, then Shipped and Quiet folded at the bottom. Group by stage, by agent conversation, or not at all; order by merge status, last activity, created, or number (Display menu). Conversation groups sort by the same order, so the conversation holding a merge-queue PR comes first.
- **Mine by default**: the board opens on `aryanranderiya`'s PRs; the author filter next to Display switches to everyone, and the choice is remembered.
- **Stages on the rail**, each in its own colour: checks (grey), green and waiting to be queued (green), merge queue (indigo), master build (turquoise), deploy and live in production (blue), failures (red), runs a newer push cancelled (outline), local checks (warm grey, under the bar); merged is violet. A merge-queue entry with nothing building it gets a faint bar for the wait ("waiting · 8m").
- **Forecasts as dashes** from now to when the PR should be live: "merges in 8m", then "build + deploy 25m", adding up to the "live in 33m" after them. A stage already slower than 9 in 10 recent runs turns amber; red is only for failures. Anything still in progress (a run, a deploy, a queue entry waiting for its build) is one pill: solid up to now for the time it has taken, then a [Dither Kit](https://tripwire.sh/dither-kit) gradient thinning toward where it should end, so elapsed and remaining read as one thing.
- **Markers** for opened, added to and ejected from the queue, merged, and deployed; globes on the time axis for each production deploy. Only now and the day boundary run down the board as lines.
- **Stacks** drawn as a thin line in the stack's colour joining the PR icons, numbered bottom first; a PR higher up says it lands with its stack.
- **Agents**: the session on each PR (tool icon and tab title), a shimmering title when an agent is on the branch right now, and where a linked agent is otherwise (idle, waiting for you, on another branch). An agent counts as on a branch when its session runs on that branch, or when a command it started (a test stack, a CI watch) is still running in the branch's worktree, which catches background agents whose transcripts go quiet during a long command.
- **Shipped rows** stay compact; hovering the title shows the state and every agent that worked on it. A PR whose master run failed or was replaced by a newer push reads as shipped by the first later run that deployed everything, since master builds from the last commit that fully shipped (`collector/master.ts`). Until one does it says what broke, or "Partly live" when only web went out.
- **The merge queue** is gaia's own, [gitea-mq](https://github.com/theexperiencecompany/gitea-mq): the `merge-queue` label, its check on the PR, its `gitea-mq/batch/N` runs and its ejection comments are read into the same queue states as GitHub's (`collector/gitea-mq.ts`).

### Every mark explains itself

Hover anything: an agent's activity line (when it worked, what it committed, pushed and checked, what was said), a stage (when, how long, usual and slow times, failed and slowest jobs), a forecast (what is running, how long against usual, which jobs are taking the time, when each step lands), a chip (ejections and why, the whole stack, review threads), an agent (folder, model, last words, cost, context), a section header and its summary, or a count in the top bar (which PRs, and why).

### Top bar

The numbers scroll sideways when they do not fit (trackpad, or focus the row and use the arrow keys); the edge fades only where there is more. The view controls on the right stay put.

- **Need you**: PRs only a person can move: ready but not queued, failing with nobody fixing them, or holding review threads.
- **To ship**: the median time from a PR first getting the `merge-queue` label to its merge, over PRs merged in the last 24 hours, against the 24 before, with a bar for each recent ship. An ejection does not restart the clock; a PR merged without the label is not counted. The server keeps two days of these times (from the PRs it already reads, so no extra GitHub requests), and until it has both days it shows no comparison.
- **Checks**: the median green merge-batch CI run over the same day. The gap between this and the time to ship is waiting, retries and fixes.
- **Next live**, always in view at the right of the numbers: when the next PR goes live and how many follow it. Hover for the ones after it, and how far off "live in" times have been (see Estimates).
- **Ejected**: PRs the queue threw out in 24 hours, beside how many shipped. A median needs at least three samples; below that the block shows a dash and says why.
- **Landed**, with what production runs now, image by image.
- **Where PR time went** over the last 24 hours: ready not queued, checks, queue, red waiting on a fix, shipping.
- **Freshness**: GitHub, the Mac's agent data and the live stream each report their age; the board dims when GitHub or the stream is behind instead of passing old data off as live.
- **Refresh**, whose tooltip shows the server's GitHub refresh step by step with each step's time, open while it runs.

### Deploys and images

- The deploy hover lists the commit, where it deployed (web on Cloudflare, backend on the Swarm host), its PRs, and every image it built with tag, build time, size, and whether it is live, not live yet, or replaced.
- **What is live comes from production itself**: the API and each bot report the commit they run on their health endpoints. The voice agent and Grafana report none, so for them it is the registry's `:latest`, labelled as such. A failed health check shows as failed, never as "not live".
- Images and tags are read from GHCR anonymously (the packages are public), with immutable lookups cached.

### Estimates

- Each run's end comes from its real job graph (ci.yml's `needs`), with every job's remaining time taken from its own history: the median of what past runs that got this far still needed. A job running long gets a longer estimate instead of "any minute".
- Queue entries merge in order, behind GitHub's build slots; then master's build and the deploy at their usual times.
- A backtest replays every finished run at 25, 50 and 75 percent, each without its own jobs in the history, to calibrate the estimates and report their error band.
- The server also writes down what the board shows every two minutes and scores it against what happened (the deploy, or a green finish); hovering Next live shows that score over the last day.

### Views and keys

Zoom and scroll, grouping and ordering are remembered per browser; the timeline is saved relative to now, so a reload follows the clock. It ends just past the last expected live time.

`j` / `k` (or arrows) move between PRs, `Esc` closes the panel, `n` jumps to now, `+` / `-` or Cmd + scroll (or pinch) zoom, `g` switches grouping between stage and conversation.

## How it runs

```
GitHub ── webhooks ──▶ cloudflared quick tunnel ──▶ webhook listener (127.0.0.1:5198)
                                                         │
Mac uploader ── POST /api/local every 10s ──▶  Vite dev server + live plugin  ── SSE /api/stream ──▶ browser
                                                         │
                         GitHub API, GHCR, prod health endpoints (on refresh)
```

- **Server** (`collector/live-plugin.ts`, attached to `vp preview` serving the production build, and to `vp dev` while developing): job and run webhooks patch the board at once; PR, queue and review events trigger a debounced re-read; a five-minute poll catches anything missed. Clients hear about changes at most once a second and reload the board at most every ten, or not at all while hidden, with a heartbeat so the board can tell a quiet stream from a dead one. State (GitHub data, the Mac's data, the estimate log) is saved to disk atomically so a restart picks up where it left off.
- **Mac uploader** (`collector/push.ts`): reads Conductor's database, Claude Code transcripts (subagents included), OpenCode's database, each open PR's worktree (unpushed and uncommitted changes, behind master, conflicts with master) and agent commands running in those worktrees, and posts them to the server. Agent status goes out every 10 seconds, reads only what agents appended to their transcripts, and never waits for git, whose answers follow as each worktree is read.
- **Home server**: `deploy/systemd/` runs the board (it builds on every start, then serves the bundle), the tunnel and Caddy as user services (`deploy/install.sh`; root steps in `deploy/root.sh`). Caddy serves `https://inflight.aryanranderiya.com:5199` with a Cloudflare DNS certificate on the tailnet only, via `tailscale serve --tcp`; it is on :5199 because the box's tailnet :443 already belongs to Rex.
- **Mac**: `deploy/launchd/com.inflight.push.plist` keeps the uploader running; fill in `__NODE__`, `__HOME__` and `__SERVER__`, copy it to `~/Library/LaunchAgents/` and `launchctl load` it.

### Configuration

| Variable | Where | What |
|---|---|---|
| `INFLIGHT_WEBHOOK_SECRET` | server, tunnel | HMAC secret GitHub signs webhooks with |
| `INFLIGHT_WEBHOOK_PORT` | server, tunnel | webhook listener port (default 5198) |
| `INFLIGHT_STATE` | server | saved state file (default `~/.cache/inflight/state.json`) |
| `GITHUB_TOKENS` | server, CLI | comma- or space-separated GitHub tokens, rotated per request so N tokens give N budgets (recommended) |
| `GITHUB_TOKEN` | server, CLI | single GitHub token, used when `GITHUB_TOKENS` is unset; defaults to `gh auth token` |
| `CLOUDFLARED` | tunnel | path to `cloudflared` |
| `INFLIGHT_SERVER` | uploader | the board's URL |
| `INFLIGHT_PUSH_MS` | uploader | upload interval (default 10s) |
| `INFLIGHT_REPO_ROOT` | uploader | the checkout whose worktrees agents use (default `~/Projects/gaia`) |

The repository it watches is `REPO` in `collector/assemble.ts`.

## Run it locally

```bash
pnpm install
pnpm dev            # the live board, reading GitHub and webhooks
pnpm push           # in another terminal: post this Mac's agents and worktrees to it
pnpm collect        # or: write a one-off public/snapshot.json
pnpm test           # what counts as shipped, queued, and an agent at work
```

## Dither Kit

`src/components/dither-kit/` is the kit's `gradient`, installed with `pnpm dlx @dither-kit/cli add gradient` (`components.json` and the `@/` alias are what its shadcn-based installer needs; `dither-kit.json` is its lockfile). One local change: `from="currentColor"` takes the element's CSS colour, so stage colours stay defined once, in `src/index.css`. `dither-kit diff` shows it.

## Demo

`/?demo` loads `public/demo-snapshot.json` instead of the live stream: made-up states (deploying, a slow build, queued, waiting for a slot, ejected, failing, stacked, drafts, shipped, images) on real merged PR titles. Rebuild it from a real snapshot with `pnpm demo <snapshot.json>`.

The public demo at [inflight-demo.heygaia.io](https://inflight-demo.heygaia.io) is the same snapshot as a static build: `vercel.json` builds with `VITE_INFLIGHT_DEMO=1`, which makes the demo the default and drops the live stream.
