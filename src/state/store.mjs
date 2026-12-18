// Crash-safe JSON state: every save is validated, written to a temp file, then renamed into place,
// so a kill mid-write leaves the previous state whole (the pattern from Omega cookbook 39).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STEP_NAMES, StateValidationError, validateState } from "./schema.mjs";

export function statePathFor(dir, nightId) {
  return join(dir, `night-${nightId}.json`);
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function createStateStore({ dir, nightId, now = () => new Date() }) {
  const file = statePathFor(dir, nightId);

  function load() {
    if (!existsSync(file)) return null;
    let state;
    try {
      state = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new StateValidationError(`state file ${file} is not valid JSON`, [err.message]);
    }
    const errors = validateState(state);
    if (errors.length) throw new StateValidationError(`state file ${file} fails the schema`, errors);
    return state;
  }

  function save(state) {
    const next = { ...state, updatedAt: now().toISOString() };
    const errors = validateState(next);
    if (errors.length) throw new StateValidationError("refusing to save invalid state", errors);
    mkdirSync(dir, { recursive: true });
    writeJsonAtomic(file, next);
    return next;
  }

  function update(mutator) {
    const current = load();
    if (current === null) throw new Error(`no state to update at ${file}`);
    const draft = structuredClone(current);
    mutator(draft);
    return save(draft);
  }

  return { file, load, save, update };
}

// Move a task to the named step and append it to the task's history.
export function recordStep(task, name, { at, note } = {}) {
  const index = STEP_NAMES.indexOf(name);
  if (index === -1) throw new Error(`unknown step ${name}`);
  task.step = index + 1;
  task.stepName = name;
  const entry = { step: task.step, name, at, attempt: task.attempt };
  if (note !== undefined) entry.note = note;
  task.history.push(entry);
  return task;
}
