// One night: find or start the night's state, scout once, then run every unfinished task until the
// night window closes. Safe to restart at any point; finished work is read from state, not redone.
import { readdirSync } from "node:fs";
import { runScout } from "../agents/scout.mjs";
import { nightIdFor } from "../state/log.mjs";
import { createNightState } from "../state/schema.mjs";
import { createTaskHandle, isTerminal } from "./task-handle.mjs";
import { runTask } from "./workflow.mjs";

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

export async function runNight(ctx, { tiers = ["T1", "T2", "T3"], limit = Infinity, verifierOptions } = {}) {
  const log = (event, msg) => ctx.logger.log({ agent: "crew", event, msg });
  let state = ctx.store.load();
  if (!state) {
    const { github, sonar } = ctx.config;
    state = ctx.store.save(
      createNightState({
        nightId: ctx.nightId,
        startedAt: ctx.now().toISOString(),
        target: { repo: github.targetRepo, sonarProject: sonar.projectKey, baseBranch: github.baseBranch },
      })
    );
    log("NIGHT_START", `target=${github.targetRepo} base=${github.baseBranch} window_end=${ctx.windowEnd.toISOString()}`);
  } else {
    log("RESUMED", `night ${state.nightId} in phase ${state.phase}`);
  }

  await ctx.clients.github.assertTarget({ baseBranch: ctx.config.github.baseBranch });

  if (state.phase === "scouting") {
    const scout = await runScout(ctx, { tiers, limit });
    log("PHASE", `fixing (${scout.queued} queued)`);
  }

  for (const task of ctx.store.load().tasks) {
    if (isTerminal(task) && task.stepName === "finished") continue;
    const handle = createTaskHandle(ctx, task.id);
    if (ctx.now() >= ctx.windowEnd && !isTerminal(task)) {
      handle.finish("crew", "deferred", "night window closed before this task ran");
      continue;
    }
    const busy = ctx.store.load().openPrByFile[task.issue.file];
    if (busy && busy !== task.pr?.number && !task.pr) {
      handle.finish("crew", "deferred", `PR #${busy} is already open on ${task.issue.file}`);
      continue;
    }
    const result = await runTask(ctx, task.id, { verifierOptions });
    log("TASK_RESULT", `${task.id} ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
  }

  ctx.store.update((s) => {
    s.phase = "reporting";
  });
  log("PHASE", "reporting");
  return ctx.store.load();
}

// One line per task for `status`.
export function describeState(state) {
  if (!state) return "no night in progress";
  const lines = [`night ${state.nightId} phase=${state.phase} tasks=${state.tasks.length} updated=${state.updatedAt}`];
  for (const t of state.tasks) {
    lines.push(`  ${t.id} ${t.tier} step=${t.step}/${t.stepName} attempt=${t.attempt} status=${t.status}${t.pr ? ` pr=#${t.pr.number}` : ""}${t.reason ? ` reason="${t.reason}"` : ""}`);
  }
  const usage = state.usage?.calls ?? [];
  if (usage.length) {
    const sum = (k) => usage.reduce((n, c) => n + c[k], 0);
    lines.push(`  agent model calls=${usage.length} input_tokens=${sum("inputTokens")} output_tokens=${sum("outputTokens")}`);
  }
  return lines.join("\n");
}
