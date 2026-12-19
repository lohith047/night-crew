import { test } from "node:test";
import assert from "node:assert/strict";
import { autoMerge, heartbeatIfDue, mergeBlocker, patrolOnce, refreshStale, scoutIfDue, testedShaOf, verifyMerged } from "../src/crew/patrol.mjs";
import { createTaskHandle } from "../src/crew/task-handle.mjs";
import { parseSonarDate } from "../src/clients/sonar.mjs";
import { GATES, logLines, makeCtx, queueTask } from "./helpers/crew.mjs";

const SHA = "c".repeat(12);
const OLD = "base000";

// A ready PR as the Verifier leaves it: branch pushed, gate green, tests passed on the head commit.
function readyTask(ctx, git, overrides = {}) {
  const branch = "night-crew/AZ1";
  git.branches.add(branch);
  git.heads[branch] = SHA;
  git.remote[branch] = SHA;
  git.baseOfSha[SHA] = OLD;
  ctx.clients.github.prs.push({ number: 7, url: "u7", isDraft: false, state: "OPEN", headRefName: branch });
  queueTask(ctx, {
    status: "ready",
    step: 10,
    stepName: "finished",
    branch,
    baseSha: OLD,
    commitSha: SHA,
    testedSha: SHA,
    pr: { number: 7, url: "u7", draft: false },
    gate: { status: "OK", commitSha: SHA, conditions: [], failing: [] },
    ...overrides,
  });
  ctx.store.update((s) => {
    s.openPrByFile["controllers/api.js"] = 7;
  });
  return createTaskHandle(ctx, "AZ1");
}

test("mergeBlocker: only ready T1 with a green gate and tests on the head, up to date, auto-merge on", () => {
  const { ctx } = makeCtx({ autoMergeTiers: ["T1"] });
  const ok = { status: "ready", tier: "T1", pr: { number: 7 }, commitSha: SHA, testedSha: SHA, baseSha: OLD, gate: { status: "OK", commitSha: SHA }, history: [] };
  assert.equal(mergeBlocker(ctx, ok, OLD), null);
  const cases = [
    [{ status: "needs_human_review" }, /status/],
    [{ tier: "T2" }, /never auto-merges/],
    [{ pr: null }, /no PR/],
    [{ gate: { status: "ERROR", commitSha: SHA } }, /gate not green/],
    [{ gate: { status: "OK", commitSha: "old" } }, /gate not green/],
    [{ testedSha: "other" }, /tests have not passed/],
    [{ refresh: { stage: "rebasing" } }, /rebase in progress/],
    [{ mergeAttempts: 3 }, /failed 3 times/],
  ];
  for (const [change, re] of cases) assert.match(mergeBlocker(ctx, { ...ok, ...change }, OLD), re);
  assert.match(mergeBlocker(ctx, ok, "newmaster"), /behind/);
  assert.match(mergeBlocker(makeCtx().ctx, ok, OLD), /auto-merge is off/);
});

test("testedShaOf falls back to the pre-commit hook record of older tasks", () => {
  const hist = [{ name: "tests_passed", attempt: 1 }];
  assert.equal(testedShaOf({ attempt: 1, history: hist, fix: { commitSha: "x" } }), "x");
  assert.equal(testedShaOf({ attempt: 2, history: hist, fix: { commitSha: "x" } }), null);
  assert.equal(testedShaOf({ testedSha: "y", history: [] }), "y");
});

test("autoMerge squash-merges with the gated head, unlocks the file and fetches master", async () => {
  const { ctx, git } = makeCtx({ autoMergeTiers: ["T1"] });
  const h = readyTask(ctx, git);
  assert.equal(await autoMerge(ctx, h), true);
  const s = ctx.store.load();
  assert.equal(s.tasks[0].status, "merged");
  assert.equal(s.tasks[0].merge.prNumber, 7);
  assert.deepEqual(s.openPrByFile, {});
  assert.equal(s.metrics.merges, 1);
  assert.deepEqual(ctx.clients.github.merged, [7]);
  assert.equal(await autoMerge(ctx, h), false, "safe to repeat");
});

test("autoMerge records a merge that landed before a kill, and skips a moved head or a failing merge", async () => {
  const a = makeCtx({ autoMergeTiers: ["T1"] });
  const h = readyTask(a.ctx, a.git);
  a.ctx.clients.github.prs[0].state = "MERGED";
  assert.equal(await autoMerge(a.ctx, h, OLD), true);
  assert.match(logLines(a.ctx).join("\n"), /found already merged after a restart/);
  assert.equal(a.ctx.clients.github.merged.length, 0);

  const b = makeCtx({ autoMergeTiers: ["T1"] });
  const hb = readyTask(b.ctx, b.git);
  b.git.remote["night-crew/AZ1"] = "someoneelse0";
  assert.equal(await autoMerge(b.ctx, hb, OLD), false);
  assert.match(logLines(b.ctx).join("\n"), /MERGE_SKIPPED/);

  const c = makeCtx({ autoMergeTiers: ["T1"] });
  const hc = readyTask(c.ctx, c.git);
  c.ctx.clients.github.mergeFails = "GraphQL: Pull request is not mergeable";
  assert.equal(await autoMerge(c.ctx, hc, OLD), false);
  assert.equal(c.ctx.store.load().tasks[0].mergeAttempts, 1);
  assert.equal(c.ctx.store.load().tasks[0].status, "ready");
});

test("verifyMerged waits for a master analysis after the merge, then checks the issue", async () => {
  const { ctx, git } = makeCtx({ autoMergeTiers: ["T1"] });
  const h = readyTask(ctx, git);
  await autoMerge(ctx, h, OLD);
  ctx.clients.sonar.masterAnalysisDate = "2026-12-19T01:00:00+0000";
  assert.equal(await verifyMerged(ctx, h), false, "analysis older than the merge");
  ctx.clients.sonar.masterAnalysisDate = "2026-12-19T02:05:00+0000";
  ctx.clients.sonar.closed.add("AZ1");
  assert.equal(await verifyMerged(ctx, h), true);
  assert.equal(ctx.store.load().tasks[0].verify.status, "fixed");
  assert.equal(ctx.store.load().metrics.verifiedFixed, 1);
  assert.match(logLines(ctx).join("\n"), /event=VERIFIED_FIXED msg="verified fixed: AZ1 is CLOSED on master/);
  assert.equal(await verifyMerged(ctx, h), false, "checked once");

  const open = makeCtx({ autoMergeTiers: ["T1"] });
  const ho = readyTask(open.ctx, open.git);
  await autoMerge(open.ctx, ho, OLD);
  assert.equal(await verifyMerged(open.ctx, ho), true);
  assert.equal(open.ctx.store.load().tasks[0].verify.status, "still_open");
  assert.match(logLines(open.ctx).join("\n"), /VERIFY_FAILED/);
  open.ctx.clients.sonar.masterAnalysisDate = null;
  assert.equal(await verifyMerged(open.ctx, createTaskHandle(open.ctx, "AZ1")), false);
});

test("refreshStale rebases a PR left behind by a merge, tests it, updates it and re-gates it", async () => {
  const { ctx, git } = makeCtx();
  const h = readyTask(ctx, git, { tier: "T2" });
  git.heads.master = "m5".padEnd(12, "0");
  assert.equal(await refreshStale(ctx, h, git.heads.master), true);
  const t = ctx.store.load().tasks[0];
  assert.notEqual(t.commitSha, SHA);
  assert.equal(t.testedSha, t.commitSha);
  assert.equal(t.baseSha, git.heads.master);
  assert.equal(git.remote["night-crew/AZ1"], t.commitSha);
  assert.deepEqual(git.calls.find((c) => c[0] === "pushRebased"), ["pushRebased", "night-crew/AZ1", SHA]);
  assert.equal(ctx.clients.tests.runs, 1);
  assert.match(logLines(ctx).join("\n"), /PATROL_REBASE_PUSHED[\s\S]*PATROL_REBASE_DONE msg="PR #7 gate OK after the rebase"/);
  assert.equal(t.refresh, null);
  assert.equal(t.gate.status, "OK");
  assert.equal(t.gate.commitSha, t.commitSha);
  assert.equal(t.status, "ready");
  assert.equal(ctx.store.load().metrics.rebases, 1);
  assert.equal(await refreshStale(ctx, h, git.heads.master), false, "up to date now");
});

test("refreshStale resumes at the saved stage after a kill and never re-runs finished stages", async () => {
  const { ctx, git } = makeCtx();
  const h = readyTask(ctx, git);
  git.heads.master = "m5".padEnd(12, "0");
  const rebased = "r9".padEnd(12, "0");
  git.heads["night-crew/AZ1"] = rebased;
  git.baseOfSha[rebased] = git.heads.master;
  h.update((t) => {
    t.refresh = { stage: "rebased", fromSha: SHA, toBase: git.heads.master, newSha: rebased, startedAt: "2026-12-19T02:00:00.000Z" };
  });
  await refreshStale(ctx, h, git.heads.master);
  assert.equal(git.calls.filter((c) => c[0] === "rebase").length, 0, "no second rebase");
  assert.equal(ctx.store.load().tasks[0].commitSha, rebased);
  assert.match(logLines(ctx).join("\n"), /event=RESUMED msg="patrol rebase of PR #7 at stage rebased"/);
  assert.equal(ctx.store.load().metrics.taskResumes, 1);
});

test("refreshStale stops for a human on conflicts, failing tests, a red gate or no analysis", async () => {
  const conflict = makeCtx();
  const hc = readyTask(conflict.ctx, conflict.git);
  conflict.git.heads.master = "m5".padEnd(12, "0");
  conflict.git.rebaseConflict = true;
  assert.equal(await refreshStale(conflict.ctx, hc, conflict.git.heads.master), true);
  assert.equal(conflict.ctx.store.load().tasks[0].status, "needs_human_review");
  assert.match(conflict.ctx.clients.github.comments[0].body, /conflicts with master/);

  const failing = makeCtx({ testsPass: false });
  const hf = readyTask(failing.ctx, failing.git);
  failing.git.heads.master = "m5".padEnd(12, "0");
  await refreshStale(failing.ctx, hf, failing.git.heads.master);
  assert.match(failing.ctx.store.load().tasks[0].reason, /tests fail after rebasing/);
  assert.equal(failing.git.remote["night-crew/AZ1"], SHA, "nothing pushed");

  const red = makeCtx({ gates: [GATES.RED] });
  const hr = readyTask(red.ctx, red.git);
  red.git.heads.master = "m5".padEnd(12, "0");
  await refreshStale(red.ctx, hr, red.git.heads.master);
  await refreshStale(red.ctx, hr, red.git.heads.master);
  assert.match(red.ctx.store.load().tasks[0].reason, /quality gate ERROR after rebasing/);
  assert.equal(red.ctx.store.load().metrics.gateFail, 1);

  const slow = makeCtx({ analyzed: false });
  const hs = readyTask(slow.ctx, slow.git);
  slow.git.heads.master = "m5".padEnd(12, "0");
  await refreshStale(slow.ctx, hs, slow.git.heads.master);
  slow.ctx.advance(26 * 60_000);
  assert.equal(await refreshStale(slow.ctx, hs, slow.git.heads.master), true);
  assert.match(slow.ctx.store.load().tasks[0].reason, /did not analyse the rebased PR/);

  const lease = makeCtx();
  const hl = readyTask(lease.ctx, lease.git);
  lease.git.heads.master = "m5".padEnd(12, "0");
  lease.git.remote["night-crew/AZ1"] = "pushedbyhuman";
  await refreshStale(lease.ctx, hl, lease.git.heads.master);
  assert.match(lease.ctx.store.load().tasks[0].reason, /could not update the PR branch/);
});

test("a branch that already contains master only moves its recorded base", async () => {
  const { ctx, git } = makeCtx();
  const h = readyTask(ctx, git);
  git.baseOfSha[SHA] = "m5".padEnd(12, "0");
  git.heads.master = "m5".padEnd(12, "0");
  assert.equal(await refreshStale(ctx, h, git.heads.master), false);
  assert.equal(ctx.store.load().tasks[0].baseSha, git.heads.master);
  assert.equal(git.calls.filter((c) => c[0] === "rebase").length, 0);
});

test("scoutIfDue and heartbeatIfDue run on their timers; scout failures are logged, not thrown", async () => {
  const { ctx } = makeCtx({ issues: [] });
  assert.equal(await scoutIfDue(ctx, {}), 0);
  assert.equal(heartbeatIfDue(ctx), true);
  assert.equal(heartbeatIfDue(ctx), false);
  ctx.advance(10 * 60_000);
  assert.equal(heartbeatIfDue(ctx), true);
  ctx.advance(20 * 60_000);
  ctx.clients.sonar.listOpenIssues = async () => {
    throw new Error("sonar down");
  };
  assert.equal(await scoutIfDue(ctx, {}), 0);
  assert.match(logLines(ctx).join("\n"), /event=SCOUT_FAILED msg="sonar down"/);
});

test("patrolOnce isolates failures and stops when master cannot be fetched", async () => {
  const { ctx, git } = makeCtx({ issues: [] });
  readyTask(ctx, git);
  ctx.clients.github.viewPr = async () => {
    throw new Error("gh offline");
  };
  ctx.config.autoMergeTiers = ["T1"];
  await patrolOnce(ctx, {});
  assert.match(logLines(ctx).join("\n"), /event=PATROL_ERROR msg="merge AZ1: gh offline"/);
  git.fetch = async () => {
    throw new Error("network down");
  };
  assert.equal(await patrolOnce(ctx, {}), false);
  assert.match(logLines(ctx).join("\n"), /PATROL_ERROR msg="fetch: network down"/);
});

test("parseSonarDate accepts Sonar's +0000 offsets", () => {
  assert.equal(parseSonarDate("2026-12-19T09:38:48+0000"), Date.parse("2026-12-19T09:38:48Z"));
  assert.equal(parseSonarDate("2026-12-19T15:08:48+0530"), Date.parse("2026-12-19T09:38:48Z"));
});
