# night-crew

An [Omega](https://github.com/future-agi/omega) agent team that pays down SonarQube Cloud tech debt overnight on a
target fork (default: `lohith047/hackathon-starter`). Built for the Night Shift hackathon.

| Agent | Job |
|---|---|
| Scout | Reads open issues from the SonarQube Cloud Web API and sorts them into risk tiers (T1 maintainability, T2 single-file reliability, T3 simple single-file security). Everything else is marked *needs human review*. |
| Fixer | Per task: creates a branch from the latest `master`, hands the fix to Tirion headlessly, runs the tests and commits (hooks always run). |
| Verifier | Pushes, opens a draft PR on the fork, waits for SonarCloud's PR analysis and quality gate. Green: ready (T1 can auto-merge). Red: one retry through Fixer, then give up with a reason. |
| Reporter | Writes a morning report (Markdown + Discord) from saved state and the run log. Counts come from state, never from a model. |

## Status

Built: Scout, Fixer and Verifier as Omega agents in a checkpointed per-task workflow, the worker lock,
T1 auto-merge, patrol mode, the supervisor with chaos mode, and the `night` entry point. The Reporter comes next.

## Commands

```sh
node src/index.mjs status      # current night, task, step, attempt, and the night's numbers
node src/index.mjs run         # one worker: scout, fix, verify, merge, then patrol until NIGHT_WINDOW_END
node src/index.mjs supervise   # keeps a worker running until NIGHT_WINDOW_END (CHAOS=on adds random kills)
node src/index.mjs night       # nightly entry point: checks the clone, then supervise
```

`run`, `supervise` and `night` accept `--tiers T1,T2` and `--limit N`.

## How a night runs

- **Worker lock.** `runs/state/worker.lock` holds the worker PID, the PIDs of the processes it started (git,
  Tirion, the fork's `npm test`) and its start time. A second worker exits with `already running` (exit 3).
  If the recorded worker is dead, the new one kills the leftover process tree (`taskkill /T /F`; on Windows a
  killed parent leaves its children running), removes a stale `work/hackathon-starter/.git/index.lock`, and
  resumes from saved state.
- **One PR per file.** A task whose file already has an open Night Crew PR waits as `blocked` and runs once that
  PR merges; new branches always start from the latest `origin/master`.
- **Auto-merge.** With `AUTO_MERGE_TIERS=T1`, a T1 PR is squash-merged (`gh pr merge --squash
  --match-head-commit <sha> --repo <fork>`) only when the gate is green and the fork's tests passed on that
  exact commit and the branch is up to date with master. T2 and T3 PRs are left ready for human review.
- **Patrol mode.** When the queue is empty or blocked, the worker keeps working until the window closes: it
  confirms each merged issue is CLOSED on master after SonarCloud re-analyses it (`VERIFIED_FIXED`), rebases
  ready PRs left behind by merges, re-runs the fork's tests and gate and updates the PR (lease-protected push
  to `night-crew/*` branches only), re-runs Scout every 30 minutes (only new issues reach the model), and logs
  a `HEARTBEAT` every 10 minutes. Each patrol stage is saved, so a killed worker resumes mid-stage.
- **Supervisor.** Restarts the worker within 10 s whenever it exits or crashes, until the window closes, then
  starts one last worker to record the end counts. With `CHAOS=on` it kills the worker's whole tree at a
  random moment every `CHAOS_MIN_MINUTES`–`CHAOS_MAX_MINUTES` (default 45–90) and logs `CHAOS_KILL`; the next
  worker logs `RESUMED`. Worker output goes to `runs/state/worker-output.log`.
- **Numbers.** Saved state records the baseline and end-of-night open issue counts (by type and severity),
  issues verified fixed, PRs opened/ready/merged, gate pass/fail, retries, rebases, chaos kills, resumes, Tirion
  runs, and Haiku tokens with estimated cost (claude-haiku-5-5 at $0.10/MTok input, $0.50/MTok output).
  `status` prints them.

## Running nightly (Windows Task Scheduler)

Not installed by Night Crew; create it yourself. This starts the crew at 23:00 every night and lets it run until
`NIGHT_WINDOW_END` from `.env`:

```bat
schtasks /Create /TN "Night Crew" /SC DAILY /ST 23:00 /RL LIMITED /F ^
  /TR "cmd /c cd /d C:\Users\lohit\Stuff\Night_Shift\night-crew && node src\index.mjs night >> runs\state\scheduler.out 2>&1"
```

Run it under your own account with "Run whether user is logged on or not" (Task Scheduler UI → Properties →
General) so `gh`, `git` and Tirion find your credentials. Remove it with `schtasks /Delete /TN "Night Crew" /F`.
On Linux or macOS the cron equivalent is `0 23 * * * cd /path/to/night-crew && node src/index.mjs night`.

## Requirements

- Node.js ≥ 22.18 (the fork itself wants ≥ 26.15)
- `git`, `gh`, and [Tirion](https://github.com/tirioncode/tirion) on `PATH`
- Only the `@future-agi/omega-*` packages. Never install anything from the `@omega` npm scope: those names belong to unrelated third parties.

## Setup

```sh
npm ci
cp .env.example .env   # then fill it in; .env is gitignored
git clone https://github.com/lohith047/hackathon-starter.git work/hackathon-starter
```

The target clone must live under `work/`, which is gitignored. Night Crew refuses to start if `TARGET_REPO`
is the upstream `sahat/hackathon-starter`, and every `gh` call passes `--repo <TARGET_REPO>`.

## Tests

```sh
npm test        # node:test under c8; fails below 80% line coverage; writes coverage/lcov.info
npm run test:fast
```

## What is committed

`runs/night-shift-YYYY-MM-DD.log` and `runs/reports/` are committed. `runs/state/`, `runs/tasks/` and `work/`
stay local. Every log line passes through a redaction step (known secret values from the environment, plus
token, webhook, bearer and URL-credential shapes) before it is written.

## SonarCloud analysis of this repo

CI (`.github/workflows/ci.yml`) runs the tests with coverage and then the SonarCloud scan. For that to work:

1. Turn off **Automatic Analysis** for `lohith047_night-crew` in SonarCloud (Administration → Analysis Method).
   CI-based and automatic analysis cannot both be on.
2. Add `SONAR_TOKEN` as a repository secret in GitHub.

## License

MIT, see [LICENSE](LICENSE).
