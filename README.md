# Night Crew

**Night Crew is an [Omega](https://github.com/future-agi/omega) agent team that pays down SonarQube tech debt while
you sleep.** At night it reads the open issues SonarQube Cloud reports for a target repository, keeps only the
small, single-file fixes that are safe to make unattended, has [Tirion](https://github.com/tirioncode/tirion) write
each fix headlessly, runs the repository's own tests, opens a pull request, and waits for SonarCloud's quality gate.
Low-risk (T1) fixes with a green gate and passing tests are merged; everything else is left ready for a human.
In the morning you get a report that is honest about what failed. Built for the Night Shift hackathon against a
fork, [`lohith047/hackathon-starter`](https://github.com/lohith047/hackathon-starter).

> First real night (2026-12-19): **45 → 38 open issues, 7 PRs merged and verified fixed by SonarCloud, 4 deliberate
> crashes survived, about $0.04 of Haiku.** Report: [`runs/reports/morning-2026-12-19.md`](runs/reports/morning-2026-12-19.md).

## Architecture

```mermaid
flowchart LR
  SC[(SonarCloud<br/>issues API)] --> PF[Deterministic pre-filter<br/>single file, no .github, no tests,<br/>no cross-file taint]
  PF --> SCOUT[Scout agent<br/>tiers T1/T2/T3 or<br/>needs human review]
  SCOUT --> Q[[Task queue<br/>one open PR per file]]
  subgraph WF["Omega workflow per task (checkpoint saved after every step)"]
    direction LR
    F1[Fixer agent<br/>branch from origin/master] --> T[Tirion headless<br/>Sonnet 5.5, fail-on-ask]
    T --> C[Diff = issue's file only<br/>commit, pre-commit hook runs tests]
    C --> V1[Verifier agent<br/>push, draft PR, wait for gate]
    V1 -- "red gate: omega_handoff<br/>with exact failing conditions" --> F2[Fixer, attempt 2]
    F2 --> V2[Verifier, final<br/>red again: comment + human review]
    V1 -- green --> FIN[finalize from saved state]
    V2 --> FIN
  end
  Q --> F1
  V1 <--> GATE[(SonarCloud<br/>PR analysis + quality gate)]
  FIN -- "T1 + gate green + tests passed" --> M[gh pr merge --squash<br/>--match-head-commit]
  FIN -- "T2 / T3" --> H[Ready for human review]
  M --> P[Patrol: verify issue CLOSED on master,<br/>rebase stale PRs, re-scout every 30 min,<br/>heartbeat every 10 min]
  P --> R[Reporter agent<br/>Markdown + HTML + Discord]
  STATE[(runs/state/*.json<br/>atomic, schema-validated)] -.checkpoints.- WF
  SUP[Supervisor + worker lock<br/>restart within 10 s, chaos kills] -.-> WF
```

## The agents

Every role is a real Omega `agent()` with its own closed tool allowlist, run through `agentStep` inside
`defineWorkflow` + `AgentWorkflowRunner`. Counts and outcomes are decided by code from saved state, never by a model.

| Agent | Tools | Job |
|---|---|---|
| **Scout** | `get_candidates`, `submit_tiers` | After a deterministic pre-filter, sorts each candidate into T1 (maintainability), T2 (single-file reliability), T3 (simple single-file security) or *needs human review*, with a one-line reason, never above the issue's risk ceiling. Re-runs every 30 minutes; only new issues reach the model. |
| **Fixer** | `prepare_branch`, `run_tirion_fix`, `commit_fix` | Branches from the latest `origin/master`, hands the fix to Tirion, checks the diff touches only the issue's file, commits with hooks on. |
| **Verifier** | `push_branch`, `open_draft_pr`, `wait_for_gate`, `mark_ready` (+ `give_up` on the final attempt) | Pushes, opens a draft PR on the fork, waits for SonarCloud's analysis of that exact commit. Green: ready. Red: a real `omega_handoff` routed back to the Fixer carrying the exact failing gate conditions. Red twice: comments the reason on the PR and stops. |
| **Reporter** | none | Writes one short handover paragraph in the voice of a tired-but-proud night-shift worker. It is told the night in words only, and any sentence it writes with a number is dropped; every number in the report comes from state. |

The agents run on Claude Haiku 5.5 through Omega's built-in `AnthropicMessagesProvider` (no sampling parameters
sent). Each call's tokens are recorded in state against its role, so the report can show the cost.

## Why you can trust it

- **Risk tiers and a hard pre-filter.** Issues in `.github/**`, in test code, spanning several files (cross-file
  taint) or of unknown type never reach a fixer. Scout may only lower a tier, never raise it past the issue's ceiling.
- **Single file.** A fix whose working-tree diff, or whose branch diff against its base, touches anything but the
  issue's file is thrown away and marked *needs human review*.
- **Fork only.** `TARGET_REPO` equal to the upstream `sahat/hackathon-starter` is refused at startup; at the start of
  every night the GitHub API must confirm the target is a fork of upstream with push rights and the expected default
  branch. Every `gh pr` call carries `--repo <fork>`; every `gh api` path must start with `repos/<fork>`.
- **Hooks always run.** The git client refuses `--no-verify` and `--force`. The fork's pre-commit hook (lint-staged,
  then `npm test`) runs on every commit; a failing hook stops the task.
- **T1-only auto-merge after gate and tests.** `AUTO_MERGE_TIERS` accepts only `T1` or `none`. A merge needs a green
  gate *and* passing tests on the exact head commit, a branch up to date with master, and uses
  `--match-head-commit`. T2 and T3 PRs always wait for a human.
- **Never asks a human.** Tirion runs with `--prompt-permission-mode fail-on-ask`; anything uncertain becomes
  *needs human review* with a reason, in state, in the log and in the report.
- **Claude-plan limits pause, never fail.** On `usage_limit_reached` the crew parks Tirion work until
  `claude_limit.resets_at` plus two minutes, keeps patrolling, logs `USAGE_LIMIT`, and resumes on its own; if the
  reset is after the night window, the remaining tasks are deferred and reported.
- **Redacted logs.** Every log line passes through redaction (known secret values from the environment, plus GitHub
  token, API key, webhook, bearer and URL-credential shapes). Tokens reach `gh`/git only through the environment.
- **One worker at a time.** `runs/state/worker.lock` records the worker PID, every child PID it starts and its start
  time. A second worker exits with `already running`; a dead holder's leftover tree (Tirion, `npm test`) is killed
  with `taskkill /T /F` and a stale `.git/index.lock` removed before resuming.
- **Memory of failures.** An issue that failed or needed a human on an earlier night is never retried blindly;
  it goes to the "needs you" list with the night and the reason.
- **Chaos-tested resume.** Progress is saved atomically after every step, and every step that touches the outside
  world checks first (branch exists? commit made? PR open? already merged?). A SIGKILL at any instant repeats at most
  the step in flight. Proven live: 4 random `CHAOS_KILL`s in a 30-minute run, each followed by `RESUMED`, nothing redone.

## Setup

Requirements: Node.js ≥ 22.18, `git`, `gh`, and Tirion on `PATH`. Only the `@future-agi/omega-*` packages are used;
never install anything from the `@omega` npm scope (those names belong to unrelated third parties).

```sh
npm ci
cp .env.example .env    # fill in GH_TOKEN, ANTHROPIC_API_KEY, DISCORD_WEBHOOK_URL ...; .env is gitignored
git clone https://github.com/lohith047/hackathon-starter.git work/hackathon-starter
cd work/hackathon-starter && npm ci && cd ../..
```

The target clone must live under `work/` (gitignored); the git client refuses any other directory.

## Commands

```sh
node src/index.mjs night [--resume]      # nightly entry point: fresh night (new baseline), supervised until NIGHT_WINDOW_END
node src/index.mjs supervise             # keep a worker running until the window closes (CHAOS=on adds random kills)
node src/index.mjs run                   # one worker: scout, fix, verify, merge, patrol, report
node src/index.mjs status                # current night, task, step, attempt and the night's numbers
node src/index.mjs report [--night YYYY-MM-DD]   # (re)write the morning report; Discord is posted once per night
node src/index.mjs tick                  # for a 15-minute OS trigger: runs `night` only when Omega's daily schedule is due
node src/index.mjs trace <taskId> [--night YYYY-MM-DD]   # one task's Omega trace as a tree (steps, runs, tools, handoffs)
npm run eval:scout                       # score Scout's tiering on 15 labelled real issues (needs ANTHROPIC_API_KEY)
npm test                                 # node:test under c8, ≥80% line coverage, lcov for SonarCloud
```

`night`, `supervise` and `run` accept `--tiers T1,T2` and `--limit N`.

## The overnight run

`night` sets aside any earlier unfinished night (renamed, never deleted) so the crew starts with a fresh baseline,
then supervises workers until `NIGHT_WINDOW_END`. The supervisor restarts a worker within 10 seconds of it exiting
or crashing; with `CHAOS=on` it also kills the whole worker tree every `CHAOS_MIN_MINUTES`–`CHAOS_MAX_MINUTES`
(default 45–90). Once the queue is empty the worker patrols: confirms each merged issue is CLOSED on master after
re-analysis (`VERIFIED_FIXED`), rebases PRs left behind by merges (re-running tests and the gate, lease-protected push
to `night-crew/*` only), re-runs Scout every 30 minutes, and logs a `HEARTBEAT` every 10 minutes on its own timer.
When the window closes it records the end counts and writes the report.

Both `night` and `tick` go through Omega's durable task schedule (`runDueOmegaDurableTaskSchedules`, the cookbook 41
pattern; state in `runs/state/schedule.json`). `night` forces the plan, so it always runs as before; `tick` runs a
night only when the daily schedule is due and the time is inside `NIGHT_WINDOW_START`–`NIGHT_WINDOW_END`. The same
due run is never queued twice, `lastRunAt` only moves forward when a night finishes (a crashed night is due again on
the next tick), and a live supervisor (`runs/state/supervisor.lock`) blocks a second night.

Windows Task Scheduler (documented, not installed by Night Crew). Either start the night at a fixed time:

```bat
schtasks /Create /TN "Night Crew" /SC DAILY /ST 23:00 /RL LIMITED /F ^
  /TR "cmd /c cd /d C:\Users\lohit\Stuff\Night_Shift\night-crew && node src\index.mjs night >> runs\state\scheduler.out 2>&1"
```

or tick every 15 minutes and let Omega's schedule decide (survives a missed or crashed start):

```bat
schtasks /Create /TN "Night Crew tick" /SC MINUTE /MO 15 /RL LIMITED /F ^
  /TR "cmd /c cd /d C:\Users\lohit\Stuff\Night_Shift\night-crew && node src\index.mjs tick >> runs\state\scheduler.out 2>&1"
```

Run it under your own account with "Run whether user is logged on or not" so `gh`, git and Tirion find your
credentials. Remove with `schtasks /Delete /TN "Night Crew" /F`. Cron equivalent:
`0 23 * * * cd /path/to/night-crew && node src/index.mjs night`.

## Evidence

- **Run log:** [`runs/night-shift-2026-12-19.log`](runs/night-shift-2026-12-19.log) — every step, every `CHAOS_KILL`
  and `RESUMED`, every merge and verification (committed; `runs/state/` and `runs/tasks/` stay local).
- **Morning report:** [`runs/reports/morning-2026-12-19.md`](runs/reports/morning-2026-12-19.md) and the
  self-contained page [`runs/reports/morning-2026-12-19.html`](runs/reports/morning-2026-12-19.html).
- **Merged PRs on the fork:** [#2](https://github.com/lohith047/hackathon-starter/pull/2),
  [#3](https://github.com/lohith047/hackathon-starter/pull/3), [#4](https://github.com/lohith047/hackathon-starter/pull/4),
  [#5](https://github.com/lohith047/hackathon-starter/pull/5), [#6](https://github.com/lohith047/hackathon-starter/pull/6),
  [#7](https://github.com/lohith047/hackathon-starter/pull/7), [#8](https://github.com/lohith047/hackathon-starter/pull/8).
- **SonarCloud:** the target [`lohith047_hackathon-starter`](https://sonarcloud.io/project/overview?id=lohith047_hackathon-starter)
  and Night Crew itself [`lohith047_night-crew`](https://sonarcloud.io/project/overview?id=lohith047_night-crew).
- **Memory across nights:** [`runs/memory/night-crew-memory.json`](runs/memory/night-crew-memory.json), an Omega
  portable memory bundle (sealed and verified on load) with every task outcome and each night's numbers.
- **Traces:** `runs/traces/<night>.jsonl`, one redacted Omega trace event per line; `node src/index.mjs trace <task>`.
- **Scout eval:** [`evals/scout-dataset.json`](evals/scout-dataset.json) (15 real issues, hand-labelled) and
  [`evals/scout-eval-result.json`](evals/scout-eval-result.json). Last run on Claude Haiku 5.5 (2026-12-20):
  **tier accuracy 73% (11/15), 0 unsafe** (no issue a human would review was queued for an unattended fix),
  Omega `EvalRunner` procedure score 1.00 (15/15). All four misses were *more* cautious than the label.
- **Tests:** `test/chaos.test.mjs` (SIGKILL during and after the Tirion step) and `test/supervisor.test.mjs` (the
  supervisor's chaos kill hits a real worker mid-task; the next worker resumes and repeats only the interrupted run).

## How each tool was used

- **Omega** (`@future-agi/omega-core` 1.5.0): `agent()` with closed tool allowlists for every role, `tool()`,
  `defineWorkflow` with `agentStep` / `toolStep` and explicit `workflowEdge`s, `handoffs: "route"` so the Verifier's
  `omega_handoff` is routed to the Fixer's retry step, `AgentWorkflowRunner` with an `onEvent` checkpoint saver and
  `resume()` (the crash-safe pattern of cookbook 39), `AnthropicMessagesProvider` for Haiku, and
  `@future-agi/omega-core/testing` (`functionModel`) for keyless tests.
  - **Memory** (`@future-agi/omega-memory`): every task outcome (rule, file, tier, merged / needs human review /
    failed and why) and each night's numbers are `put` into an `InMemoryMemoryStore` and saved as a portable memory
    bundle (`exportPortableMemoryBundleFromStore`, re-loaded with `parsePortableMemoryBundle` +
    `importPortableMemoryBundle`, which refuse a tampered file). Scout marks an issue that failed on an earlier night
    *needs human review* ("failed on <night>: <reason>") instead of retrying it; the Fixer's Tirion prompt gets a
    one-line lesson for the rule; the Reporter's "compared with last night" table comes from memory and state.
    `FileMemoryStore` was the first choice, but every write takes a symlink lock, which Windows refuses (`EPERM`)
    without Developer Mode, so the store is saved through the bundle API instead.
  - **Tracing**: every `OmegaRuntime` (Scout, each task's workflow, Reporter) records into one `TraceSink` per night,
    `runs/traces/<night>.jsonl`, redacted and stamped with the task; `trace <task>` renders workflow steps, agent
    runs, model turns with tokens, tool calls, handoffs and checkpoints as a tree. With `FI_API_KEY` and
    `FI_SECRET_KEY` set, Omega's `FutureAgiTraceSink` is added beside it through `CompositeTraceSink`.
  - **Scheduling**: `planNight` drives `runDueOmegaDurableTaskSchedules` with a daily `OmegaDurableTaskSchedule` and a
    queue port that refuses a `scheduleRunKey` it has already queued (cookbook 41).
  - **Evals**: `EvalRunner` runs the real Scout agent (same instructions, tool names and model) once per labelled
    issue, with `tool.sequence` and `trace.max_turns` judges; tier accuracy and "unsafe" are computed from what Scout
    submitted. CI runs it only when the `ANTHROPIC_API_KEY` secret is set.
- **Tirion**: headless (`--prompt @file --mode build --access workspace --prompt-permission-mode fail-on-ask
  --format result-json --result-file … --build-base-model claude-sonnet-5-5 --timeout`). The result file's
  `exit_code`, `exit_classification`, `final_text` and `claude_limit` drive continue / pause / rerun / human review.
  Tirion was also the coding agent used to build Night Crew.
- **SonarQube Cloud**: `api/issues/search` (open issues, and one issue by key after a merge),
  `api/project_pull_requests/list` (PR analysis of the exact commit), `api/qualitygates/project_status?pullRequest=`
  (the gate and its failing conditions), `api/project_branches/list` (master re-analysis). Night Crew's own CI runs
  the tests with c8 coverage and the SonarCloud scan (Automatic Analysis off, `SONAR_TOKEN` as a repo secret).

## Other AI tools (disclosure)

- **Claude Code** was used for planning and review.
- **Claude Haiku 5.5** is the model behind the Omega agents (Scout, Fixer, Verifier, Reporter).
- **Tirion** ran with **Claude Opus 5.5** (building Night Crew) and **Claude Sonnet 5.5** (the headless fixes),
  through a Claude plan.

## License

MIT, see [LICENSE](LICENSE).
