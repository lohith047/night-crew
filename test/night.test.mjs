import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeState, pickNightId, runNight } from "../src/crew/night.mjs";
import { logLines, makeCtx, queueTask, sonarIssue } from "./helpers/crew.mjs";

test("a night scouts, runs the queued task to ready, then moves to reporting", async () => {
  const { ctx } = makeCtx({ withState: false, issues: [sonarIssue("AZ1"), sonarIssue("AZ2", { line: 20 })] });
  const state = await runNight(ctx, { tiers: ["T1"], limit: 1 });
  assert.equal(state.phase, "reporting");
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].status, "ready");
  assert.match(state.scout.skipped.find((s) => s.issueKey === "AZ2").reason, /run limit/);
  assert.equal(ctx.clients.github.asserted, 1);
  const log = logLines(ctx).join("\n");
  assert.match(log, /event=NIGHT_START/);
  assert.match(log, /event=TASK_RESULT msg="AZ1 ready: gate green/);
  assert.match(describeState(state), /AZ1 T1 step=10\/finished attempt=1 status=ready pr=#100/);
  assert.match(describeState(state), /agent model calls=\d+ input_tokens=\d+/);
});

test("a restarted night logs RESUMED and skips finished tasks", async () => {
  const { ctx } = makeCtx();
  queueTask(ctx, { id: "DONE", stepName: "finished", step: 10, status: "ready" });
  await runNight(ctx);
  assert.match(logLines(ctx).join("\n"), /event=RESUMED msg="night 2026-12-19 in phase fixing"/);
  assert.equal(ctx.clients.tirion.runs, 0);
});

test("tasks are deferred after the window closes or while their file has an open PR", async () => {
  const late = makeCtx({ windowEnd: new Date("2026-12-19T01:00:00.000Z") });
  queueTask(late.ctx);
  const s1 = await runNight(late.ctx);
  assert.equal(s1.tasks[0].status, "deferred");
  assert.match(s1.tasks[0].reason, /window closed/);

  const busy = makeCtx();
  queueTask(busy.ctx);
  busy.ctx.store.update((s) => {
    s.openPrByFile["controllers/api.js"] = 55;
  });
  const s2 = await runNight(busy.ctx);
  assert.match(s2.tasks[0].reason, /PR #55 is already open/);
});

test("pickNightId resumes the newest unfinished night, else starts today's", () => {
  const dir = mkdtempSync(join(tmpdir(), "nc-nights-"));
  const now = new Date(2026, 11, 20, 2, 0);
  assert.deepEqual(pickNightId(join(dir, "missing"), now, () => null), { nightId: "2026-12-20", resumed: false });
  mkdirSync(dir, { recursive: true });
  for (const id of ["2026-12-18", "2026-12-19"]) writeFileSync(join(dir, `night-${id}.json`), "{}");
  const phases = { "2026-12-18": "fixing", "2026-12-19": "done" };
  assert.deepEqual(pickNightId(dir, now, (id) => ({ phase: phases[id] })), { nightId: "2026-12-18", resumed: true });
  phases["2026-12-18"] = "reporting";
  assert.deepEqual(pickNightId(dir, now, (id) => ({ phase: phases[id] })), { nightId: "2026-12-20", resumed: false });
});

test("describeState with no night", () => {
  assert.equal(describeState(null), "no night in progress");
});
