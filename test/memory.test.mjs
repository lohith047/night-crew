import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCrewMemory, syncOutcomes } from "../src/crew/memory.mjs";
import { runScout } from "../src/agents/scout.mjs";
import { runTask } from "../src/crew/workflow.mjs";
import { FILE, logLines, makeCtx, queueTask, sonarIssue } from "./helpers/crew.mjs";

const fileIn = () => join(mkdtempSync(join(tmpdir(), "nc-mem-")), "memory", "night-crew-memory.json");
const task = (over = {}) => ({ id: "AZ1", issue: { key: "AZ1", rule: "javascript:S7773", file: "app.js" }, tier: "T1", status: "merged", reason: null, pr: { number: 3 }, fix: { summary: "used Number.parseInt" }, ...over });

test("outcomes are recorded once per night, task and status, and survive a reload as a verified bundle", async () => {
  const file = fileIn();
  const mem = await openCrewMemory(file, { secrets: ["topsecret123"] });
  assert.ok(await mem.recordOutcome("2026-12-18", task()));
  assert.equal(await mem.recordOutcome("2026-12-18", task()), null, "safe to repeat");
  assert.equal(await mem.recordOutcome("2026-12-18", task({ status: "in_progress" })), null, "unfinished tasks are not outcomes");
  await mem.recordOutcome("2026-12-18", task({ id: "B", issue: { key: "B", rule: "javascript:S2871", file: "x.js" }, status: "needs_human_review", reason: "gate red using topsecret123" }));
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes("topsecret123"), "reasons are redacted before they are remembered");
  const again = await openCrewMemory(file);
  assert.equal((await again.outcomes()).length, 2);
  assert.deepEqual((await again.outcomes()).map((r) => r.metadata.status), ["merged", "needs_human_review"]);
});

test("priorFailure only looks at earlier nights; lessonFor summarises a rule", async () => {
  const mem = await openCrewMemory(fileIn());
  await mem.recordOutcome("2026-12-18", task({ id: "B", issue: { key: "B", rule: "javascript:S2871", file: "x.js" }, status: "failed", reason: "pre-commit hook failed" }));
  await mem.recordOutcome("2026-12-18", task());
  await mem.recordOutcome("2026-12-18", task({ id: "C", issue: { key: "C", rule: "javascript:S7773", file: "y.js" }, status: "merged", verify: { status: "still_open" } }));
  assert.deepEqual([(await mem.priorFailure("B", "2026-12-19")).night, (await mem.priorFailure("B", "2026-12-19")).reason], ["2026-12-18", "pre-commit hook failed"]);
  assert.equal(await mem.priorFailure("B", "2026-12-18"), null, "tonight's own outcomes are not a prior failure");
  assert.equal(await mem.priorFailure("AZ1", "2026-12-19"), null);
  assert.equal((await mem.priorFailure("C", "2026-12-19")).status, "merged_still_open");
  assert.match(await mem.lessonFor("javascript:S7773"), /^Lessons from earlier nights: 1 earlier fix\(es\) for this rule merged with a green gate \(last: used Number.parseInt\); one on 2026-12-18 in y.js ended merged_still_open\.$/);
  assert.match(await mem.lessonFor("javascript:S2871"), /ended failed: pre-commit hook failed/);
  assert.equal(await mem.lessonFor("nope"), null);
});

test("night summaries feed 'compared with last night'", async () => {
  const mem = await openCrewMemory(fileIn());
  assert.equal(await mem.previousNightSummary("2026-12-19"), null);
  await mem.recordNightSummary("2026-12-18", { before: 45, after: 40, merged: 5, verifiedFixed: 5, needsYou: 30, failures: 0, crashesSurvived: 1, costUsd: 0.03 });
  assert.equal(await mem.recordNightSummary("2026-12-18", { before: 1 }), null, "once per night");
  await mem.recordNightSummary("2026-12-20", { before: 38 });
  assert.equal((await mem.previousNightSummary("2026-12-19")).merged, 5);
});

test("a tampered bundle is refused and set aside, never half-loaded", async () => {
  const file = fileIn();
  const logs = [];
  const mem = await openCrewMemory(file);
  await mem.recordOutcome("2026-12-18", task());
  writeFileSync(file, readFileSync(file, "utf8").replace("javascript:S7773", "javascript:S0000"));
  const fresh = await openCrewMemory(file, { log: (e, m) => logs.push(`${e} ${m}`) });
  assert.equal((await fresh.outcomes()).length, 0);
  assert.match(logs[0], /MEMORY_REFUSED memory bundle failed verification/);
  assert.equal(existsSync(file), false);
  assert.ok(readdirSync(join(file, "..")).some((f) => f.includes(".refused-")));
});

test("syncOutcomes records the night's finished tasks and catches up after a restart", async () => {
  const { ctx } = makeCtx();
  assert.equal(await syncOutcomes(ctx), 0, "no memory: nothing to do");
  ctx.memory = await openCrewMemory(fileIn());
  queueTask(ctx, { status: "merged", step: 10, stepName: "finished" });
  queueTask(ctx, { id: "Q", status: "queued" });
  assert.equal(await syncOutcomes(ctx), 1);
  assert.equal(await syncOutcomes(ctx), 0);
  assert.match(logLines(ctx).join("\n"), /event=MEMORY_SAVED msg="1 outcome\(s\) remembered/);
  ctx.memory.recordOutcome = async () => {
    throw new Error("disk full");
  };
  ctx.store.update((s) => {
    s.tasks[1].status = "failed";
  });
  await syncOutcomes(ctx);
  assert.match(logLines(ctx).join("\n"), /MEMORY_WRITE_FAILED msg="disk full"/);
});

test("Scout skips an issue that failed on an earlier night instead of retrying it blindly", async () => {
  const { ctx } = makeCtx({ issues: [sonarIssue("AZ1"), sonarIssue("AZ2", { line: 20 })] });
  ctx.memory = await openCrewMemory(fileIn());
  await ctx.memory.recordOutcome("2026-12-18", task({ id: "AZ1", issue: { key: "AZ1", rule: "javascript:S7773", file: FILE }, status: "needs_human_review", reason: "quality gate red after the retry" }));
  await runScout(ctx, { tiers: ["T1"] });
  const state = ctx.store.load();
  assert.deepEqual(state.tasks.map((t) => t.id), ["AZ2"]);
  assert.equal(state.scout.skipped.find((s) => s.issueKey === "AZ1").reason, "needs_human_review: failed on 2026-12-18: quality gate red after the retry");
  assert.match(logLines(ctx).join("\n"), /event=MEMORY_SKIPPED msg="1 issue\(s\) failed on an earlier night/);
});

test("Fixer's Tirion prompt carries the lesson memory has for the rule", async () => {
  const { ctx } = makeCtx();
  ctx.memory = await openCrewMemory(fileIn());
  await ctx.memory.recordOutcome("2026-12-18", task({ id: "OLD" }));
  queueTask(ctx);
  assert.equal((await runTask(ctx, "AZ1")).status, "ready");
  const prompt = readFileSync(ctx.clients.tirion.prompts[0], "utf8");
  assert.match(prompt, /Lessons from earlier nights: 1 earlier fix\(es\) for this rule merged with a green gate \(last: used Number.parseInt\)\./);
  assert.match(logLines(ctx).join("\n"), /event=MEMORY_LESSON/);
});
