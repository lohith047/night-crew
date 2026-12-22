# Night Crew

**Night Crew is an [Omega](https://github.com/future-agi/omega) agent team that pays down SonarQube tech debt while
you sleep.** At night it reads the open issues SonarQube Cloud reports for a target repository, keeps only the
small, single-file fixes that are safe to make unattended, has [Tirion](https://github.com/tirioncode/tirion) write
each fix headlessly, runs the repository's own tests, opens a pull request, and waits for SonarCloud's quality gate.
Low-risk (T1) fixes with a green gate and passing tests are merged; everything else is left ready for a human.
In the morning you get a report that is honest about what failed. Built for the Night Shift hackathon against a
fork, [`lohith047/hackathon-starter`](https://github.com/lohith047/hackathon-starter).

## The official night: 2026-12-20

> **45 → 38 open issues · 7 T1 PRs merged and verified fixed by SonarCloud · 2 T3 security fixes ready for review ·
> 5 deliberate chaos tests + 1 manual pull-the-plug, all recovered · about $0.04 of Haiku.**
> Dashboard: [lohith047.github.io/night-crew/nights/2026-12-20.html](https://lohith047.github.io/night-crew/nights/2026-12-20.html) ·
> log: [`runs/night-shift-2026-12-20.log`](https://github.com/lohith047/night-crew/blob/main/runs/night-shift-2026-12-20.log)

All times are IST; the log's timestamps are UTC.

- **Start.** The night started at 23:00:59. The operator stopped and restarted it at 23:04:00 (the terminal shows
  nothing because everything goes to the log). The restart set the first attempt aside and began a fresh night from
  the same 45-issue baseline. The supervised night then ran uninterrupted from 23:04:00 to 05:30:07 (6h 26m); the log
  covers 23:00:59 → 05:30:07 (6h 29m).
- **Baseline:** 45 open issues on master: 29 vulnerabilities, 10 code smells, 6 bugs. At the end: 38
  (29 vulnerabilities, 5 code smells, 4 bugs).
- **Work.** Scout queued 12 tasks.
  - 7 T1 fixes merged and verified fixed by SonarCloud: PRs
    [#9](https://github.com/lohith047/hackathon-starter/pull/9)–[#15](https://github.com/lohith047/hackathon-starter/pull/15),
    merged 23:06–23:17.
  - 2 T3 security fixes left ready for human review:
    [#16](https://github.com/lohith047/hackathon-starter/pull/16) and
    [#17](https://github.com/lohith047/hackathon-starter/pull/17).
  - 3 tasks waited behind #16 under the one-open-PR-per-file rule and were deferred when the night ended.
  - 33 issues were judged as needing a human (CI workflow files, test code, and fixes that need a design decision).
- **Resilience.** 5 automatic chaos kills by the supervisor (00:12, 01:40, 03:02, 03:55, 05:14) and 1 manual
  pull-the-plug (23:22), each followed by a restart and a `RESUMED`, with nothing redone. 40 heartbeats in the log.
- **Memory.** Omega memory gave Tirion lessons from the test day before each fix (`MEMORY_LESSON` lines in the log).

### The two runs

- **2026-12-19 was a test day, not a full night.** Two short proof runs (14:54 and 15:05), then a 30-minute supervised
  chaos run from 19:02 to 19:31 with a chaos kill every 5–10 minutes (4 chaos kills, all recovered). PRs
  [#2](https://github.com/lohith047/hackathon-starter/pull/2)–[#8](https://github.com/lohith047/hackathon-starter/pull/8)
  were merged that day (all seven during the chaos run, 19:02–19:17), for $0.0404 of Haiku. It gave the morning
  report its first data and Omega memory its first lessons. Its dashboard is labelled "Test run".
- **Fork reset.** Before the official night the fork's master was reset to the original baseline `45829bb`
  (45 issues), so the official night started from the true starting point. PRs #2–#8 stay visible as history.
- **2026-12-20 was the official night**, described above.

### Things that went wrong, and what happened

- **SonarQube caught a bug Tirion introduced in Night Crew itself.** On `bfd9e66` the `lohith047_night-crew` gate
  went red (new reliability rating C): `javascript:S5850`, an ambiguous regex precedence in `src/report/rules.mjs`,
  plus three `javascript:S8786` super-linear regexes. CI was still green, which showed that CI did not wait for the
  gate. Tirion fixed all four properly (no exclusions, no weakened gate), added tests including long adversarial
  inputs, and made CI wait for the gate (`sonar.qualitygate.wait=true`). The gate was green again on `f010a6f` with
  0 open issues.
- **The hostel Wi-Fi went down in a power cut during the night.** `PATROL_ERROR` at 00:45, 00:46, 00:51 and 01:06:
  git could not reach GitHub. The crew did not crash and the heartbeats continued. The laptop was moved to a phone
  hotspot; there were no more errors after 01:06 and the next Scout round succeeded at 01:07.
- **Pull the plug.** At 23:22 the operator killed the worker in Task Manager. The supervisor restarted it 10 s later
  (`WORKER_EXITED` → `WORKER_START` → `STALE_LOCK` → `RESUMED`). The dashboard counts this as "1 crash recovered",
  separately from the chaos tests, because the supervisor did not cause it: it is the manual pull-the-plug test.
  The fixes were already done by then, so this kill landed during patrol. For a kill in the middle of a task, see the
  [test-day log](https://github.com/lohith047/night-crew/blob/main/runs/night-shift-2026-12-19.log#L108-L120) at
  19:10 IST: the worker was killed while Tirion was writing a fix, resumed that task and finished it.

### Why it stopped opening PRs after the first 20 minutes

All the safe work was done by about 23:20. Scout re-checked SonarCloud every 30 minutes all night (13 rounds) and
found nothing new that was safe to fix unattended. Only T1 fixes may auto-merge, so the two T3 PRs waited for a human,
and the three tasks behind them on `controllers/api.js` waited too. Night Crew chooses caution over volume: in the
[Scout eval](evals/scout-eval-result.json) it tiered 15 labelled real issues with 73% accuracy, 0 unsafe decisions,
and every miss was *more* cautious than the label.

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
  P --> R[Reporter agent<br/>dashboard + comic strip + Discord embed]
  STATE[(runs/state/*.json<br/>atomic, schema-validated)] -.checkpoints.- WF
  MEM[(Omega memory bundle<br/>outcomes + lessons)] -.lessons.- WF
  SUP[Supervisor + worker lock<br/>restart within 10 s, chaos kills] -.-> WF
```

## The agents

Every role is a real Omega `agent()` with its own closed tool allowlist, run through `agentStep` inside
`defineWorkflow` + `AgentWorkflowRunner`. Counts and outcomes are decided by code from saved state, never by a model.

| Agent | Tools | Job |
|---|---|---|
| **Scout** | `get_candidates`, `submit_tiers` | After a deterministic pre-filter, sorts each candidate into T1 (maintainability), T2 (single-file reliability), T3 (simple single-file security) or *needs human review*, with a one-line reason, never above the issue's risk ceiling. Re-runs every 30 minutes; only new issues reach the model. |
| **Fixer** | `prepare_branch`, `run_tirion_fix`, `commit_fix` | Branches from the latest `origin/master`, hands the fix to Tirion (with a lesson from memory when there is one), checks the diff touches only the issue's file, commits with hooks on. |
| **Verifier** | `push_branch`, `open_draft_pr`, `wait_for_gate`, `mark_ready` (+ `give_up` on the final attempt) | Pushes, opens a draft PR on the fork, waits for SonarCloud's analysis of that exact commit. Green: ready. Red: a real `omega_handoff` routed back to the Fixer carrying the exact failing gate conditions. Red twice: comments the reason on the PR and stops. The red-gate path is covered by `test/workflow.test.mjs`; it was not needed on either live run, because every gate passed. |
| **Reporter** | none | Writes one short handover paragraph (at most three sentences) in the voice of a tired-but-proud night-shift worker. It is told the night in words only; any sentence with a number, or calling a chaos test a crash, is dropped. Every number in the report comes from state. It may also add one comic punchline, sanitised the same way. |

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
- **One open PR per file.** A task whose file already has an open Night Crew PR waits until that PR merges, so PRs
  never conflict with each other.
- **Never asks a human.** Tirion runs with `--prompt-permission-mode fail-on-ask`; anything uncertain becomes
  *needs human review* with a reason, in state, in the log and in the report.
- **Claude-plan limits pause, never fail.** On `usage_limit_reached` the crew parks Tirion work until
  `claude_limit.resets_at` plus two minutes, keeps patrolling, logs `USAGE_LIMIT`, and resumes on its own; if the
  reset is after the night window, the remaining tasks are deferred and reported.
- **Redacted logs.** Every log line and trace event passes through redaction (known secret values from the
  environment, plus GitHub token, API key, webhook, bearer and URL-credential shapes). Tokens reach `gh`/git only
  through the environment.
- **One worker at a time.** `runs/state/worker.lock` records the worker PID, every child PID it starts and its start
  time. A second worker exits with `already running`; a dead holder's leftover tree (Tirion, `npm test`) is killed
  with `taskkill /T /F` and a stale `.git/index.lock` removed before resuming.
- **Memory of failures.** An issue that failed or needed a human on an earlier night is never retried blindly;
  it goes to the "needs you" list with the night and the reason.
- **Chaos-tested resume.** Progress is saved atomically after every step, and every step that touches the outside
  world checks first (branch exists? commit made? PR open? already merged?). A kill at any instant repeats at most the
  step in flight. Proven live on the official night: 5 random `CHAOS_KILL`s and 1 manual kill, each followed by
  `RESUMED`, nothing redone.
- **Its own quality gate.** Night Crew's CI waits for the SonarCloud gate and fails when it is red.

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
node src/index.mjs tick                  # for a 15-minute OS trigger: runs `night` only when Omega's daily schedule is due
node src/index.mjs supervise             # keep a worker running until the window closes (CHAOS=on adds random kills)
node src/index.mjs run                   # one worker: scout, fix, verify, merge, patrol, report
node src/index.mjs status                # current night, task, step, attempt and the night's numbers
node src/index.mjs report [--night YYYY-MM-DD] [--repost] [--fresh-narrative] [--label "Test run"]
                                         # (re)write the dashboard; Discord is posted once per night
                                         # --repost: one extra embed marked "(re-post: new format)"
                                         # --fresh-narrative: ignore the cached narrative once
                                         # --label: mark a night that was not a normal overnight run
node src/index.mjs trace <taskId> [--night YYYY-MM-DD]   # one task's Omega trace as a tree (steps, runs, tools, handoffs)
npm run eval:scout                       # score Scout's tiering on 15 labelled real issues (needs ANTHROPIC_API_KEY)
npm test                                 # node:test under c8, ≥80% line coverage, lcov for SonarCloud
```

`night`, `supervise` and `run` accept `--tiers T1,T2` and `--limit N`.

## The overnight run

`night` sets aside any earlier unfinished night (renamed, never deleted) so the crew starts with a fresh baseline,
then supervises workers until `NIGHT_WINDOW_END`. The supervisor hands its night id to every worker, so a night that
crosses midnight keeps one id, one log and one state file. It restarts a worker within 10 seconds of it exiting or
crashing; with `CHAOS=on` it also kills the whole worker tree every `CHAOS_MIN_MINUTES`–`CHAOS_MAX_MINUTES` (default
45–90). Once the queue is empty the worker patrols: confirms each merged issue is CLOSED on master after re-analysis
(`VERIFIED_FIXED`), rebases PRs left behind by merges (re-running tests and the gate, lease-protected push to
`night-crew/*` only), re-runs Scout every 30 minutes, and logs a `HEARTBEAT` every 10 minutes on its own timer. When
the window closes it records the end counts and writes the report.

Both `night` and `tick` go through Omega's durable task schedule (`runDueOmegaDurableTaskSchedules`, the cookbook 41
pattern; state in `runs/state/schedule.json`). `night` forces the plan, so it always runs; `tick` runs a night only
when the daily schedule is due and the time is inside `NIGHT_WINDOW_START`–`NIGHT_WINDOW_END`. The same due run is
never queued twice, `lastRunAt` only moves forward when a night finishes (a crashed night is due again on the next
tick), and a live supervisor (`runs/state/supervisor.lock`) blocks a second night.

Windows Task Scheduler (documented, not installed by Night Crew). Either start the night at a fixed time:

```bat
schtasks /Create /TN "Night Crew" /SC DAILY /ST 23:00 /RL LIMITED /F ^
  /TR "cmd /c cd /d C:\path\to\night-crew && node src\index.mjs night >> runs\state\scheduler.out 2>&1"
```

or tick every 15 minutes and let Omega's schedule decide (survives a missed or crashed start):

```bat
schtasks /Create /TN "Night Crew tick" /SC MINUTE /MO 15 /RL LIMITED /F ^
  /TR "cmd /c cd /d C:\path\to\night-crew && node src\index.mjs tick >> runs\state\scheduler.out 2>&1"
```

Run it under your own account with "Run whether user is logged on or not" so `gh`, git and Tirion find your
credentials. Remove with `schtasks /Delete /TN "Night Crew" /F`. Cron equivalent:
`0 23 * * * cd /path/to/night-crew && node src/index.mjs night`.

Tips from the official night:

- **Power and sleep.** Plug the laptop in and stop it sleeping for the whole window (Settings → System → Power →
  "When plugged in, put my device to sleep after: Never"; also check what closing the lid does).
- **Network.** A dropped connection is not fatal: patrol logs `PATROL_ERROR`, heartbeats continue, and work picks up
  when the network is back. Keep a fallback ready (a phone hotspot saved the official night).
- **Watch the log, not the terminal.** Everything goes to `runs/night-shift-<night>.log`; the terminal stays quiet.
  `node src/index.mjs status` prints the current state at any time.

## The morning report

Three pieces, and every number in them comes from saved state or the run log; the Reporter agent only writes words.

1. **The dashboard** (`runs/reports/morning-<night>.html`, copied to `docs/nights/<night>.html`; `docs/index.html`
   lists every night). One self-contained page: inline CSS and SVG, no scripts, no external assets, light and dark,
   phone and desktop. Header with the shift in IST, headline and narrative, "Your 5-minute morning" (at most three
   plain, linked actions ordered by impact: security, then reliability, then the rest), big-number cards, a
   before/after bar of issues by type, what went wrong, what was fixed (PR, tier, rule, file:line, verified ✓), what
   needs you (grouped, collapsible, each with a SonarCloud link), the comic strip, the night's timeline in plain
   English and IST (no raw issue keys or internal step names), the comparison with last night from Omega memory, and
   links to the run log, trace, SonarCloud projects and repo.
2. **The comic strip**, inside the dashboard: four inline SVG panels drawn from the night (clock-in, the work, the
   chaos, handover), with art and captions that change when nothing merged, something failed, a Claude-plan pause
   happened or there was no chaos. One panel per row on a phone, two from 600px, four from 860px.
3. **A Discord embed** announcing it, posted once per night (recorded in state): headline linking to the page,
   green / amber / red, the narrative's first sentence and the 5-minute morning, inline fields, @mentions off, and
   Discord's size limits enforced.

GitHub Pages: **Settings → Pages → Build and deployment → Source: "Deploy from a branch", Branch: `main`, folder:
`/docs`**. Set `DASHBOARD_BASE_URL` if the site lives elsewhere (default `https://lohith047.github.io/night-crew/`).

## Evidence

- **Official night (2026-12-20):** log [`runs/night-shift-2026-12-20.log`](runs/night-shift-2026-12-20.log), trace
  [`runs/traces/2026-12-20.jsonl`](runs/traces/2026-12-20.jsonl), dashboard
  [`runs/reports/morning-2026-12-20.html`](runs/reports/morning-2026-12-20.html) /
  [on GitHub Pages](https://lohith047.github.io/night-crew/nights/2026-12-20.html).
  - The morning report was regenerated on 2026-12-21 after fixing how recovered network errors were ranked; numbers
    unchanged; the original page is kept at
    [`runs/reports/morning-2026-12-20.original.html`](runs/reports/morning-2026-12-20.original.html).
- **Test day (2026-12-19):** log [`runs/night-shift-2026-12-19.log`](runs/night-shift-2026-12-19.log), trace
  [`runs/traces/2026-12-19.jsonl`](runs/traces/2026-12-19.jsonl), dashboard
  [on GitHub Pages](https://lohith047.github.io/night-crew/nights/2026-12-19.html). All nights:
  [lohith047.github.io/night-crew](https://lohith047.github.io/night-crew/).
- **Merged PRs on the fork:** official night #9–#15
  ([#9](https://github.com/lohith047/hackathon-starter/pull/9), [#10](https://github.com/lohith047/hackathon-starter/pull/10),
  [#11](https://github.com/lohith047/hackathon-starter/pull/11), [#12](https://github.com/lohith047/hackathon-starter/pull/12),
  [#13](https://github.com/lohith047/hackathon-starter/pull/13), [#14](https://github.com/lohith047/hackathon-starter/pull/14),
  [#15](https://github.com/lohith047/hackathon-starter/pull/15)); ready for review #16, #17; test day #2–#8.
- **SonarCloud:** the target [`lohith047_hackathon-starter`](https://sonarcloud.io/project/overview?id=lohith047_hackathon-starter)
  and Night Crew itself [`lohith047_night-crew`](https://sonarcloud.io/project/overview?id=lohith047_night-crew).
- **Memory across nights:** [`runs/memory/night-crew-memory.json`](runs/memory/night-crew-memory.json), an Omega
  portable memory bundle (sealed and verified on load) with every task outcome and each night's numbers.
- **Scout eval:** [`evals/scout-dataset.json`](evals/scout-dataset.json) (15 real issues, hand-labelled) and
  [`evals/scout-eval-result.json`](evals/scout-eval-result.json). Last run on Claude Haiku 5.5:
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
    one-line lesson for the rule (seen on the official night as `MEMORY_LESSON`); the Reporter's "compared with last
    night" table comes from memory and state. `FileMemoryStore` was the first choice, but every write takes a symlink
    lock, which Windows refuses (`EPERM`) without Developer Mode, so the store is saved through the bundle API.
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
  Tirion was also the coding agent that built Night Crew.
- **SonarQube Cloud**: `api/issues/search` (open issues, and one issue by key after a merge),
  `api/project_pull_requests/list` (PR analysis of the exact commit), `api/qualitygates/project_status?pullRequest=`
  (the gate and its failing conditions), `api/project_branches/list` (master re-analysis). Night Crew's own CI runs
  the tests with c8 coverage and the SonarCloud scan, waiting for the gate (`sonar.qualitygate.wait=true`) so a red
  gate fails the build (Automatic Analysis off, `SONAR_TOKEN` as a repo secret).

## Other AI tools (disclosure)

- **Tirion** built the project: it wrote Night Crew's code, running Claude Opus 5.5 through a Claude plan. During the
  night it also writes the fixes headlessly with Claude Sonnet 5.5.
- **Claude Code (Opus)** was used for planning, review and verification, for editing the demo video (Remotion, with
  synthesized sound effects), and for drafting the submission text. It was not used for writing project code.
- **Claude Haiku 5.5** is the model behind the Omega agents (Scout, Fixer, Verifier, Reporter).

## License

MIT, see [LICENSE](LICENSE).
