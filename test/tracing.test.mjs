import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompositeTraceSink } from "@future-agi/omega-core";
import { createJsonlTraceSink, createNightTraceSink, formatTaskTrace, readTraceFile, traceFileFor } from "../src/omega/tracing.mjs";
import { runTask } from "../src/crew/workflow.mjs";
import { GATES, makeCtx, queueTask } from "./helpers/crew.mjs";

test("the JSONL sink redacts, stamps the task and reads events back", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "nc-trace-")), "t.jsonl");
  let task = "AZ1";
  const sink = createJsonlTraceSink({ file, secrets: ["hunter2hunter2"], taskOf: () => task });
  sink.record({ id: "e1", traceId: "t1", runId: "r", kind: "tool.finished", timestamp: "2026-12-19T02:00:00.000Z", data: { name: "x", note: "token hunter2hunter2" } });
  task = null;
  sink.record({ id: "e2", traceId: "t2", runId: "r", kind: "run.started", timestamp: "2026-12-19T02:00:01.000Z", data: {} });
  appendFileSync(file, '{"cut off by a kill\n');
  assert.ok(!readFileSync(file, "utf8").includes("hunter2hunter2"));
  assert.equal((await sink.list()).length, 2);
  assert.deepEqual((await sink.list("t1")).map((e) => [e.id, e.task]), [["e1", "AZ1"]]);
  assert.equal((await sink.list("t2"))[0].task, null);
  assert.deepEqual(readTraceFile(join(file, "..", "missing.jsonl")), []);
});

test("the night sink adds Future AGI beside the JSONL file only when its keys are set", () => {
  const runsDir = mkdtempSync(join(tmpdir(), "nc-trace-"));
  const plain = createNightTraceSink({ runsDir, nightId: "2026-12-19", env: {} });
  assert.equal(plain.futureAgi, false);
  assert.equal(plain.file, traceFileFor(runsDir, "2026-12-19"));
  const remote = { record() {}, flush: async () => "flushed" };
  const both = createNightTraceSink({ runsDir, nightId: "2026-12-19", env: { FI_API_KEY: "a", FI_SECRET_KEY: "b" }, futureAgi: (env) => (env.FI_API_KEY ? remote : undefined) });
  assert.equal(both.futureAgi, true);
  assert.ok(both.sink instanceof CompositeTraceSink);
  return both.flush().then((r) => assert.equal(r, "flushed"));
});

test("a task's workflow, agent runs, tool calls and the Verifier's handoff land in the night's trace", async () => {
  const { ctx, root } = makeCtx({ gates: [GATES.RED, GATES.GREEN] });
  const file = join(root, "runs", "traces", "2026-12-19.jsonl");
  ctx.trace = createJsonlTraceSink({ file, secrets: [], taskOf: () => ctx.currentTaskId });
  queueTask(ctx);
  assert.equal((await runTask(ctx, "AZ1")).status, "ready");
  const events = readTraceFile(file);
  const kinds = new Set(events.filter((e) => e.task === "AZ1").map((e) => e.kind));
  for (const k of ["workflow.started", "workflow.step.started", "workflow.checkpointed", "run.started", "model.responded", "tool.finished", "workflow.finished"]) assert.ok(kinds.has(k), k);
  const tree = formatTaskTrace(events, "AZ1");
  assert.match(tree, /^task AZ1 — \d+ trace events/);
  assert.match(tree, /workflow night-crew-task/);
  assert.match(tree, /step fix_1 \[agent\]/);
  assert.match(tree, /agent fixer run/);
  assert.match(tree, /tool run_tirion_fix ok/);
  assert.match(tree, /HANDOFF via omega_handoff/);
  assert.match(tree, /step fix_2 \[agent\]/);
  assert.match(tree, /checkpoint after_superstep after superstep \d/);
  assert.equal(formatTaskTrace(events, "NOPE"), "no trace events for task NOPE");
});

test("formatTaskTrace renders failures", () => {
  const ev = (kind, data) => ({ kind, task: "T", timestamp: "2026-12-19T02:00:00.000Z", runId: "run_abc", data });
  const tree = formatTaskTrace([ev("workflow.step.failed", { nodeId: "fix_1", error: "boom" }), ev("run.failed", { error: "model down" }), ev("workflow.failed", {}), ev("workflow.step.started", { nodeId: "in", kind: "input" })], "T");
  assert.match(tree, /step fix_1 FAILED: boom/);
  assert.match(tree, /agent run FAILED: model down/);
  assert.match(tree, /workflow failed/);
});
