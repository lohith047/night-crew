// Fixer: an Omega agent whose tools are the git client and the Tirion client. Every tool reads the
// task's saved state first, so calling it again (after a crash, or by a repetitive model) never redoes
// finished work.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { agent, tool } from "@future-agi/omega-core";
import { backoffMs } from "../clients/tirion.mjs";
import { bump, isSettled } from "../crew/task-handle.mjs";

export const FIXER_INSTRUCTIONS = [
  "You are Fixer. You fix one SonarQube issue in the target repository.",
  "Call prepare_branch, then run_tirion_fix, then commit_fix, once each, in that order.",
  "If your input carries retry instructions from the Verifier, pass them to run_tirion_fix as retryInstructions.",
  "If any tool returns stop: true, stop calling tools.",
  "Finish with one short line saying what happened.",
].join("\n");

export const FIX_RESULT_SCHEMA = {
  type: "object",
  required: ["status", "summary", "filesChanged"],
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["fixed", "needs_human_review"] },
    summary: { type: "string" },
    filesChanged: { type: "array", items: { type: "string" } },
  },
};

export const branchFor = (task) => `night-crew/${task.id.replace(/[^\w.-]/g, "-")}`;
export const commitTrailer = (task) => `Night-Crew-Task: ${task.id}#${task.attempt}`;

export function formatFailingConditions(gate) {
  return (gate?.failing ?? []).map((c) => `- ${c.metric}: actual ${c.actual}, must not be ${c.comparator ?? "beyond"} ${c.threshold}`).join("\n");
}

export function buildFixPrompt(task, { retryInstructions, lessons } = {}) {
  const { issue } = task;
  const lines = [
    "Fix exactly one SonarQube issue in this repository.",
    "",
    `Rule: ${issue.rule}`,
    `File: ${issue.file}${issue.line ? ` (line ${issue.line})` : ""}`,
    `Message: ${issue.message}`,
    "",
    "Constraints:",
    `- Edit only ${issue.file}. Make the smallest change that resolves the issue without changing behaviour.`,
    "- Do not run commands, tests, installs or git. Do not create or delete files.",
    "- If the fix is unsafe, unclear or needs other files, change nothing and answer needs_human_review.",
  ];
  if (lessons) lines.push("", lessons);
  if (task.attempt > 1) {
    lines.push("", `This is retry attempt ${task.attempt}. The previous fix is already committed on this branch; SonarCloud's quality gate failed on it:`);
    const exact = formatFailingConditions(task.gate);
    if (exact) lines.push(exact);
    if (retryInstructions) lines.push("", `Verifier's instructions: ${retryInstructions}`);
  }
  lines.push(
    "",
    "Finish with ONLY one JSON object and nothing else, matching this schema:",
    JSON.stringify(FIX_RESULT_SCHEMA),
    'Example: {"status":"fixed","summary":"Used Number.parseInt instead of parseInt.","filesChanged":["app.js"]}'
  );
  return `${lines.join("\n")}\n`;
}

// Slack after the plan says it resets, so the first call after the pause is not refused again.
export const PLAN_RESET_BUFFER_MS = 2 * 60_000;

// Records a Claude-plan limit night-wide: tonight's Tirion work stops until `until`. When that is past
// the night window, every task that has not finished is deferred. Logs USAGE_LIMIT with the reset time.
export function recordPlanLimit(ctx, limit, taskId) {
  const untilMs = Date.parse(limit.resetsAt) + PLAN_RESET_BUFFER_MS;
  const until = new Date(untilMs).toISOString();
  const deferred = untilMs > ctx.windowEnd.getTime();
  const reason = deferred
    ? `Claude plan ${limit.kind} limit resets at ${limit.resetsAt}, after the night window (${ctx.windowEnd.toISOString()})`
    : `paused for the Claude plan ${limit.kind} limit until ${until}`;
  ctx.store.update((s) => {
    s.claudePause = deferred ? null : { kind: limit.kind, resetsAt: limit.resetsAt, until, taskId };
    s.claudePauses = [...(s.claudePauses ?? []), { kind: limit.kind, at: ctx.now().toISOString(), resetsAt: limit.resetsAt, until, taskId, deferred }];
    bump(s, "usageLimits");
    if (deferred) {
      for (const t of s.tasks) {
        if (t.id !== taskId && ["queued", "blocked", "paused"].includes(t.status)) {
          t.status = "deferred";
          t.reason = reason;
        }
      }
    }
  });
  ctx.logger.log({
    agent: "fixer",
    task: taskId,
    event: "USAGE_LIMIT",
    msg: `Claude plan ${limit.kind} limit reached; resets at ${limit.resetsAt}${limit.resetsInSeconds === null ? "" : ` (in ${limit.resetsInSeconds}s)`}; ${deferred ? "after the night window: remaining tasks deferred" : `Tirion work paused until ${until}, patrol continues`}`,
  });
  return { until, deferred, reason };
}

export function createFixerTools(ctx, handle) {
  const { git, tirion } = ctx.clients;
  const base = ctx.config.github.baseBranch;
  const stop = (reason) => ({ stop: true, reason });

  async function ensureOnBranch(branch) {
    if ((await git.currentBranch()) !== branch) await git.checkoutBranch(branch, `origin/${base}`);
  }

  async function stopForReview(reason, { reset = true } = {}) {
    const task = handle.get();
    if (reset && task.branch) await git.resetHard("HEAD");
    handle.finish("fixer", "needs_human_review", reason);
    return stop(reason);
  }

  const prepareBranch = tool({
    name: "prepare_branch",
    description: "Create or reuse the task branch from the latest base branch and check it out.",
    inputSchema: {},
    execute: async () => {
      let task = handle.get();
      if (isSettled(task)) return stop(`task already ${task.status}`);
      // A red gate on attempt 1 is what the Verifier hands back: this call starts attempt 2.
      if (task.attempt === 1 && task.gate?.status === "ERROR" && task.commitSha) {
        handle.update((t, s) => {
          t.attempt = 2;
          t.fix = null;
          bump(s, "retries");
        });
        handle.log("fixer", "RETRY", "attempt 2 after a red quality gate");
        task = handle.get();
      }
      const branch = task.branch ?? branchFor(task);
      const pendingFix = task.fix?.attempt === task.attempt && task.fix.fixedAt && !task.fix.commitSha;
      await git.fetch(base);
      if ((await git.currentBranch()) !== branch) {
        if (pendingFix) {
          // Never throw away a finished but uncommitted fix; switching keeps working-tree changes.
          await git.checkoutBranch(branch, `origin/${base}`);
        } else {
          await git.resetHard("HEAD");
          await git.checkoutBranch(branch, `origin/${base}`);
        }
      }
      if (task.stepName === "queued" || (task.attempt > 1 && task.stepName === "gate_checked")) {
        const baseSha = await git.headSha(`origin/${base}`);
        handle.step("fixer", "branch_ready", `${branch} from origin/${base}`, { branch, baseSha: task.baseSha ?? baseSha, status: "in_progress" });
      }
      return { branch, attempt: task.attempt };
    },
  });

  const runTirionFix = tool({
    name: "run_tirion_fix",
    description: "Ask Tirion (headless) to fix the issue in the task's file, then check the change.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { retryInstructions: { type: "string", description: "The Verifier's retry instructions, on attempt 2." } },
    },
    execute: async ({ retryInstructions } = {}) => {
      let task = handle.get();
      if (isSettled(task)) return stop(`task already ${task.status}`);
      if (!task.branch) return { error: "call prepare_branch first" };
      await ensureOnBranch(task.branch);
      if (task.fix?.attempt === task.attempt && task.fix.fixedAt) {
        const still = task.fix.commitSha || (await git.changedFiles()).includes(task.issue.file);
        if (still) return { cached: true, status: "fixed", summary: task.fix.summary, files: task.fix.files };
      }
      if (task.fix?.attempt === task.attempt && task.fix.startedAt && !task.fix.fixedAt) {
        handle.log("fixer", "RESUMED", "interrupted Tirion run: reset --hard + clean -fd in the target clone before rerunning");
      }
      // Start from the branch's last commit, always: a rerun must not build on a half-applied edit.
      await git.resetHard("HEAD");
      handle.update((t) => {
        t.fix = { attempt: t.attempt, startedAt: handle.at() };
        t.status = "in_progress";
        if (retryInstructions) t.retryInstructions = retryInstructions;
      });
      task = handle.get();

      const dir = resolve(ctx.paths.tasksDir, task.id.replace(/[^\w.-]/g, "_"));
      mkdirSync(dir, { recursive: true });
      const promptFile = join(dir, `prompt-${task.attempt}.md`);
      const schemaFile = join(dir, "fix-result.schema.json");
      const lessons = await ctx.memory?.lessonFor(task.issue.rule).catch(() => null);
      if (lessons) handle.log("fixer", "MEMORY_LESSON", lessons);
      writeFileSync(promptFile, buildFixPrompt(task, { retryInstructions: task.retryInstructions, lessons }));
      writeFileSync(schemaFile, JSON.stringify(FIX_RESULT_SCHEMA));
      const files = {
        cwd: git.dir,
        promptFile,
        // No --output-schema: the claude_code route refuses it. The prompt asks for this JSON instead,
        // and the answer is checked against the same fields below.
        jsonAnswer: true,
        resultFile: join(dir, `tirion-result-${task.attempt}.json`),
        answerFile: join(dir, `tirion-answer-${task.attempt}.md`),
      };

      let run;
      let interruptedOnce = false;
      for (;;) {
        handle.update((t, s) => {
          t.tirionRuns = (t.tirionRuns ?? 0) + 1;
          bump(s, "tirionRuns");
        });
        handle.log("fixer", "TIRION_START", `attempt ${task.attempt}`);
        run = await tirion.run(files);
        handle.log("fixer", "TIRION_DONE", `exit ${run.exitCode} -> ${run.action} (${run.kind})${run.servedModel ? ` model=${run.servedModel}` : ""}`);
        if (run.action === "pause" && run.limit?.resetsAt) {
          // Claude-plan limit: no sleeping in here. The task is parked until the reset and the night loop
          // keeps patrolling, then restarts it; past the night window, the rest of tonight's fixes defer.
          await git.resetHard("HEAD");
          const pause = recordPlanLimit(ctx, run.limit, task.id);
          handle.update((t) => {
            t.fix = null;
            if (pause.deferred) {
              t.status = "deferred";
              t.reason = pause.reason;
            } else {
              t.status = "paused";
              t.pausedUntil = pause.until;
              t.reason = pause.reason;
            }
          });
          return stop(pause.reason);
        }
        if (run.action === "pause") {
          const count = (handle.get().pauseCount ?? 0) + 1;
          const wait = backoffMs(count - 1);
          if (ctx.now().getTime() + wait > ctx.windowEnd.getTime()) {
            await git.resetHard("HEAD");
            handle.finish("fixer", "deferred", `Tirion ${run.kind}; night window ends before the next retry`);
            return stop("deferred: usage limit outlasts the night window");
          }
          handle.update((t) => {
            t.pauseCount = count;
            t.status = "paused";
          });
          handle.log("fixer", "PAUSED", `${run.kind}; backing off ${Math.round(wait / 1000)}s (pause ${count})`);
          await ctx.sleep(wait);
          handle.update((t) => {
            t.status = "in_progress";
          });
          await git.resetHard("HEAD");
          continue;
        }
        if (run.action === "rerun" && !interruptedOnce) {
          interruptedOnce = true;
          await git.resetHard("HEAD");
          continue;
        }
        break;
      }

      if (run.action === "abort") {
        await git.resetHard("HEAD");
        const reason = `Tirion invocation error (exit ${run.exitCode}): a Night Crew bug, not the issue${run.error ? ` (${String(run.error).slice(0, 200)})` : ""}`;
        handle.finish("fixer", "failed", reason);
        return stop(reason);
      }
      if (run.action !== "continue") return stopForReview(`Tirion ${run.kind} (exit ${run.exitCode})${run.error ? `: ${String(run.error).slice(0, 200)}` : ""}`);
      const answer = run.answer && typeof run.answer === "object" && ["fixed", "needs_human_review"].includes(run.answer.status) ? run.answer : null;
      if (!answer) return stopForReview("Tirion gave no answer matching the result schema");
      if (answer.status !== "fixed") return stopForReview(`Tirion: ${answer.summary || "needs human review"}`);
      const changed = await git.changedFiles();
      if (changed.length === 0) return stopForReview("Tirion reported a fix but changed no file");
      const extra = changed.filter((f) => f !== task.issue.file);
      if (extra.length) return stopForReview(`diff not limited to ${task.issue.file}: also ${extra.join(", ")}`);
      handle.update((t) => {
        t.fix = { ...t.fix, fixedAt: handle.at(), files: changed, summary: answer.summary };
        t.tirion = { exitCode: run.exitCode, kind: run.kind, sessionId: run.sessionId, servedModel: run.servedModel, resultFile: files.resultFile };
      });
      handle.step("fixer", "fixed", answer.summary);
      return { status: "fixed", summary: answer.summary, files: changed };
    },
  });

  const commitFix = tool({
    name: "commit_fix",
    description: "Commit the fix on the task branch. The repository's pre-commit hook (lint + tests) runs.",
    inputSchema: {},
    execute: async () => {
      const task = handle.get();
      if (isSettled(task)) return stop(`task already ${task.status}`);
      if (!(task.fix?.attempt === task.attempt && task.fix.fixedAt)) return { error: "call run_tirion_fix first" };
      if (task.fix.commitSha) return { cached: true, commitSha: task.fix.commitSha };
      await ensureOnBranch(task.branch);
      const trailer = commitTrailer(task);
      let sha;
      if ((await git.lastCommitMessage()).includes(trailer)) {
        sha = await git.headSha();
        handle.log("fixer", "RESUMED", "commit already made before the interruption; recording it");
      } else {
        const message = `fix(sonar): ${task.issue.rule} in ${task.issue.file}\n\n${task.fix.summary ?? ""}\n\nSonar-Issue: ${task.issue.key}\n${trailer}\n`;
        try {
          sha = await git.commit({ message, files: [task.issue.file] });
        } catch (err) {
          return stopForReview(`pre-commit hook or commit failed: ${String(err.message).slice(-300)}`);
        }
      }
      const touched = await git.diffNames(task.baseSha ?? `origin/${ctx.config.github.baseBranch}`);
      const extra = touched.filter((f) => f !== task.issue.file);
      if (extra.length) return stopForReview(`branch diff not limited to ${task.issue.file}: also ${extra.join(", ")}`, { reset: false });
      handle.step("fixer", "tests_passed", "pre-commit hook (lint-staged + npm test) passed");
      handle.update((t) => {
        t.fix = { ...t.fix, commitSha: sha };
      });
      // The commit exists only because the pre-commit hook (which runs npm test) passed on it.
      handle.step("fixer", "committed", sha.slice(0, 12), { commitSha: sha, testedSha: sha });
      return { commitSha: sha };
    },
  });

  return { prepareBranch, runTirionFix, commitFix };
}

export function fixerAgent(ctx, tools) {
  return agent({
    id: "fixer",
    name: "Fixer",
    instructions: FIXER_INSTRUCTIONS,
    model: ctx.modelIds.fixer,
    tools: [tools.prepareBranch, tools.runTirionFix, tools.commitFix],
  });
}
