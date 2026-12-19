// Read and change one task in the saved state, and log what happens to it. Every change is a
// synchronous load-mutate-save, so two tool calls in the same process can never interleave a write.
import { recordStep } from "../state/store.mjs";

export const TERMINAL_STATUSES = new Set(["ready", "merged", "deferred", "needs_human_review", "failed"]);

export function isTerminal(task) {
  return TERMINAL_STATUSES.has(task.status);
}

export function createTaskHandle(ctx, taskId) {
  const find = (state) => {
    const task = state?.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`task ${taskId} not found in state`);
    return task;
  };
  const at = () => ctx.now().toISOString();

  function get() {
    return find(ctx.store.load());
  }

  function update(mutator) {
    let result;
    ctx.store.update((state) => {
      result = mutator(find(state), state);
    });
    return result;
  }

  function log(agent, event, msg) {
    const task = get();
    ctx.logger.log({ agent, task: taskId, step: task.step, attempt: task.attempt, event, msg });
  }

  // Records a numbered step (and any extra fields) in one atomic save, then logs it.
  function step(agent, name, note, extra = {}) {
    update((task) => {
      Object.assign(task, extra);
      recordStep(task, name, note === undefined ? { at: at() } : { at: at(), note });
    });
    log(agent, "STEP_DONE", note === undefined ? name : `${name}: ${note}`);
  }

  // Ends the task with a terminal status and a reason; logs it.
  function finish(agent, status, reason) {
    update((task) => {
      task.status = status;
      task.reason = reason ?? null;
    });
    log(agent, status === "ready" ? "TASK_READY" : "TASK_STOPPED", `${status}${reason ? `: ${reason}` : ""}`);
  }

  return { id: taskId, get, update, log, step, finish, at };
}
