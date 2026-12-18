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

Built so far (steps 1–3 of the plan): project scaffolding, the crash-safe state store, the redacting run log, and
the thin clients for SonarQube Cloud, GitHub (`gh`), git, Tirion and Discord. The agents, the Omega workflow,
the scheduler and the `status` command come next.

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
