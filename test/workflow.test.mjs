import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runTask, taskWorkflow, finalizeTask } from "../src/crew/workflow.mjs";
import { createTaskHandle } from "../src/crew/task-handle.mjs";
import { FILE, GATES, logLines, makeCtx, queueTask } from "./helpers/crew.mjs";

test("green gate: branch, Tirion, commit, push, draft PR, gate, ready", async () => {
  const { ctx, git } = makeCtx();
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "ready", JSON.stringify(result));
  const task = ctx.store.load().tasks[0];
  assert.deepEqual(task.history.map((h) => h.name), ["queued", "branch_ready", "fixed", "tests_passed", "committed", "pushed", "pr_opened", "analysis_done", "gate_checked", "finished"]);
  assert.equal(task.step, 10);
  assert.equal(task.branch, "night-crew/AZ1");
  assert.equal(task.pr.number, 100);
  assert.equal(task.pr.draft, false);
  assert.equal(task.gate.status, "OK");
  assert.equal(ctx.clients.github.readied[0], 100);
  assert.equal(git.remote["night-crew/AZ1"], task.commitSha);
  assert.match(git.messages[task.commitSha], /Night-Crew-Task: AZ1#1/);
  assert.equal(ctx.store.load().openPrByFile[FILE], 100);
  const usage = ctx.store.load().usage.calls;
  assert.ok(usage.some((c) => c.agent === "fixer" && c.task === "AZ1"));
  assert.ok(usage.some((c) => c.agent === "verifier" && c.task === "AZ1"));
  assert.ok(task.checkpoint.checkpoint.phase);
  const log = logLines(ctx).join("\n");
  for (const re of [/event=TASK_START/, /event=STEP_DONE msg="branch_ready/, /event=TIRION_DONE/, /event=STEP_DONE msg="committed/, /event=STEP_DONE msg="pr_opened/, /event=TASK_READY/, /event=WORKFLOW_STEP msg="finalize finished"/]) {
    assert.match(log, re);
  }
  // Running it again is a no-op.
  assert.equal((await runTask(ctx, "AZ1")).skipped, true);
});

test("red gate hands off to Fixer with the exact failing conditions, then green", async () => {
  const { ctx, git } = makeCtx({ gates: [GATES.RED, GATES.GREEN] });
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "ready", JSON.stringify(result));
  const task = ctx.store.load().tasks[0];
  assert.equal(task.attempt, 2);
  assert.equal(ctx.clients.tirion.runs, 2);
  const retryPrompt = readFileSync(ctx.clients.tirion.prompts[1], "utf8");
  assert.match(retryPrompt, /retry attempt 2/);
  assert.match(retryPrompt, /new_reliability_rating: actual 3, must not be GT 1/);
  assert.match(retryPrompt, /Verifier's instructions: gate red/);
  assert.equal(ctx.clients.github.prs.length, 1, "the same PR is reused");
  assert.equal(git.remote["night-crew/AZ1"], task.commitSha);
  assert.match(logLines(ctx).join("\n"), /event=RETRY/);
  const steps = task.history.map((h) => `${h.name}#${h.attempt}`);
  assert.ok(steps.includes("gate_checked#1") && steps.includes("committed#2") && steps.includes("gate_checked#2"));
});

test("red gate twice: needs_human_review with the reason commented once on the PR", async () => {
  const { ctx } = makeCtx({ gates: [GATES.RED, GATES.RED] });
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "needs_human_review");
  assert.match(result.reason, /still red/);
  const { comments, readied } = ctx.clients.github;
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /new_reliability_rating/);
  assert.equal(readied.length, 0);
  assert.equal(ctx.store.load().tasks[0].stepName, "finished");
});

test("usage limit pauses with backoff instead of failing", async () => {
  const { ctx } = makeCtx({ tirionOutcomes: [{ exitCode: 1, action: "pause", kind: "usage_limit", edit: [] }, { action: "continue" }] });
  queueTask(ctx);
  assert.equal((await runTask(ctx, "AZ1")).status, "ready");
  assert.deepEqual(ctx.sleeps.slice(0, 1), [60_000]);
  assert.equal(ctx.store.load().tasks[0].pauseCount, 1);
  assert.match(logLines(ctx).join("\n"), /event=PAUSED msg="usage_limit; backing off 60s/);
});

test("usage limit past the night window defers the task", async () => {
  const { ctx } = makeCtx({ tirionOutcomes: [{ exitCode: 75, action: "pause", kind: "connection_lost", edit: [] }], windowEnd: new Date("2026-12-19T02:00:30.000Z") });
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "deferred");
  assert.equal(ctx.clients.github.prs.length, 0);
});

const stopCases = [
  ["diff outside the issue's file", { action: "continue", edit: [FILE, "app.js"] }, /diff not limited to controllers\/api.js: also app.js/],
  ["no change", { action: "continue", edit: [] }, /changed no file/],
  ["Tirion declines", { action: "continue", edit: [], answer: { status: "needs_human_review", summary: "needs a design call", filesChanged: [] } }, /Tirion: needs a design call/],
  ["no schema answer", { action: "continue", answer: null }, /no answer matching/],
  ["answer with an unknown status", { action: "continue", answer: { status: "done", summary: "x", filesChanged: [] } }, /no answer matching/],
  ["Tirion fails", { exitCode: 1, action: "needs_human_review", kind: "failed" }, /Tirion failed \(exit 1\)/],
  ["Tirion interrupted twice", { exitCode: 143, action: "rerun", kind: "interrupted" }, /Tirion interrupted/],
];
for (const [name, outcome, re] of stopCases) {
  test(`stops for human review: ${name}`, async () => {
    const { ctx, git } = makeCtx({ tirionOutcomes: [outcome] });
    queueTask(ctx);
    const result = await runTask(ctx, "AZ1");
    assert.equal(result.status, "needs_human_review");
    assert.match(result.reason, re);
    assert.equal(ctx.clients.github.prs.length, 0, "nothing is pushed or opened");
    assert.deepEqual(git.changed, [], "the clone is reset");
  });
}

test("a Tirion invocation error marks the task failed, not the issue", async () => {
  const { ctx } = makeCtx({ tirionOutcomes: [{ exitCode: 2, action: "abort", kind: "invocation_error" }] });
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "failed");
  assert.match(result.reason, /Night Crew bug/);
});

test("a failing pre-commit hook stops for review", async () => {
  const { ctx, git } = makeCtx();
  git.commitFails = "husky - pre-commit script failed (code 1)";
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "needs_human_review");
  assert.match(result.reason, /pre-commit hook or commit failed/);
});

test("no SonarCloud analysis in time: needs_human_review", async () => {
  const { ctx } = makeCtx({ analyzed: false });
  queueTask(ctx);
  const result = await runTask(ctx, "AZ1", { verifierOptions: { pollMs: 1, gateTimeoutMs: 0 } });
  assert.equal(result.status, "needs_human_review");
  assert.match(result.reason, /did not analyse/);
  assert.match(logLines(ctx).join("\n"), /event=GATE_TIMEOUT/);
});

test("finalize settles from state when the agents stop early", async () => {
  const { ctx } = makeCtx();
  queueTask(ctx, { stepName: "gate_checked", step: 9, status: "in_progress", branch: "night-crew/AZ1", commitSha: "abc", pr: { number: 7, url: "u", draft: true }, gate: { status: "OK", commitSha: "abc", failing: [] } });
  ctx.clients.github.prs.push({ number: 7, headRefName: "night-crew/AZ1", isDraft: true });
  const handle = createTaskHandle(ctx, "AZ1");
  assert.equal((await finalizeTask(ctx, handle)).status, "ready");
  assert.deepEqual(ctx.clients.github.readied, [7]);

  const red = makeCtx();
  queueTask(red.ctx, { stepName: "gate_checked", step: 9, status: "in_progress", commitSha: "abc", pr: { number: 8 }, gate: { status: "ERROR", commitSha: "abc", failing: GATES.RED.failing } });
  const r = await finalizeTask(red.ctx, createTaskHandle(red.ctx, "AZ1"));
  assert.match(r.reason, /did not hand back/);
  assert.equal(red.ctx.clients.github.comments.length, 1);

  const early = makeCtx();
  queueTask(early.ctx, { stepName: "fixed", step: 3, status: "in_progress" });
  assert.match((await finalizeTask(early.ctx, createTaskHandle(early.ctx, "AZ1"))).reason, /ended at step fixed/);
});

test("agent allowlists: Fixer has git/Tirion tools, Verifier has gh/Sonar tools and the handoff", () => {
  const { ctx } = makeCtx();
  queueTask(ctx);
  const { agents, workflow } = taskWorkflow(ctx, createTaskHandle(ctx, "AZ1"));
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.deepEqual(byId.fixer.tools, ["prepare_branch", "run_tirion_fix", "commit_fix"]);
  assert.deepEqual(byId.verifier.tools, ["push_branch", "open_draft_pr", "wait_for_gate", "mark_ready"]);
  assert.deepEqual(byId.verifier.handoffs, ["fixer"]);
  assert.ok(byId["verifier-final"].tools.includes("give_up"));
  assert.equal(workflow.nodes.find((n) => n.id === "verify_1").handoffs, "route");
});
