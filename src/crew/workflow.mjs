// One Omega workflow per task:
//
//   in -> fix_1 (Fixer) -> verify_1 (Verifier) --handoff--> fix_2 (Fixer) -> verify_2 (Verifier, final) -> finalize -> out
//                                     \------------- no handoff ---------------------------------------/
//
// The runner checkpoints after every superstep; the saver writes the checkpoint into the task's saved
// state before the next step starts. A step killed mid-run is run again on resume, which is safe because
// every tool checks the saved state before acting.
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, agentStep, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge } from "@future-agi/omega-core";
import { createFixerTools, fixerAgent } from "../agents/fixer.mjs";
import { registerAll, traceOptions } from "../agents/scout.mjs";
import { createVerifierTools, giveUpWith, verifierAgents } from "../agents/verifier.mjs";
import { autoMerge } from "./patrol.mjs";
import { bump, createTaskHandle, isSettled, isTerminal } from "./task-handle.mjs";

const AGENT_RETRY = { maxAttempts: 3, backoffMs: 20_000, backoffFactor: 2 };
// An edge condition that never holds: verify_1 reaches fix_2 only through a routed handoff.
const ONLY_BY_HANDOFF = { path: "output.__handoff_only__", exists: true };

// Decides the task's final status from saved state alone; the model never decides counts or outcomes here.
export async function finalizeTask(ctx, handle) {
  const task = handle.get();
  // Parked for a Claude-plan limit: not finished; the night loop restarts it after the reset.
  if (task.status === "paused") return { status: "paused", reason: task.reason ?? null };
  if (!isTerminal(task)) {
    if (task.gate?.status === "OK" && task.gate.commitSha === task.commitSha) {
      const pr = await ctx.clients.github.findPrForBranch(task.branch, { state: "open" });
      if (pr?.isDraft) await ctx.clients.github.markReady(task.pr.number);
      handle.update((t) => {
        t.pr = { ...t.pr, draft: false };
      });
      handle.finish("crew", "ready", `gate green; PR #${task.pr.number} marked ready by finalize (agent did not)`);
    } else if (task.gate?.status === "ERROR") {
      const why = task.attempt >= 2 ? "quality gate red after the retry" : "quality gate red and the Verifier did not hand back to the Fixer";
      await giveUpWith(ctx, handle, why);
    } else if (task.gate?.status === "PENDING") {
      handle.finish("crew", "needs_human_review", "SonarCloud did not analyse the PR in time");
    } else {
      handle.finish("crew", "needs_human_review", `workflow ended at step ${task.stepName} without a result`);
    }
  }
  const done = handle.get();
  if (done.stepName !== "finished") handle.step("crew", "finished", done.status);
  // A ready T1 task merges straight away when auto-merge allows it; patrol retries it otherwise.
  if (done.status === "ready" && done.tier === "T1" && ctx.config.autoMergeTiers?.includes("T1")) {
    try {
      await autoMerge(ctx, handle);
    } catch (err) {
      handle.log("crew", "MERGE_FAILED", String(err.message).slice(0, 300));
    }
  }
  const final = handle.get();
  return { status: final.status, reason: final.reason ?? null };
}

export function taskWorkflow(ctx, handle, verifierOptions) {
  const fixerTools = createFixerTools(ctx, handle);
  const verifierTools = createVerifierTools(ctx, handle, verifierOptions);
  const fixer = fixerAgent(ctx, fixerTools);
  const { first, final } = verifierAgents(ctx, verifierTools);
  const finalize = tool({
    name: "finalize_task",
    description: "Settle the task's final status from saved state.",
    inputSchema: {},
    execute: () => finalizeTask(ctx, handle),
  });
  const brief = (attempt) => `Task ${handle.id}, attempt ${attempt}. Use your tools.`;
  const retry = ctx.agentRetry ?? AGENT_RETRY;
  const { workflow } = defineWorkflow({
    id: "night-crew-task",
    name: "Night Crew task",
    steps: [
      inputStep("in"),
      agentStep("fix_1", fixer, { input: brief(1), retry }),
      agentStep("verify_1", first, { input: brief(1), handoffs: "route", retry }),
      agentStep("fix_2", fixer, { retry }),
      agentStep("verify_2", final, { input: brief(2), retry }),
      toolStep("finalize", finalize, { arguments: {} }),
      outputStep("out"),
    ],
    edges: [
      workflowEdge("in", "fix_1"),
      workflowEdge("fix_1", "verify_1"),
      workflowEdge("verify_1", "fix_2", { condition: ONLY_BY_HANDOFF }),
      workflowEdge("verify_1", "finalize", { kind: "fallback" }),
      workflowEdge("fix_2", "verify_2"),
      workflowEdge("verify_2", "finalize"),
      workflowEdge("finalize", "out"),
    ],
  });
  const tools = [...Object.values(fixerTools), ...Object.values(verifierTools), finalize];
  return { workflow, agents: [fixer.spec, first.spec, final.spec], tools };
}

// Saves each checkpoint into the task's state (atomic), and logs every finished workflow step.
export function checkpointSaver(handle) {
  return (event) => {
    if (event.kind === "workflow.checkpointed") {
      handle.update((t) => {
        t.checkpoint = { workflowRunId: event.workflowRunId, superstep: event.checkpoint.superstep, checkpoint: event.checkpoint };
      });
    } else if (event.kind === "workflow.step.finished" && event.nodeId !== "in" && event.nodeId !== "out") {
      handle.log("crew", "WORKFLOW_STEP", `${event.nodeId} finished`);
    } else if (event.kind === "workflow.step.failed") {
      handle.log("crew", "WORKFLOW_STEP_FAILED", `${event.nodeId}: ${event.error ?? "failed"}`);
    }
  };
}

// Runs (or resumes) one task's workflow to the end.
export async function runTask(ctx, taskId, { verifierOptions } = {}) {
  const handle = createTaskHandle(ctx, taskId);
  const task = handle.get();
  if (isTerminal(task) && task.stepName === "finished") return { status: task.status, skipped: true };
  ctx.currentTaskId = taskId;
  const { workflow, agents, tools } = taskWorkflow(ctx, handle, verifierOptions);
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const runtime = new OmegaRuntime({ tools: registry, providers: registerAll(ctx.providers), ...traceOptions(ctx) });
  const runner = new AgentWorkflowRunner({ runtime, agents, onEvent: checkpointSaver(handle), journal: false });

  let out;
  const saved = task.checkpoint?.checkpoint;
  if (saved && saved.phase !== "finished") {
    handle.update((_t, s) => bump(s, "taskResumes"));
    handle.log("crew", "RESUMED", `from checkpoint superstep ${saved.superstep}; next: ${saved.nextNodeIds.join(", ") || "(none)"}; completed: ${saved.completedNodeIds.join(", ")}`);
    out = await runner.resume(workflow, { input: saved.state.input }, { checkpoint: saved });
  } else {
    handle.log("crew", "TASK_START", `${task.tier} ${task.issue.rule} ${task.issue.file}:${task.issue.line ?? "-"}`);
    out = await runner.run(workflow, { input: { taskId }, metadata: { taskId, night: ctx.nightId } });
  }
  ctx.currentTaskId = null;
  if (out.status !== "succeeded") {
    const failed = out.steps.findLast((s) => s.status === "failed");
    const why = `workflow ${out.status}${failed ? ` at ${failed.nodeId}: ${failed.error ?? "error"}` : ""}`;
    if (!isSettled(handle.get())) handle.finish("crew", "needs_human_review", why);
    handle.log("crew", "WORKFLOW_FAILED", why);
  }
  const final = handle.get();
  return { status: final.status, reason: final.reason ?? null, workflowStatus: out.status };
}
