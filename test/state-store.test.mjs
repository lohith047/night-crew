import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNightState,
  STEP_NAMES,
  StateValidationError,
  validate,
  validateState,
} from "../src/state/schema.mjs";
import { createStateStore, recordStep, statePathFor } from "../src/state/store.mjs";

const target = { repo: "lohith047/hackathon-starter", sonarProject: "lohith047_hackathon-starter", baseBranch: "master" };
const fixedNow = () => new Date("2026-12-19T02:00:00.000Z");

function freshDir() {
  return mkdtempSync(join(tmpdir(), "night-crew-state-"));
}

function sampleTask(overrides = {}) {
  return {
    id: "AZx1",
    issue: { key: "AZx1", rule: "javascript:S7773", file: "app.js", line: 42, message: "Prefer Number.parseInt" },
    tier: "T1",
    step: 1,
    stepName: "queued",
    attempt: 1,
    status: "queued",
    branch: null,
    history: [{ step: 1, name: "queued", at: "2026-12-19T02:00:00.000Z" }],
    ...overrides,
  };
}

test("validate: reports type, enum, pattern, range, required and unknown-key errors", () => {
  const schema = {
    type: "object",
    required: ["a", "b"],
    additionalProperties: false,
    properties: {
      a: { type: "string", pattern: "^x", minLength: 2 },
      b: { type: "integer", minimum: 1, maximum: 3 },
      c: { enum: ["p", "q"] },
      d: { type: "array", items: { type: "number" } },
      e: { type: "object", additionalProperties: { type: "integer" } },
    },
  };
  assert.deepEqual(validate(schema, { a: "xy", b: 2, c: "p", d: [1, 2.5], e: { k: 1 } }), []);
  const errors = validate(schema, { a: "y", b: 9, c: "z", d: ["s"], e: { k: "no" }, f: 1 });
  const joined = errors.join("\n");
  for (const fragment of ["$.a: does not match", "$.a: shorter than", "$.b: above", "$.c: must be one of", "$.d[0]: expected number", "$.e.k: expected integer", "unexpected property f"]) {
    assert.ok(joined.includes(fragment), `missing "${fragment}" in:\n${joined}`);
  }
  assert.match(validate(schema, { a: "xy" }).join(), /missing required b/);
  assert.match(validate(schema, { a: "xy", b: 0 }).join(), /below minimum/);
  assert.match(validate(schema, null).join(), /expected object, got null/);
});

test("createNightState builds a valid empty night", () => {
  const state = createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target });
  assert.deepEqual(validateState(state), []);
  assert.equal(state.phase, "scouting");
  assert.deepEqual(state.tasks, []);
});

test("schema rejects bad tasks", () => {
  const state = createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target });
  state.tasks.push(sampleTask({ tier: "T9", step: 11, attempt: 3, status: "weird" }));
  const errors = validateState(state).join("\n");
  assert.match(errors, /tier: must be one of/);
  assert.match(errors, /step: above maximum/);
  assert.match(errors, /attempt: above maximum/);
  assert.match(errors, /status: must be one of/);
});

test("schema rejects an upstream-shaped target that is not owner/name", () => {
  const state = createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target: { ...target, repo: "nope" } });
  assert.match(validateState(state).join(), /target\.repo: does not match/);
});

test("save then load round-trips, stamps updatedAt and leaves no temp file", () => {
  const dir = freshDir();
  const store = createStateStore({ dir, nightId: "2026-12-19", now: fixedNow });
  assert.equal(store.load(), null);
  const state = createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target });
  state.tasks.push(sampleTask());
  store.save(state);
  const loaded = store.load();
  assert.equal(loaded.updatedAt, "2026-12-19T02:00:00.000Z");
  assert.deepEqual(loaded.tasks, state.tasks);
  assert.equal(store.file, statePathFor(dir, "2026-12-19"));
  assert.deepEqual(readdirSync(dir), ["night-2026-12-19.json"]);
});

test("save refuses an invalid state and keeps the previous file intact", () => {
  const dir = freshDir();
  const store = createStateStore({ dir, nightId: "2026-12-19", now: fixedNow });
  const state = createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target });
  store.save(state);
  const before = readFileSync(store.file, "utf8");
  assert.throws(() => store.save({ ...state, phase: "partying" }), StateValidationError);
  assert.equal(readFileSync(store.file, "utf8"), before);
  assert.deepEqual(readdirSync(dir), ["night-2026-12-19.json"]);
});

test("load throws on corrupt JSON and on schema violations", () => {
  const dir = freshDir();
  const store = createStateStore({ dir, nightId: "2026-12-19" });
  writeFileSync(store.file, "{ not json");
  assert.throws(() => store.load(), (err) => err instanceof StateValidationError && /not valid JSON/.test(err.message));
  writeFileSync(store.file, JSON.stringify({ schemaVersion: 2 }));
  assert.throws(() => store.load(), (err) => err instanceof StateValidationError && err.errors.length > 0);
});

test("update applies a mutator to a copy and persists it", () => {
  const dir = freshDir();
  const store = createStateStore({ dir, nightId: "2026-12-19", now: fixedNow });
  assert.throws(() => store.update(() => {}), /no state/);
  store.save(createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target }));
  const saved = store.update((draft) => {
    draft.phase = "fixing";
    draft.openPrByFile["app.js"] = 57;
  });
  assert.equal(saved.phase, "fixing");
  assert.equal(store.load().openPrByFile["app.js"], 57);
  const failed = () => store.update((draft) => { draft.phase = "bad"; });
  assert.throws(failed, StateValidationError);
  assert.equal(store.load().phase, "fixing");
});

test("recordStep moves a task forward and appends history", () => {
  const task = sampleTask();
  recordStep(task, "branch_ready", { at: "2026-12-19T02:01:00.000Z", note: "created" });
  assert.equal(task.step, 2);
  assert.equal(task.stepName, "branch_ready");
  assert.deepEqual(task.history.at(-1), { step: 2, name: "branch_ready", at: "2026-12-19T02:01:00.000Z", attempt: 1, note: "created" });
  assert.throws(() => recordStep(task, "teleported", { at: "2026-12-19T02:01:00.000Z" }), /unknown step/);
  assert.equal(STEP_NAMES.length, 10);
});

test("store creates its directory on first save", () => {
  const dir = join(freshDir(), "nested", "state");
  const store = createStateStore({ dir, nightId: "2026-12-19" });
  store.save(createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target }));
  assert.ok(existsSync(store.file));
});
