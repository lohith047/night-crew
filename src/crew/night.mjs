// One night: find or start the night's state, scout, run every runnable task, then patrol until the
// night window closes, then record the end counts. Safe to restart at any point; finished work is
// read from state, not redone.
import { readdirSync } from "node:fs";
import { baselineFrom, runScout } from "../agents/scout.mjs";
import { nightIdFor } from "../state/log.mjs";
import { createNightState } from "../state/schema.mjs";
import { formatNumbers, nightNumbers } from "./metrics.mjs";
import { patrolOnce } from "./patrol.mjs";
import { bump, createTaskHandle } from "./task-handle.mjs";
import { runTask } from "./workflow.mjs";

export const PATROL_POLL_MS = 60_000;
const RUNNABLE = new Set(["queued", "blocked", "in_progress", "paused"]);

// The newest night whose phase is not done, else a new night id for `now`.
export function pickNightId(stateDir, now, readState) {
  let files = [];
  try {
    files = readdirSync(stateDir).filter((f) => /^night-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch {
    files = [];
  }
  for (const file of files.reverse()) {
    const id = file.slice(6, 16);
    const state = readState(id);
    if (state && state.phase !== "done" && state.phase !== "reporting") return { nightId: id, resumed: true };
  }
  return { nightId: nightIdFor(now), resumed: false };
}

// Starts, resumes or reopens the night's state. Returns false when the night is already over.
function openNight(ctx, log) {
  const state = ctx.store.load();
  const end = ctx.windowEnd.toISOString();
  if (!state) {
    const { github, sonar } = ctx.config;
    ctx.store.save({
      ...createNightState({
        nightId: ctx.nightId,
        startedAt: ctx.now().toISOString(),
        target: { repo: github.targetRepo, sonarProject: sonar.projectKey, baseBranch: github.baseBranch },
      }),
      windowEnd: end,
    });
    log("NIGHT_START", `target=${github.targetRepo} base=${github.baseBranch} window_end=${end}`);
    return true;
  }
  if (state.phase === "reporting" || state.phase === "done") {
    // A later window on the same date (a second run today) reopens the night; a restart after the
    // window closed does not.
    const later = !state.windowEnd || ctx.windowEnd > new Date(state.windowEnd);
    if (ctx.now() >= ctx.windowEnd || !later) return false;
    ctx.store.update((s) => {
      s.phase = "fixing";
      s.windowEnd = end;
      delete s.endedAt;
    });
    log("NIGHT_REOPENED", `night ${state.nightId} reopened until ${end}`);
    return true;
  }
  // A worker restarted mid-night keeps the night's window unless the supervisor passed one.
  if (state.windowEnd && !ctx.windowEndFixed) ctx.windowEnd = new Date(state.windowEnd);
  ctx.store.update((s) => {
    s.windowEnd = ctx.windowEnd.toISOString();
    bump(s, "workerResumes");
  });
  log("RESUMED", `night ${state.nightId} in phase ${state.phase}; window ends ${ctx.windowEnd.toISOString()}`);
  return true;
}

// Runs every runnable task once. A task whose file already has another open Night Crew PR waits as
// `blocked` and is picked up when that PR merges. Returns true when a task ran.
export async function runRunnableTasks(ctx, { verifierOptions } = {}) {
  const log = (event, msg) => ctx.logger.log({ agent: "crew", event, msg });
  let ran = false;
  for (const { id } of ctx.store.load().tasks) {
    const handle = createTaskHandle(ctx, id);
    const task = handle.get();
    if (!RUNNABLE.has(task.status)) continue;
    const busy = ctx.store.load().openPrByFile[task.issue.file];
    if (busy && busy !== task.pr?.number) {
      if (task.status !== "blocked") {
        handle.update((t) => {
          t.status = "blocked";
          t.reason = `waiting for PR #${busy} on ${task.issue.file}`;
        });
        handle.log("crew", "BLOCKED", `PR #${busy} is already open on ${task.issue.file}`);
      }
      continue;
    }
    // Tasks that have not started wait for the next night once the window closes.
    const notStarted = task.status === "queued" || task.status === "blocked";
    if (notStarted && ctx.now() >= ctx.windowEnd) continue;
    if (task.status === "blocked") {
      handle.update((t) => {
        t.status = "queued";
        t.reason = null;
      });
      handle.log("crew", "UNBLOCKED", `${task.issue.file} is free again`);
    }
    const result = await runTask(ctx, id, { verifierOptions });
    log("TASK_RESULT", `${id} ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
    ran = true;
  }
  return ran;
}

async function wrapUp(ctx, log) {
  ctx.store.update((s) => {
    for (const t of s.tasks) {
      if (t.status === "queued" || t.status === "blocked") {
        t.reason = t.status === "blocked" ? `night window closed while ${t.reason}` : "night window closed before this task ran";
        t.status = "deferred";
      }
    }
  });
  try {
    const open = await ctx.clients.sonar.listOpenIssues();
    ctx.store.update((s) => {
      s.endCounts = baselineFrom(open, ctx.now().toISOString());
    });
  } catch (err) {
    log("END_COUNTS_FAILED", String(err.message).slice(0, 200));
  }
  ctx.store.update((s) => {
    s.endedAt = ctx.now().toISOString();
    s.phase = "reporting";
  });
  const n = nightNumbers(ctx.store.load(), { chaosKills: ctx.chaosKills?.() ?? [] });
  log("NIGHT_END", `open issues ${n.baseline?.total ?? "?"} -> ${n.endCounts?.total ?? "?"}; merged=${n.prs.merged} verified_fixed=${n.verifiedFixed} cost_usd=${n.tokens.costUsd.toFixed(4)}`);
  log("PHASE", "reporting");
}

export async function runNight(ctx, { tiers = ["T1", "T2", "T3"], limit = Infinity, verifierOptions, pollMs = ctx.patrolPollMs ?? PATROL_POLL_MS } = {}) {
  const log = (event, msg) => ctx.logger.log({ agent: "crew", event, msg });
  if (!openNight(ctx, log)) return ctx.store.load();

  await ctx.clients.github.assertTarget({ baseBranch: ctx.config.github.baseBranch });

  if (ctx.store.load().phase === "scouting") {
    ctx.store.update((s) => {
      s.patrol = { ...s.patrol, lastScoutAt: ctx.now().toISOString() };
    });
    const scout = await runScout(ctx, { tiers, limit });
    log("PHASE", `fixing (${scout.queued} queued)`);
  }

  for (;;) {
    const ran = await runRunnableTasks(ctx, { verifierOptions });
    if (ctx.now() >= ctx.windowEnd) break;
    const acted = await patrolOnce(ctx, { tiers, limit });
    if (ran || acted) continue;
    if (ctx.store.load().phase !== "patrolling") {
      ctx.store.update((s) => {
        s.phase = "patrolling";
      });
      log("PHASE", "patrolling (queue empty or blocked)");
    }
    await ctx.sleep(Math.max(0, Math.min(pollMs, ctx.windowEnd - ctx.now())));
    if (ctx.now() >= ctx.windowEnd) break;
  }

  await wrapUp(ctx, log);
  return ctx.store.load();
}

// The current night, task, step and attempt, plus the night's numbers, for `status`.
export function describeState(state, { chaosKills = [] } = {}) {
  if (!state) return "no night in progress";
  const lines = [`night ${state.nightId} phase=${state.phase} tasks=${state.tasks.length} updated=${state.updatedAt}`];
  const current = state.tasks.find((t) => ["in_progress", "paused"].includes(t.status));
  if (current) lines.push(`  current: ${current.id} step=${current.step}/${current.stepName} attempt=${current.attempt}`);
  for (const t of state.tasks) {
    lines.push(`  ${t.id} ${t.tier} step=${t.step}/${t.stepName} attempt=${t.attempt} status=${t.status}${t.pr ? ` pr=#${t.pr.number}` : ""}${t.reason ? ` reason="${t.reason}"` : ""}`);
  }
  const usage = state.usage?.calls ?? [];
  if (usage.length) {
    const sum = (k) => usage.reduce((n, c) => n + c[k], 0);
    lines.push(`  agent model calls=${usage.length} input_tokens=${sum("inputTokens")} output_tokens=${sum("outputTokens")}`);
  }
  lines.push(formatNumbers(nightNumbers(state, { chaosKills })));
  return lines.join("\n");
}
