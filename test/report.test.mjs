import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { FALLBACK_NARRATIVE, factsInWords, sanitizeNarrative, writeNarrative } from "../src/agents/reporter.mjs";
import { generateReport, parseLog, renderDiscord, renderHtml, renderMarkdown, reportData } from "../src/crew/report.mjs";
import { main, startFreshNight, buildContext } from "../src/index.mjs";
import { roleModels } from "../src/omega/models.mjs";
import { makeCtx, queueTask } from "./helpers/crew.mjs";

const T = (h, m) => `2026-12-19T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;

// A finished night as saved state plus its log: two merged fixes, one stopped for review, one chaos kill.
function seedNight(ctx) {
  queueTask(ctx, { id: "M1", status: "merged", step: 10, stepName: "finished", pr: { number: 3, url: "https://github.com/lohith047/hackathon-starter/pull/3" }, verify: { status: "fixed" } });
  queueTask(ctx, { id: "M2", status: "merged", step: 10, stepName: "finished", pr: { number: 4 }, verify: { status: "still_open" }, issue: { key: "M2", rule: "Web:S5254", file: "public/a <b>.html", line: 2, message: "x" } });
  queueTask(ctx, { id: "H1", status: "needs_human_review", reason: "quality gate red after the retry", tier: "T2" });
  queueTask(ctx, { id: "R1", status: "ready", tier: "T2", pr: { number: 9 } });
  ctx.store.update((s) => {
    s.baseline = { at: T(2, 0), total: 45, byType: { VULNERABILITY: 29, CODE_SMELL: 10, BUG: 6 }, bySeverity: {} };
    s.endCounts = { at: T(6, 30), total: 38, byType: { VULNERABILITY: 29, CODE_SMELL: 5, BUG: 4 }, bySeverity: {} };
    s.endedAt = T(6, 30);
    s.phase = "reporting";
    s.metrics = { verifiedFixed: 1, verifyFailed: 1, workerResumes: 1, tirionRuns: 4 };
    s.scout.skipped = [{ issueKey: "S1", reason: "needs_human_review: CI workflow file (.github/**)" }, { issueKey: "S2", reason: "deferred: run limit" }];
    s.claudePauses = [{ kind: "five_hour", at: T(3, 0), resetsAt: T(4, 0), until: T(4, 2), taskId: "H1", deferred: false }];
    s.usage.calls = [{ agent: "fixer", at: T(2, 5), model: "claude-haiku-5-5", inputTokens: 1_000_000, outputTokens: 100_000 }];
  });
  mkdirSync(join(ctx.paths.runsDir), { recursive: true });
  appendFileSync(
    ctx.logger.file,
    [
      `${T(1, 0)} [crew] event=NIGHT_START msg="before this night"`,
      `${T(2, 1)} [crew] task=M1 step=1 attempt=1 event=TASK_START msg="T1 rule app.js:42"`,
      `${T(2, 20)} [crew] task=M1 step=10 attempt=1 event=MERGED msg="PR #3 squash-merged"`,
      `${T(3, 0)} [fixer] task=H1 event=USAGE_LIMIT msg="Claude plan five_hour limit reached"`,
      `${T(3, 10)} [supervisor] event=CHAOS_KILL msg="killing worker pid 7 and its whole process tree after 300s"`,
      `${T(3, 11)} [crew] event=STALE_LOCK msg="worker pid 7 is gone"`,
      `${T(3, 11)} [crew] event=RESUMED msg="night 2026-12-19 in phase fixing"`,
      `${T(4, 0)} [crew] event=PATROL_ERROR msg="merge X: gh \\"offline\\""`,
      "not a log line",
    ].join("\n") + "\n"
  );
}

test("parseLog reads the documented line format", () => {
  const [e] = parseLog(`${T(2, 1)} [fixer] task=A step=3 attempt=1 event=STEP_DONE msg="fixed: \\"x\\""\nnoise`);
  assert.deepEqual(e, { at: T(2, 1), agent: "fixer", task: "A", event: "STEP_DONE", msg: 'fixed: "x"' });
});

test("report data comes from state and the log, failures first, honest", () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = reportData(ctx.store.load(), { logText: readFileSync(ctx.logger.file, "utf8"), chaosKills: [{ at: T(3, 10) }] });
  assert.equal(d.headline, "45 → 38 issues, 2 merged, 1 crash survived");
  assert.deepEqual(d.fixed.map((f) => [f.id, f.pr, f.verified]), [["M1", 3, "fixed"], ["M2", 4, "still_open"], ["R1", 9, null]]);
  assert.equal(d.fixed[1].url, "https://github.com/lohith047/hackathon-starter/pull/4");
  const failures = d.failures.map((f) => f.what).join("\n");
  assert.match(failures, /H1/);
  assert.match(failures, /M2 merged but still open on master/);
  assert.match(failures, /PATROL_ERROR at 04:00/);
  const needs = d.needsYou.map((x) => `${x.what} | ${x.why}`).join("\n");
  assert.match(needs, /PR #9 .*T2 fix with a green gate, waiting for review/);
  assert.match(needs, /S1 \| CI workflow file/);
  assert.doesNotMatch(needs, /S2/, "run-limit deferrals are not a human's job");
  assert.deepEqual(d.chaos, [{ killedAt: T(3, 10), killed: "killing worker pid 7 and its whole process tree after 300s", resumedAt: T(3, 11), resumed: "night 2026-12-19 in phase fixing" }]);
  assert.ok(!d.timeline.some((e) => e.msg === "before this night"), "events outside the shift are left out");
  assert.equal(d.numbers.tokens.costUsd, 0.15);
});

test("Markdown, HTML and Discord renderings", () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = reportData(ctx.store.load(), { logText: readFileSync(ctx.logger.file, "utf8"), chaosKills: [{ at: T(3, 10) }] });
  const md = renderMarkdown(d, "Quiet shift.");
  assert.match(md, /^# Night Crew morning report — 2026-12-19\n\n## 45 → 38 issues, 2 merged, 1 crash survived/);
  assert.ok(md.indexOf("## What went wrong") < md.indexOf("## Fixed"), "failures come first");
  assert.match(md, /\[#3\]\(https:\/\/github.com\/lohith047\/hackathon-starter\/pull\/3\) \| T1 .*\| yes \|/);
  assert.match(md, /\| 03:10 \| 03:11 \| night 2026-12-19 in phase fixing \|/);
  assert.match(md, /five_hour limit, resets 2026-12-19T04:00:00.000Z; paused until 04:02 UTC/);
  assert.match(md, /about \$0\.1500/);

  const html = renderHtml(d, "Quiet <shift>.");
  assert.match(html, /<meta name="viewport"/);
  assert.doesNotMatch(html, /<script|<link|src=|@import|url\(/, "self-contained: no external assets");
  assert.match(html, /Quiet &lt;shift&gt;\./);
  assert.match(html, /public\/a &lt;b&gt;\.html/, "state text is escaped");
  assert.match(html, /class="seg" style="width:64\.44%;background:#d9534f"/, "before/after bar is proportional");
  assert.match(html, /ev-chaos_kill/);

  const discord = renderDiscord(d);
  assert.ok(discord.length < 2000);
  assert.match(discord, /^\*\*Night Crew 2026-12-19: 45 → 38 issues, 2 merged, 1 crash survived\*\*/);
  assert.match(discord, /Needs review: \*\*3\*\*/);
  assert.equal(discord.split("\n").filter((l) => l.startsWith("•")).length, 5);
});

test("an empty night still renders honestly", () => {
  const { ctx } = makeCtx();
  const d = reportData(ctx.store.load());
  assert.equal(d.headline, "? → ? issues, 0 merged, 0 crashes survived");
  const md = renderMarkdown(d, FALLBACK_NARRATIVE);
  for (const s of ["Nothing failed tonight.", "No fixes landed tonight.", "Nothing is waiting for you.", "No chaos kills tonight.", "No Claude plan limits hit.", "not recorded"]) assert.ok(md.includes(s), s);
  const html = renderHtml(d, FALLBACK_NARRATIVE);
  assert.match(html, /No fixes landed tonight/);
  assert.match(html, /not recorded/);
});

test("the narrative never carries a number from the model", () => {
  assert.equal(sanitizeNarrative("We merged 7 fixes. The coffee ran out around three. Hand-off is clean, the board is quieter."), "Hand-off is clean, the board is quieter.");
  assert.equal(sanitizeNarrative("42"), FALLBACK_NARRATIVE);
  assert.equal(sanitizeNarrative(null), FALLBACK_NARRATIVE);
  const { ctx } = makeCtx();
  seedNight(ctx);
  const facts = factsInWords(reportData(ctx.store.load(), { logText: readFileSync(ctx.logger.file, "utf8"), chaosKills: [{ at: T(3, 10) }] }));
  assert.doesNotMatch(facts.replace(/^.*?: /gm, ""), /\d/, "the agent is told the night without numbers");
});

test("writeNarrative runs the Reporter agent (no tools) and records its tokens", async () => {
  const model = functionModel({ id: "m", respond: () => ({ content: "Long night. We got 7 merged. The day shift inherits a tidier repo.", usage: { inputTokens: 40, outputTokens: 12 } }) });
  const { ctx } = makeCtx({ model });
  seedNight(ctx);
  const text = await writeNarrative(ctx, reportData(ctx.store.load()));
  assert.equal(text, "Long night. The day shift inherits a tidier repo.");
  assert.ok(model.requests[0].messages[0].content.startsWith("You are Reporter"));
  assert.deepEqual(model.requests[0].tools ?? [], []);
  assert.ok(ctx.store.load().usage.calls.some((c) => c.agent === "reporter" && c.inputTokens === 40));
  const broken = makeCtx({ model: functionModel({ id: "x", respond: () => new Error("down") }) });
  await assert.rejects(writeNarrative(broken.ctx, reportData(broken.ctx.store.load())), /reporter agent/);
});

test("generateReport writes both files, posts to Discord once and is safe to repeat", async () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const posts = [];
  ctx.clients.discord = { send: async (content) => (posts.push(content), { sent: true }) };
  let voiceCalls = 0;
  const voice = async () => (voiceCalls += 1, "Tired, proud, done.");
  const first = await generateReport(ctx, { voice });
  assert.ok(existsSync(first.files.md) && existsSync(first.files.html));
  assert.match(readFileSync(first.files.md, "utf8"), /> Tired, proud, done\./);
  assert.equal(first.discord.sent, true);
  const s = ctx.store.load();
  assert.equal(s.phase, "done");
  assert.ok(s.report.discordPostedAt && s.report.generatedAt);
  assert.equal(s.report.files.html, "runs/reports/morning-2026-12-19.html");

  const again = await generateReport(ctx, { voice });
  assert.deepEqual([posts.length, voiceCalls, again.discord.reason], [1, 1, "already posted"]);
  assert.match(readFileSync(ctx.logger.file, "utf8"), /event=REPORT_POSTED[\s\S]*event=REPORT_WRITTEN/);
});

test("generateReport: a failing voice falls back, a failing post is retried next time", async () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  let ok = false;
  ctx.clients.discord = { send: async () => (ok ? { sent: true } : { sent: false, reason: "HTTP 500" }) };
  const res = await generateReport(ctx, { voice: async () => { throw new Error("haiku down"); } });
  assert.equal(res.narrative, FALLBACK_NARRATIVE);
  assert.equal(ctx.store.load().report.discordPostedAt, undefined);
  ok = true;
  assert.equal((await generateReport(ctx)).discord.sent, true);
  const log = readFileSync(ctx.logger.file, "utf8");
  assert.match(log, /REPORT_VOICE_FAILED msg="haiku down"/);
  assert.match(log, /REPORT_POST_FAILED msg="Discord: HTTP 500"/);
  delete ctx.clients.discord;
  const none = makeCtx();
  none.ctx.store.update((s) => { s.report = null; });
  delete none.ctx.clients.discord;
  assert.equal((await generateReport(none.ctx, { voice: async () => "Fine night." })).discord.reason, "disabled");
  const empty = makeCtx({ withState: false });
  await assert.rejects(generateReport(empty.ctx), /no saved state/);
});

const env = {
  GH_TOKEN: "x".repeat(12),
  TARGET_REPO: "lohith047/hackathon-starter",
  BASE_BRANCH: "master",
  SONAR_ORG: "lohith047",
  SONAR_PROJECT_KEY: "lohith047_hackathon-starter",
  NIGHT_WINDOW_END: "06:30",
  DISCORD_WEBHOOK_URL: "https://example.invalid/hook",
};

test("`report --night` writes the report for that night and posts through the webhook", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-report-cli-"));
  const { ctx } = makeCtx({ root });
  seedNight(ctx);
  const posted = [];
  const fetch = async (_url, init) => (posted.push(JSON.parse(init.body)), { ok: true, status: 204 });
  const model = functionModel({ id: "m", respond: () => ({ content: "Handing over a quieter repo." }) });
  const lines = [];
  assert.equal(await main(["report", "--night", "2026-12-19"], { root, env, out: (l) => lines.push(l), provider: model, fetch }), 0);
  assert.match(lines[0], /45 → 38 issues, 2 merged/);
  assert.match(lines[0], /discord: posted/);
  assert.deepEqual(posted[0].allowed_mentions, { parse: [] });
  assert.ok(existsSync(join(root, "runs", "reports", "morning-2026-12-19.html")));
  await main(["report"], { root, env, out: () => {}, provider: model, fetch });
  assert.equal(posted.length, 1, "posted once per night");
  await assert.rejects(main(["report"], { root: mkdtempSync(join(tmpdir(), "nc-report-none-")), env, provider: model }), /no night to report on/);
});

test("`night` starts fresh: earlier nights are set aside unless a live worker holds the lock", () => {
  const root = mkdtempSync(join(tmpdir(), "nc-fresh-"));
  const { ctx: seeded } = makeCtx({ root });
  seedNight(seeded);
  const ctx = buildContext({ root, env, now: () => new Date(2026, 11, 19, 23, 0) });
  const { today, moved } = startFreshNight(ctx);
  assert.equal(today, "2026-12-19");
  assert.equal(moved.length, 1);
  assert.equal(existsSync(join(root, "runs", "state", "night-2026-12-19.json")), false);
  writeFileSync(ctx.paths.lockFile, JSON.stringify({ pid: process.ppid, startedAt: "2026-12-19T22:00:00.000Z" }));
  assert.throws(() => startFreshNight(ctx), /already running/);
  assert.ok(roleModels);
});
