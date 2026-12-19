import { test } from "node:test";
import assert from "node:assert/strict";
import { applyClassifications, baselineFrom, fileOf, maxTierFor, prefilter, rejectReason, runScout, scoutWorkflow } from "../src/agents/scout.mjs";
import { functionModel } from "@future-agi/omega-core/testing";
import { roleModels } from "../src/omega/models.mjs";
import { logLines, makeCtx, obedientModel, sonarIssue } from "./helpers/crew.mjs";

const at = "2026-12-19T02:00:00.000Z";
const security = sonarIssue("SEC", { type: "VULNERABILITY", rule: "jssecurity:S5145", impacts: [{ softwareQuality: "SECURITY", severity: "MEDIUM" }] });
const bug = sonarIssue("BUG", { type: "BUG", impacts: [{ softwareQuality: "RELIABILITY", severity: "MEDIUM" }] });

test("maxTierFor follows the riskiest quality, then the legacy type", () => {
  assert.equal(maxTierFor(sonarIssue("a")), "T1");
  assert.equal(maxTierFor(bug), "T2");
  assert.equal(maxTierFor(security), "T3");
  assert.equal(maxTierFor({ type: "BUG", impacts: [] }), "T2");
  assert.equal(maxTierFor({ type: "VULNERABILITY" }), "T3");
  assert.equal(maxTierFor({ type: "CODE_SMELL" }), "T1");
  assert.equal(maxTierFor({ type: "SECURITY_HOTSPOT" }), null);
});

test("pre-filter rejects CI files, tests, cross-file taint, project-level and unknown issues", () => {
  const cases = [
    [sonarIssue("w", { component: "p:.github/workflows/build.yml" }), /\.github/],
    [sonarIssue("t", { component: "p:test/tools/start-with-memory-db.js" }), /test code/],
    [sonarIssue("t2", { component: "p:src/a.spec.js" }), /test code/],
    [sonarIssue("x", { flows: [{ locations: [{ component: "p:app.js" }, { component: "p:controllers/api.js" }] }] }), /cross-file/],
    [sonarIssue("p", { component: "p" }), /single file/],
    [sonarIssue("u", { type: "SECURITY_HOTSPOT", impacts: [] }), /unknown/],
  ];
  for (const [issue, re] of cases) assert.match(rejectReason(issue), re, issue.key);
  assert.equal(rejectReason(sonarIssue("ok", { flows: [{ locations: [{ component: "lohith047_hackathon-starter:controllers/api.js" }] }] })), null);
  const { candidates, rejected } = prefilter([sonarIssue("ok"), cases[0][0]]);
  assert.deepEqual(candidates.map((c) => c.key), ["ok"]);
  assert.match(rejected[0].reason, /^needs_human_review: /);
  assert.equal(fileOf({ component: "p:a/b.js" }), "a/b.js");
});

test("baseline counts by type and severity", () => {
  const b = baselineFrom([sonarIssue("a"), bug, security, { key: "z" }], at);
  assert.equal(b.total, 4);
  assert.deepEqual(b.byType, { CODE_SMELL: 1, BUG: 1, VULNERABILITY: 1, UNKNOWN: 1 });
  assert.deepEqual(b.bySeverity, { MINOR: 3, UNKNOWN: 1 });
});

test("classifications are capped by the risk ceiling, tier filter and limit", () => {
  const cands = [sonarIssue("a"), sonarIssue("b"), bug, security, sonarIssue("n"), sonarIssue("u")];
  const cls = [
    { key: "a", tier: "T1", reason: "r" },
    { key: "b", tier: "T1", reason: "r" },
    { key: "BUG", tier: "T1", reason: "r" },
    { key: "SEC", tier: "T3", reason: "r" },
    { key: "n", tier: "needs_human_review", reason: "touches auth" },
  ];
  const { queued, skipped } = applyClassifications(cands, cls, { tiers: ["T1", "T2"], limit: 2, at });
  assert.deepEqual(queued.map((t) => [t.id, t.tier, t.status, t.step]), [["a", "T1", "queued", 1], ["b", "T1", "queued", 1]]);
  const reasons = Object.fromEntries(skipped.map((s) => [s.issueKey, s.reason]));
  assert.match(reasons.BUG, /deferred: run limit/);
  assert.match(reasons.SEC, /not enabled/);
  assert.match(reasons.n, /needs_human_review: touches auth/);
  assert.match(reasons.u, /not classified/);
  const over = applyClassifications([sonarIssue("c")], [{ key: "c", tier: "T3", reason: "r" }], { at });
  assert.match(over.skipped[0].reason, /exceeds the T1 ceiling/);
});

test("runScout records the baseline, queues tasks via the agent and counts tokens", async () => {
  const issues = [sonarIssue("AZ1"), sonarIssue("AZ2", { component: "p:.github/workflows/x.yml" }), bug];
  const { ctx } = makeCtx({ issues });
  const scout = await runScout(ctx, { tiers: ["T1"], limit: 5 });
  const state = ctx.store.load();
  assert.equal(state.phase, "fixing");
  assert.equal(scout.fetched, 3);
  assert.deepEqual(state.tasks.map((t) => t.id), ["AZ1"]);
  assert.equal(state.baseline.total, 3);
  assert.equal(state.scout.skipped.length, 2);
  assert.ok(state.usage.calls.length >= 3);
  assert.ok(state.usage.calls.every((c) => c.agent === "scout" && c.task === null && c.inputTokens > 0));
  const log = logLines(ctx).join("\n");
  assert.match(log, /event=BASELINE/);
  assert.match(log, /task=AZ1 step=1 attempt=1 event=QUEUED/);
  assert.match(log, /event=SCOUT_DONE/);

  // Running it again keeps the baseline and does not re-queue.
  const baselineAt = state.baseline.at;
  const calls = ctx.store.load().usage.calls.length;
  const again = await runScout(ctx, { tiers: ["T1"] });
  assert.equal(again.newlyQueued, 0);
  assert.equal(ctx.store.load().tasks.length, 1);
  assert.equal(ctx.store.load().baseline.at, baselineAt);
  assert.equal(ctx.store.load().usage.calls.length, calls, "nothing new to classify: no model call");

  // A later round with T2 enabled queues the already-classified bug without asking the model again.
  const wider = await runScout(ctx, { tiers: ["T1", "T2"] });
  assert.equal(wider.newlyQueued, 1);
  assert.deepEqual(ctx.store.load().tasks.map((t) => t.id), ["AZ1", "BUG"]);
  assert.equal(ctx.store.load().usage.calls.length, calls);
});

test("runScout fails loudly when the agent never submits", async () => {
  const silent = functionModel({ id: "silent", respond: () => ({ content: "nothing to do" }) });
  const { ctx } = makeCtx({ model: silent });
  const { providers, modelIds } = roleModels(silent, () => {});
  Object.assign(ctx, { providers, modelIds });
  await assert.rejects(runScout(ctx, {}), /did not submit tiers/);
});

test("scout agent gets only the Sonar tools", () => {
  const { ctx } = makeCtx({ model: obedientModel() });
  const { agents } = scoutWorkflow(ctx, {});
  assert.deepEqual(agents[0].tools, ["get_candidates", "submit_tiers"]);
});
