import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveNights, describeState, latestNightId, pickNightId, runNight, startHeartbeat } from "../src/crew/night.mjs";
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

const SHORT = new Date("2026-12-19T02:25:00.000Z");

test("a restarted night logs RESUMED, counts it and skips finished tasks", async () => {
  const { ctx } = makeCtx({ issues: [], windowEnd: SHORT });
  queueTask(ctx, { id: "DONE", stepName: "finished", step: 10, status: "ready" });
  const state = await runNight(ctx);
  assert.match(logLines(ctx).join("\n"), /event=RESUMED msg="night 2026-12-19 in phase fixing; window ends 2026-12-19T02:25:00.000Z"/);
  assert.equal(ctx.clients.tirion.runs, 0);
  assert.equal(state.metrics.workerResumes, 1);
  assert.equal(state.windowEnd, "2026-12-19T02:25:00.000Z");
});

test("tasks not started when the window closes are deferred; a busy file blocks a task", async () => {
  const late = makeCtx({ windowEnd: new Date("2026-12-19T01:00:00.000Z") });
  queueTask(late.ctx);
  const s1 = await runNight(late.ctx);
  assert.equal(s1.tasks[0].status, "deferred");
  assert.match(s1.tasks[0].reason, /window closed before this task ran/);
  assert.ok(s1.endedAt && s1.endCounts.total === 1);

  const busy = makeCtx({ windowEnd: SHORT });
  queueTask(busy.ctx);
  busy.ctx.store.update((s) => {
    s.openPrByFile["controllers/api.js"] = 55;
  });
  const s2 = await runNight(busy.ctx);
  assert.equal(s2.tasks[0].status, "deferred");
  assert.match(s2.tasks[0].reason, /window closed while waiting for PR #55 on controllers\/api.js/);
  assert.match(logLines(busy.ctx).join("\n"), /event=BLOCKED msg="PR #55 is already open/);
});

test("patrol mode: heartbeats every 10 min, re-scouts every 30 min, until the window closes", async () => {
  const { ctx } = makeCtx({ issues: [], windowEnd: new Date("2026-12-19T03:05:00.000Z") });
  ctx.store.update((s) => {
    s.phase = "fixing";
  });
  await runNight(ctx);
  const log = logLines(ctx).join("\n");
  assert.equal((log.match(/event=HEARTBEAT/g) ?? []).length, 7, "02:00 .. 03:00");
  assert.equal((log.match(/event=SCOUT_DONE/g) ?? []).length, 3, "02:00, 02:30, 03:00");
  assert.match(log, /event=PHASE msg="patrolling/);
  assert.match(log, /HEARTBEAT msg="queue=0 blocked=0 open_prs=0 merges=0 verified_fixed=0 haiku_tokens_in=0 out=0 cost_usd=0.0000"/);
  assert.ok(ctx.sleeps.every((ms) => ms <= 60_000));
});

test("auto-merge T1 unblocks the next task on the same file, which starts from the new master", async () => {
  const issues = [sonarIssue("AZ1"), sonarIssue("AZ2", { line: 20 })];
  const { ctx, git } = makeCtx({ issues, windowEnd: SHORT, autoMergeTiers: ["T1"] });
  const state = await runNight(ctx, { tiers: ["T1"] });
  assert.deepEqual(state.tasks.map((t) => [t.id, t.status]), [["AZ1", "merged"], ["AZ2", "merged"]]);
  assert.deepEqual(ctx.clients.github.merged, [100, 101]);
  assert.deepEqual(state.openPrByFile, {});
  assert.equal(state.tasks[1].baseSha, "m1".padEnd(12, "0"), "AZ2 branched from master after AZ1's merge");
  assert.equal(state.metrics.merges, 2);
  const log = logLines(ctx).join("\n");
  // AZ1 merges in its own finalize step, so AZ2 never waits: it starts on the new master.
  const merged = log.indexOf('task=AZ1 step=10 attempt=1 event=MERGED msg="PR #100 squash-merged into master (gate green, tests passed); controllers/api.js unlocked"');
  assert.ok(merged > 0 && merged < log.indexOf("task=AZ2 step=1 attempt=1 event=TASK_START"));
  assert.ok(git.calls.filter((c) => c[0] === "fetch").length > 2);
});

test("a T2 PR keeps its file locked: the next task on that file waits as blocked", async () => {
  const bug = { type: "BUG", impacts: [{ softwareQuality: "RELIABILITY", severity: "MEDIUM" }] };
  const issues = [sonarIssue("B1", bug), sonarIssue("B2", { ...bug, line: 20 })];
  const { ctx } = makeCtx({ issues, windowEnd: SHORT, autoMergeTiers: ["T1"] });
  const state = await runNight(ctx, { tiers: ["T2"] });
  assert.deepEqual(state.tasks.map((t) => [t.id, t.status]), [["B1", "ready"], ["B2", "deferred"]]);
  assert.equal(ctx.clients.github.merged.length, 0, "T2 never auto-merges");
  assert.match(logLines(ctx).join("\n"), /task=B2 .*event=BLOCKED msg="PR #100 is already open/);
});

test("a finished night reopens for a later window the same day, but not after its window", async () => {
  const { ctx } = makeCtx({ issues: [], windowEnd: SHORT });
  ctx.store.update((s) => {
    s.phase = "reporting";
    s.windowEnd = "2026-12-19T01:00:00.000Z";
  });
  await runNight(ctx);
  assert.match(logLines(ctx).join("\n"), /event=NIGHT_REOPENED msg="night 2026-12-19 reopened until 2026-12-19T02:25:00.000Z"/);
  assert.equal(ctx.store.load().phase, "reporting");

  const lines = logLines(ctx).length;
  const again = await runNight(ctx);
  assert.equal(again.phase, "reporting", "a restart after the window does nothing");
  assert.equal(logLines(ctx).length, lines);
});

const FIVE_HOUR = (resetsAt) => ({ exitCode: 1, action: "pause", kind: "usage_limit", limit: { kind: "five_hour", resetsAt, resetsInSeconds: 1800 }, edit: [] });

test("Claude plan limit: Tirion work parks until resets_at + buffer, patrol keeps running, then it resumes", async () => {
  const { ctx } = makeCtx({ windowEnd: new Date("2026-12-19T03:30:00.000Z"), tirionOutcomes: [FIVE_HOUR("2026-12-19T02:30:00.000Z"), { action: "continue" }] });
  const state = await runNight(ctx, { tiers: ["T1"] });
  assert.equal(state.tasks[0].status, "ready");
  assert.equal(state.tasks[0].pausedUntil, null);
  assert.equal(state.claudePause, null);
  assert.deepEqual(state.claudePauses.map((p) => [p.kind, p.until, p.deferred]), [["five_hour", "2026-12-19T02:32:00.000Z", false]]);
  assert.equal(state.metrics.usageLimits, 1);
  assert.equal(ctx.clients.tirion.runs, 2);
  const log = logLines(ctx).join("\n");
  assert.match(log, /event=USAGE_LIMIT msg="Claude plan five_hour limit reached; resets at 2026-12-19T02:30:00.000Z \(in 1800s\); Tirion work paused until 2026-12-19T02:32:00.000Z, patrol continues"/);
  assert.doesNotMatch(log, /event=PAUSED/, "no capped backoff for a plan limit");
  const limitAt = log.indexOf("event=USAGE_LIMIT ");
  const overAt = log.indexOf("event=USAGE_LIMIT_OVER");
  assert.ok(overAt > limitAt);
  assert.match(log.slice(limitAt, overAt), /event=HEARTBEAT/, "patrol ran during the pause");
  assert.match(log, /2026-12-19T02:32:00.000Z \[crew\] event=USAGE_LIMIT_OVER/);
  assert.match(log.slice(overAt), /event=TASK_READY/);
});

test("Claude plan limit resetting after the window defers tonight's remaining tasks", async () => {
  const issues = [sonarIssue("AZ1"), sonarIssue("AZ2", { component: "lohith047_hackathon-starter:app.js" })];
  const { ctx } = makeCtx({ issues, windowEnd: new Date("2026-12-19T03:00:00.000Z"), tirionOutcomes: [FIVE_HOUR("2026-12-19T07:00:00.000Z")] });
  const state = await runNight(ctx, { tiers: ["T1"] });
  assert.deepEqual(state.tasks.map((t) => t.status), ["deferred", "deferred"]);
  for (const t of state.tasks) assert.match(t.reason, /Claude plan five_hour limit resets at 2026-12-19T07:00:00.000Z, after the night window/);
  assert.equal(ctx.clients.tirion.runs, 1, "the second task never called Tirion");
  assert.equal(state.claudePauses[0].deferred, true);
  assert.match(logLines(ctx).join("\n"), /after the night window: remaining tasks deferred/);
});

test("the heartbeat keeps its own 10-minute timer while the main loop is busy", async () => {
  const { ctx } = makeCtx({ issues: [] });
  const stop = startHeartbeat(ctx, 5);
  for (let i = 0; i < 3; i += 1) {
    ctx.advance(10 * 60_000);
    await new Promise((r) => setTimeout(r, 40));
  }
  stop();
  const beats = logLines(ctx).filter((l) => l.includes("event=HEARTBEAT"));
  assert.deepEqual(beats.map((l) => l.slice(11, 16)), ["02:00", "02:10", "02:20", "02:30"]);
  ctx.store.load = () => {
    throw new Error("disk gone");
  };
  startHeartbeat(ctx, 1000)();
  assert.match(logLines(ctx).join("\n"), /event=HEARTBEAT_FAILED msg="disk gone"/);
});

test("archiveNights sets aside today's night and unfinished ones; latestNightId finds the newest", () => {
  const dir = mkdtempSync(join(tmpdir(), "nc-archive-"));
  const phases = { "2026-12-17": "done", "2026-12-18": "fixing", "2026-12-19": "reporting" };
  for (const id of Object.keys(phases)) writeFileSync(join(dir, `night-${id}.json`), JSON.stringify({ phase: phases[id] }));
  assert.equal(latestNightId(dir), "2026-12-19");
  const readState = (id) => JSON.parse(readFileSync(join(dir, `night-${id}.json`), "utf8"));
  const moved = archiveNights(dir, "2026-12-19", { now: new Date("2026-12-19T23:00:00.000Z"), readState });
  assert.deepEqual(moved.sort(), ["night-2026-12-18.archived-2026-12-19T23-00-00-000Z.json", "night-2026-12-19.archived-2026-12-19T23-00-00-000Z.json"]);
  assert.ok(readdirSync(dir).includes("night-2026-12-17.json"));
  assert.equal(latestNightId(dir), "2026-12-17");
  assert.equal(latestNightId(join(dir, "missing")), null);
  assert.deepEqual(archiveNights(join(dir, "missing"), "x", { readState }), []);
});

test("status describes the current task and the night's numbers", () => {
  const { ctx } = makeCtx();
  queueTask(ctx, { status: "in_progress", step: 3, stepName: "fixed" });
  const text = describeState(ctx.store.load(), { chaosKills: [{ at: "2026-12-19T02:30:00.000Z" }] });
  assert.match(text, /current: AZ1 step=3\/fixed attempt=1/);
  assert.match(text, /chaos kills=1 resumes worker=0 task=0; tirion runs=0/);
  assert.match(text, /est_cost=\$0\.0000/);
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
