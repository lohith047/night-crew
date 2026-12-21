import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { FALLBACK_NARRATIVE, factsInWords, sanitizeNarrative, sanitizePunchline, writeNarrative, writePunchline } from "../src/agents/reporter.mjs";
import { compareNights, enrichSkipped, generateReport, heartbeatText, nightEndText, parseLog, patrolIncidents, reportData, repostNote, resumeText, summaryNumbers, tidy } from "../src/crew/report.mjs";
import { BUBBLE_TEXT_WIDTH, MAX_BUBBLE_LINES, comicScript, renderComic, textWidth, wrap } from "../src/report/comic.mjs";
import { isTestPath, issueLabel, ruleShort, topicOf } from "../src/report/rules.mjs";
import { renderDashboard, renderIndex } from "../src/report/dashboard.mjs";
import { COLORS, LIMITS, buildDiscordEmbed, clip, discordPayload, embedColor, embedLength, firstSentence } from "../src/report/embed.mjs";
import { duration, istTime, money, nightDate, shiftText, slug } from "../src/report/format.mjs";
import { main, startFreshNight, buildContext } from "../src/index.mjs";
import { makeCtx, queueTask, sonarIssue } from "./helpers/crew.mjs";

const T = (h, m) => `2026-12-19T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;
const LINKS = { runLog: "https://x/log", trace: null, sonarTarget: "https://x/st", sonarCrew: "https://x/sc", repo: "https://x/repo", index: "https://x/" };

// A finished night as saved state plus its log: two merged fixes, one stopped for review, one ready PR,
// one deliberate chaos test, one Claude-plan pause and one patrol error.
function seedNight(ctx) {
  queueTask(ctx, { id: "M1", status: "merged", step: 10, stepName: "finished", pr: { number: 3, url: "https://github.com/lohith047/hackathon-starter/pull/3" }, verify: { status: "fixed" } });
  queueTask(ctx, { id: "M2", status: "merged", step: 10, stepName: "finished", pr: { number: 4 }, verify: { status: "still_open" }, issue: { key: "M2", rule: "Web:S5254", file: "public/a <b>.html", line: 2, message: "x" } });
  queueTask(ctx, { id: "H1", status: "needs_human_review", reason: "quality gate red after the retry", tier: "T2" });
  queueTask(ctx, { id: "R1", status: "ready", tier: "T2", pr: { number: 9 } });
  ctx.store.update((s) => {
    s.baseline = { at: T(2, 0), total: 45, byType: { VULNERABILITY: 29, CODE_SMELL: 10, BUG: 6 }, bySeverity: {} };
    s.endCounts = { at: T(6, 30), total: 38, byType: { VULNERABILITY: 29, CODE_SMELL: 5, BUG: 4 }, bySeverity: {} };
    s.endedAt = T(6, 30);
    s.windowEnd = T(6, 30);
    s.phase = "reporting";
    s.metrics = { verifiedFixed: 1, verifyFailed: 1, workerResumes: 1, tirionRuns: 4 };
    s.scout.skipped = [
      { issueKey: "S1", reason: "needs_human_review: CI workflow file (.github/**)" },
      { issueKey: "S3", reason: "needs_human_review: CI workflow file (.github/**)", rule: "githubactions:S6505", file: ".github/workflows/build.yml", line: 12, message: "Pin this action" },
      { issueKey: "S2", reason: "deferred: run limit" },
    ];
    s.claudePauses = [{ kind: "five_hour", at: T(3, 0), resetsAt: T(4, 0), until: T(4, 2), taskId: "H1", deferred: false }];
    s.usage.calls = [{ agent: "fixer", at: T(2, 5), model: "claude-haiku-5-5", inputTokens: 1_000_000, outputTokens: 100_000 }];
  });
  mkdirSync(join(ctx.paths.runsDir), { recursive: true });
  appendFileSync(
    ctx.logger.file,
    [
      `${T(1, 0)} [crew] event=NIGHT_START msg="before this night"`,
      `${T(2, 0)} [crew] event=NIGHT_START msg="target=x base=master window_end=2026-12-19T06:30:00.000Z"`,
      `${T(2, 1)} [crew] task=M1 step=1 attempt=1 event=TASK_START msg="T1 rule app.js:42"`,
      `${T(2, 10)} [crew] event=HEARTBEAT msg="queue=1 open_prs=0"`,
      `${T(2, 20)} [crew] task=M1 step=10 attempt=1 event=MERGED msg="PR #3 squash-merged into master (gate green, tests passed); app.js unlocked"`,
      `${T(2, 30)} [crew] task=M1 event=VERIFIED_FIXED msg="verified fixed: M1 is CLOSED on master"`,
      `${T(3, 0)} [fixer] task=H1 event=USAGE_LIMIT msg="Claude plan five_hour limit reached; resets at 04:00"`,
      `${T(3, 10)} [supervisor] event=CHAOS_KILL msg="killing worker pid 7 and its whole process tree after 300s"`,
      `${T(3, 11)} [crew] event=STALE_LOCK msg="worker pid 7 is gone"`,
      `${T(3, 11)} [crew] event=RESUMED msg="night 2026-12-19 in phase fixing; window ends 2026-12-19T06:30:00.000Z"`,
      `${T(3, 20)} [crew] event=HEARTBEAT msg="queue=0 open_prs=2"`,
      `${T(4, 0)} [crew] event=PATROL_ERROR msg="merge X: gh \\"offline\\""`,
      `${T(4, 2)} [crew] event=USAGE_LIMIT_OVER msg="reset"`,
      `${T(6, 30)} [crew] event=NIGHT_END msg="open issues 45 -> 38"`,
      "not a log line",
    ].join("\n") + "\n"
  );
}

const data = (ctx) => reportData(ctx.store.load(), { logText: readFileSync(ctx.logger.file, "utf8"), chaosKills: [{ at: T(3, 10) }] });

test("format helpers show IST and human durations", () => {
  assert.equal(istTime("2026-12-19T17:30:00.000Z"), "23:00");
  assert.equal(istTime(null), "–");
  assert.equal(nightDate("2026-12-19"), "19 Dec 2026");
  assert.equal(duration(6.5 * 3600_000), "6h 30m");
  assert.equal(duration(25 * 60_000), "25m");
  assert.equal(duration(-1), "");
  assert.equal(shiftText("2026-12-19T17:30:00.000Z", "2026-12-20T00:00:00.000Z"), "23:00 → 05:30 IST, 6h 30m");
  assert.equal(shiftText("2026-12-19T17:30:00.000Z", null), "23:00 IST → still running");
  assert.equal(money(0.0404), "$0.04");
  assert.equal(money(0.004), "$0.0040");
  const taken = new Set();
  assert.equal(slug("CI workflow file (.github/**)", taken), "ci-workflow-file-github");
  assert.equal(slug("CI workflow file (.github/**)", taken), "ci-workflow-file-github-2");
  assert.equal(slug("***", taken), "group");
});

test("parseLog reads the documented line format", () => {
  const [e] = parseLog(`${T(2, 1)} [fixer] task=A step=3 attempt=1 event=STEP_DONE msg="fixed: \\"x\\""\nnoise`);
  assert.deepEqual(e, { at: T(2, 1), agent: "fixer", task: "A", event: "STEP_DONE", msg: 'fixed: "x"' });
});

test("report data: headline, honest failures, grouped needs, 5-minute morning, IST timeline", () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = data(ctx);
  assert.equal(d.headline, "45 → 38 issues · 2 merged · 1 chaos test survived");
  assert.equal(d.shift, "07:30 → 12:00 IST, 4h 30m");
  assert.deepEqual(d.fixed.map((f) => [f.id, f.pr, f.verified]), [["M1", 3, "fixed"], ["M2", 4, "still_open"], ["R1", 9, null]]);
  const failures = d.failures.map((f) => f.what).join("\n");
  assert.match(failures, /^controllers\/api\.js:10 · parseInt → Number\.parseInt$/m);
  assert.match(failures, /public\/a <b>\.html:2 · add lang to <html>: merged but still open on master/);
  assert.match(failures, /Patrol error at 09:30 IST/);
  assert.deepEqual(d.needsGroups.map((g) => [g.id, g.items.length]), [["ready-prs", 1], ["stopped-fixes", 1], ["ci-workflow-file-github", 2]]);
  assert.equal(d.needsCount, 4);
  const ci = d.needsGroups[2].items;
  assert.deepEqual(ci[1], { key: "S3", rule: "githubactions:S6505", file: ".github/workflows/build.yml", where: ".github/workflows/build.yml:12", message: "Pin this action", type: null, severity: null, prUrl: null, sonarUrl: "https://sonarcloud.io/project/issues?id=lohith047_hackathon-starter&open=S3" });
  assert.equal(d.actions.length, 3, "at most three actions");
  assert.equal(d.actions[0].text, "Check the stopped fix: controllers/api.js:10 · parseInt → Number.parseInt", "failures come first");
  assert.equal(d.chaos[0].resumedAt, T(3, 11));
  const texts = d.timelineItems.map((e) => e.text).join("\n");
  assert.doesNotMatch(texts, /window ends|window_end/, "no 'window ends' on every row");
  assert.doesNotMatch(texts, /before this night/, "events outside the shift are left out");
  assert.match(texts, /Deliberate chaos test: the supervisor pulled the plug on the worker; back at 08:41 IST, 60s later\./);
  assert.doesNotMatch(texts, /Worker resumed: night/, "the chaos resume is folded into its chaos row");
  assert.match(texts, /2 heartbeats logged through the night/);
  assert.match(texts, /Claude plan pause/);
  assert.match(texts, /Verified fixed by SonarCloud: controllers\/api\.js:10 · parseInt → Number\.parseInt/);
  const merged = d.timelineItems.find((e) => e.kind === "merge");
  assert.deepEqual([merged.text, merged.url, merged.linkText], ["Merged: controllers/api.js:10 · parseInt → Number.parseInt", "https://github.com/lohith047/hackathon-starter/pull/3", "PR #3"]);
  assert.equal(d.endedEarly, false);
  assert.equal(d.numbers.tokens.costUsd, 0.15);
});

test("the 5-minute morning: plain verb-first actions ordered by impact (security, reliability, rest)", () => {
  const { ctx } = makeCtx();
  queueTask(ctx, { id: "R1", status: "ready", tier: "T2", pr: { number: 9 } });
  const skip = (key, reason, rule, file, type, severity) => ({ issueKey: key, reason: `needs_human_review: ${reason}`, rule, file, line: 7, message: "m", type, severity });
  ctx.store.update((s) => {
    s.scout.skipped = [
      skip("S1", "Slow regex; risk of behaviour change.", "javascript:S8786", "config/passport.js", "CODE_SMELL", "MAJOR"),
      skip("B1", "Adding a comparator may change sort order.", "javascript:S2871", "config/token-revocation.js", "BUG", "CRITICAL"),
      skip("C1", "CI workflow file (.github/**)", "githubactions:S8233", ".github/workflows/x.yml", "VULNERABILITY", "MAJOR"),
      skip("U1", "Request URL validation changes outbound behaviour; needs design decision.", "jssecurity:S8476", "controllers/api.js", "VULNERABILITY", "MINOR"),
      skip("U2", "Request URL validation changes outbound behaviour; needs design decision.", "jssecurity:S5144", "controllers/api.js", "VULNERABILITY", "MAJOR"),
      skip("U3", "SSRF fix needs an allowlist.", "jssecurity:S8476", "controllers/ai.js", "VULNERABILITY", "MINOR"),
      skip("T1x", "test code", "javascript:S9383", "test/tools/start.js", "BUG", "MAJOR"),
    ];
  });
  const d = reportData(ctx.store.load());
  assert.deepEqual(d.actions.map((a) => [a.text, a.url]), [
    ["Review PR #9: controllers/api.js:10 · parseInt → Number.parseInt", "https://github.com/lohith047/hackathon-starter/pull/9"],
    ["Review 3 URL-validation security issues (SSRF risk)", "#needs-request-url-validation-changes-outbound"],
    ["Look at 1 CI-workflow warning (Night Crew never edits .github/)", "#needs-ci-workflow-file-github"],
  ]);
  assert.equal(d.actions[1].detail, "in controllers/api.js, controllers/ai.js");
  for (const a of d.actions) {
    assert.match(a.text, /^(Review|Look at|Check|Merge or close) /, "verb first");
    assert.doesNotMatch(a.text, /\*|needs_human_review|;|Request URL validation changes/, "no globs or raw reasons");
  }
  const empty = reportData(makeCtx().ctx.store.load());
  assert.deepEqual(empty.actions, []);
  assert.match(renderDashboard(empty, { narrative: "n", links: LINKS }), /Nothing needs you this morning\./);
});

test("dashboard: one self-contained page with every section in order", () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = data(ctx);
  d.compared = compareNights(summaryNumbers(d), { night: "2026-12-18", after: 40, merged: 5, verifiedFixed: 5, failures: 0, needsYou: 30, crashesSurvived: 1, costUsd: 0.03 });
  const html = renderDashboard(d, { narrative: "Quiet <shift>.", punchline: "Coffee did the heavy lifting.", links: { ...LINKS, trace: "https://x/trace" } });
  const order = ["header", "headline", "morning", "numbers", "issues", "wrong", "fixed", "needs", "comic", "timeline", "compared", "footer"];
  const at = order.map((id) => html.indexOf(`id="${id}"`));
  assert.ok(at.every((i) => i > 0), `missing a section: ${order.filter((_, k) => at[k] < 0)}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, "sections are in the requested order");
  assert.match(html, /Night Crew · Night of 19 Dec 2026/);
  assert.match(html, /07:30 → 12:00 IST, 4h 30m/);
  assert.match(html, /<h1>45 → 38 issues · 2 merged · 1 chaos test survived<\/h1>/);
  assert.match(html, /Quiet &lt;shift&gt;\./, "model text is escaped");
  assert.match(html, /public\/a &lt;b&gt;\.html:2/, "state text is escaped");
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.doesNotMatch(html, /<script|<link|src=|@import|url\(/, "self-contained: no scripts, no external assets");
  assert.match(html, /class="seg" style="width:64\.44%;background:#e63946"/, "before/after bar is proportional");
  assert.match(html, /Code smells: 10 → 5 <span class="ok">\(-5\)<\/span>/);
  assert.match(html, /<details id="needs-ci-workflow-file-github"><summary>CI workflow file \(\.github\/\*\*\) <span class="count">\(2\)<\/span><\/summary>/);
  assert.match(html, /<code>githubactions:S6505<\/code> · <code>\.github\/workflows\/build\.yml:12<\/code> — <a href="https:\/\/sonarcloud\.io\/project\/issues\?id=lohith047_hackathon-starter&amp;open=S3">SonarCloud ↗<\/a>/);
  assert.match(html, /✓ verified/);
  assert.match(html, /✗ still open/);
  assert.match(html, /deliberate chaos tests survived/);
  assert.doesNotMatch(html.replace(/crashes? recovered|chaos tests (\+|and) crashes/gi, ""), />[^<]*\bcrashes survived/i, "chaos kills are never just 'crashes'");
  assert.match(html, /Against the night of 18 Dec 2026, from Omega memory\./);
  assert.match(html, /Log timestamps are UTC; this page shows IST\./);
  assert.match(html, /href="https:\/\/x\/trace">Omega trace/);
  assert.match(html, /Merged: controllers\/api\.js:10 · parseInt → Number\.parseInt · <a href="https:\/\/github\.com\/lohith047\/hackathon-starter\/pull\/3">PR #3<\/a>/);
  assert.match(html, /\.comic\{display:grid;grid-template-columns:1fr;/, "one panel per row on a phone");
  assert.match(html, /@media \(min-width:600px\)\{\.comic\{grid-template-columns:repeat\(2,1fr\)/);
  assert.match(html, /<meta name="nc-headline" content="45 → 38 issues · 2 merged · 1 chaos test survived">/);
});

test("dashboard edge cases: an empty night, no trace, no previous night", () => {
  const { ctx } = makeCtx();
  const d = reportData(ctx.store.load());
  assert.equal(d.headline, "? → ? issues · 0 merged");
  assert.equal(d.endedEarly, true, "no end recorded: the night crashed out");
  const html = renderDashboard(d, { narrative: FALLBACK_NARRATIVE, links: LINKS });
  for (const s of ["Nothing failed tonight.", "No fixes landed tonight.", "Nothing is waiting for you.", "not recorded", "Nothing was logged during the shift."]) assert.ok(html.includes(s), s);
  assert.doesNotMatch(html, /id="compared"/);
  assert.doesNotMatch(html, /Omega trace/);
  assert.doesNotMatch(html, /class="punchline"/);
});

test("comic: four panels with the night's numbers in the bubbles", () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = data(ctx);
  const s = comicScript(d);
  assert.equal(s.clockIn, "45 issues on the board. Coffee's hot.");
  assert.equal(s.work, "Fixed 3: 2 merged, 1 ready. 3 went wrong.");
  assert.equal(s.chaos, "Unplugged 1 time. Came back 1 time.");
  assert.equal(s.handover, "38 left, 4 need you, 3 went wrong. Your shift.");
  const svg = renderComic(d, { punchline: "Coffee did the heavy lifting." });
  assert.equal((svg.match(/<svg class="panel"/g) ?? []).length, 4);
  for (const [i, text] of [[1, s.clockIn], [2, s.work], [3, s.chaos], [4, s.handover]]) {
    assert.ok(svg.includes(`<title id="comic-p${i}-t">`) && svg.includes(text.replace(/'/g, "&#39;")), `panel ${i} alt text carries ${text}`);
  }
  assert.match(svg, /Clock-in at 07:30 IST/);
  assert.match(svg, /fill="#e63946" stroke="#ffffff"/, "failures put a red badge on Tirion");
  assert.match(svg, /M1 3 L17 3 L9 15/, "a Claude-plan pause shows the waiting hourglass");
  assert.match(svg, /<polygon points="150,118/, "chaos shows the lightning bolt");
  assert.match(svg, /<p class="punchline">“Coffee did the heavy lifting\.”<\/p>/);
  const fonts = [...svg.matchAll(/font-size="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...fonts) >= 14, "no text below 14 units; panels are ~150px wide on a phone");
});

test("comic edge cases: nothing merged, ready only, zero chaos, real crashes only", () => {
  const empty = reportData(makeCtx().ctx.store.load());
  const s = comicScript(empty);
  assert.equal(s.work, "Nothing landed tonight.");
  assert.equal(s.chaos, "Not a single hiccup.");
  assert.equal(s.clockIn, "? issues on the board. Coffee's hot.");
  assert.deepEqual(s.variants, { nothingLanded: true, failures: false, paused: false, quiet: true });
  const svg = renderComic(empty);
  assert.match(svg, /z z/, "a quiet panel instead of the lightning");
  assert.doesNotMatch(svg, /<polygon points="150,118/);
  assert.match(svg, /M15 25 q5 -4 10 0/, "worried faces when nothing landed");

  const ready = makeCtx();
  queueTask(ready.ctx, { id: "R1", status: "ready", pr: { number: 9 } });
  assert.equal(comicScript(reportData(ready.ctx.store.load())).work, "Fixed 1. All waiting for your review.");

  const crashed = makeCtx();
  appendFileSync(crashed.ctx.logger.file, `${T(2, 30)} [supervisor] event=WORKER_EXITED msg="worker pid 8 exited with 1; restarting"\n`);
  const cd = reportData(crashed.ctx.store.load(), { logText: readFileSync(crashed.ctx.logger.file, "utf8") });
  assert.equal(comicScript(cd).chaos, "Fell over 1 time. Got back up.");
  assert.equal(cd.headline, "? → ? issues · 0 merged · 1 crash recovered");
  assert.deepEqual(wrap("aa bb cc dd", textWidth("aa bb")), ["aa bb", "cc dd"]);
});

test("Discord embed: title, dashboard url, colour, linked morning, inline fields, footer", () => {
  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = data(ctx);
  const e = buildDiscordEmbed(d, { narrative: "Long night, steady hands. More words here.", pageUrl: "https://lohith047.github.io/night-crew/nights/2026-12-19.html" });
  assert.equal(e.title, "45 → 38 issues · 2 merged · 1 chaos test survived");
  assert.equal(e.url, "https://lohith047.github.io/night-crew/nights/2026-12-19.html");
  assert.equal(e.color, COLORS.amber, "failures make it amber");
  assert.match(e.description, /^Long night, steady hands\.\n\n\*\*Your 5-minute morning\*\*\n• \[Check the stopped fix/);
  assert.match(e.description, /\(https:\/\/lohith047\.github\.io\/night-crew\/nights\/2026-12-19\.html#wrong\)/, "anchors become absolute links");
  assert.deepEqual(e.fields.map((f) => [f.name, f.value, f.inline]), [["Issues", "45 → 38", true], ["Merged", "2", true], ["Verified fixed", "1", true], ["Chaos tests survived", "1", true], ["Needs you", "4", true], ["Cost", "$0.15", true]]);
  assert.equal(e.footer.text, "Night Crew · Omega + Tirion + SonarQube · 07:30 → 12:00 IST, 4h 30m");
  const note = buildDiscordEmbed(d, { narrative: "x.", pageUrl: "u", footerNote: "(re-post: new format)" });
  assert.match(note.footer.text, /· \(re-post: new format\)$/);
  assert.deepEqual(discordPayload(e).allowed_mentions, { parse: [] });
});

test("Discord embed colours and limits", () => {
  const base = { failures: [], numbers: { prs: { merged: 2 } }, needsCount: 5, endedEarly: false };
  assert.equal(embedColor(base), COLORS.green);
  assert.equal(embedColor({ ...base, numbers: { prs: { merged: 0 } } }), COLORS.amber);
  assert.equal(embedColor({ ...base, numbers: { prs: { merged: 0 } }, needsCount: 0 }), COLORS.grey);
  assert.equal(embedColor({ ...base, endedEarly: true }), COLORS.red);
  assert.equal(clip("abcdef", 4), "abc…");
  assert.equal(firstSentence("One. Two."), "One.");
  assert.equal(firstSentence("no stop"), "no stop");

  const { ctx } = makeCtx();
  seedNight(ctx);
  const d = data(ctx);
  d.headline = "H".repeat(400);
  d.shift = "S".repeat(3000);
  d.actions = [{ text: "x".repeat(3000), url: "#a" }, { text: "[y]".repeat(1500), url: "https://b" }, { text: "z".repeat(3000), url: null }];
  const e = buildDiscordEmbed(d, { narrative: "N".repeat(5000), pageUrl: "https://p" });
  assert.equal(e.title.length, LIMITS.title);
  assert.ok(e.description.length <= LIMITS.description);
  assert.ok(e.footer.text.length <= LIMITS.footer);
  assert.ok(e.fields.every((f) => f.value.length <= LIMITS.fieldValue));
  assert.ok(embedLength(e) <= LIMITS.total, `total ${embedLength(e)}`);
});

test("the Discord client posts embeds with mentions off and never leaks the webhook URL", async () => {
  const { createDiscordClient } = await import("../src/clients/discord.mjs");
  const bodies = [];
  const hook = "https://example.invalid/hook/" + "secret";
  const client = createDiscordClient({ webhookUrl: hook, fetch: async (_u, init) => (bodies.push(JSON.parse(init.body)), { ok: true, status: 204 }) });
  assert.deepEqual(await client.send({ embeds: [{ title: "t" }] }), { sent: true });
  assert.deepEqual(bodies[0], { embeds: [{ title: "t" }], allowed_mentions: { parse: [] } });
  const failing = createDiscordClient({ webhookUrl: hook, fetch: async () => ({ ok: false, status: 400 }) });
  const res = await failing.send({ embeds: [] });
  assert.equal(JSON.stringify(res).includes("secret"), false);
});

test("the narrative and the punchline never carry a number from the model", () => {
  assert.equal(sanitizeNarrative("We merged 7 fixes. The coffee ran out around three. Hand-off is clean, the board is quieter."), "Hand-off is clean, the board is quieter.");
  assert.equal(sanitizeNarrative("42"), FALLBACK_NARRATIVE);
  assert.equal(sanitizeNarrative(null), FALLBACK_NARRATIVE);
  assert.equal(sanitizePunchline('"Coffee did the heavy lifting."'), "Coffee did the heavy lifting.");
  assert.equal(sanitizePunchline("Seven fixes, zero drama."), null);
  assert.equal(sanitizePunchline("3 fixes."), null);
  assert.equal(sanitizePunchline("Done. Dusted."), null, "one sentence only");
  assert.equal(sanitizePunchline("x".repeat(80)), null);
  assert.equal(sanitizePunchline(""), null);
  const { ctx } = makeCtx();
  seedNight(ctx);
  const facts = factsInWords(data(ctx));
  assert.doesNotMatch(facts.replace(/^.*?: /gm, ""), /\d/, "the agent is told the night without numbers");
});

test("writeNarrative and writePunchline run the Reporter agent (no tools) and record tokens", async () => {
  const model = functionModel({ id: "m", respond: () => ({ content: "Long night. We got 7 merged. The day shift inherits a tidier repo.", usage: { inputTokens: 40, outputTokens: 12 } }) });
  const { ctx } = makeCtx({ model });
  seedNight(ctx);
  assert.equal(await writeNarrative(ctx, reportData(ctx.store.load())), "Long night. The day shift inherits a tidier repo.");
  assert.ok(model.requests[0].messages[0].content.startsWith("You are Reporter"));
  assert.deepEqual(model.requests[0].tools ?? [], []);
  assert.ok(ctx.store.load().usage.calls.some((c) => c.agent === "reporter" && c.inputTokens === 40));
  assert.equal(await writePunchline(ctx, reportData(ctx.store.load())), null, "a punchline with a number is dropped");
  const p = makeCtx({ model: functionModel({ id: "p", respond: () => ({ content: "The robots kept the coffee warm." }) }) });
  assert.equal(await writePunchline(p.ctx, reportData(p.ctx.store.load())), "The robots kept the coffee warm.");
  const broken = makeCtx({ model: functionModel({ id: "x", respond: () => new Error("down") }) });
  await assert.rejects(writeNarrative(broken.ctx, reportData(broken.ctx.store.load())), /reporter agent/);
});

test("generateReport writes the dashboard to runs/reports and docs/, posts once, re-posts once", async () => {
  const { ctx, root } = makeCtx();
  seedNight(ctx);
  ctx.config.dashboard = { baseUrl: "https://example.github.io/night-crew" };
  const posts = [];
  ctx.clients.discord = { send: async (payload) => (posts.push(payload), { sent: true }) };
  let voiceCalls = 0;
  const voice = async () => (voiceCalls += 1, "Tired, proud, done. Your shift.");
  const punchlineVoice = async () => "Coffee did the heavy lifting.";
  const first = await generateReport(ctx, { voice, punchlineVoice });
  assert.ok(existsSync(first.files.html));
  assert.equal(first.files.docsPage, join(root, "docs", "nights", "2026-12-19.html"));
  assert.equal(readFileSync(first.files.html, "utf8"), readFileSync(first.files.docsPage, "utf8"));
  assert.match(readFileSync(first.files.html, "utf8"), /Tired, proud, done\./);
  assert.equal(first.url, "https://example.github.io/night-crew/nights/2026-12-19.html");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].embeds[0].url, first.url);
  assert.deepEqual(posts[0].allowed_mentions, { parse: [] });
  assert.ok(!existsSync(join(root, "runs", "reports", "morning-2026-12-19.md")), "no Markdown: the dashboard is the report");
  const s = ctx.store.load();
  assert.equal(s.phase, "done");
  assert.ok(s.report.discordPostedAt && s.report.generatedAt);
  assert.equal(s.report.punchline, "Coffee did the heavy lifting.");
  assert.deepEqual(s.report.files, { html: "runs/reports/morning-2026-12-19.html", docs: "docs/nights/2026-12-19.html" });

  const again = await generateReport(ctx, { voice, punchlineVoice });
  assert.deepEqual([posts.length, voiceCalls, again.discord.reason], [1, 1, "already posted"]);

  const re = await generateReport(ctx, { voice, punchlineVoice, repost: true });
  assert.equal(re.discord.sent, true);
  assert.match(posts[1].embeds[0].footer.text, /\(re-post: new format\)$/);
  assert.equal((await generateReport(ctx, { voice, punchlineVoice, repost: true })).discord.reason, "already re-posted");
  assert.equal(posts.length, 2);
  assert.match(readFileSync(ctx.logger.file, "utf8"), /event=REPORT_POSTED[\s\S]*event=REPORT_REPOSTED/);

  // docs/index.html lists every night, newest first.
  writeFileSync(join(root, "docs", "nights", "2026-12-20.html"), '<meta name="nc-headline" content="9 → 8 issues &amp; more">');
  await generateReport(ctx, { voice, punchlineVoice });
  const index = readFileSync(join(root, "docs", "index.html"), "utf8");
  assert.ok(index.indexOf("Night of 20 Dec 2026") < index.indexOf("Night of 19 Dec 2026"));
  assert.match(index, /9 → 8 issues &amp; more/);
  assert.match(index, /href="nights\/2026-12-19\.html"/);
  assert.match(renderIndex([]), /No nights yet\./);
});

test("a test night is labelled on its page and in the index; official pages and numbers are untouched", async () => {
  const { ctx, root } = makeCtx();
  seedNight(ctx);
  const voice = async () => "Short test.";
  const punchlineVoice = async () => null;
  ctx.clients.discord = { send: async () => ({ sent: true }) };
  mkdirSync(join(root, "docs", "nights"), { recursive: true });
  const official = '<meta name="nc-night" content="2026-12-20"><meta name="nc-headline" content="45 → 38 issues">';
  writeFileSync(join(root, "docs", "nights", "2026-12-20.html"), official);
  const numbersOf = (s) => JSON.stringify([s.startedAt, s.endedAt, s.baseline, s.endCounts, s.metrics, s.usage, s.scout, s.tasks, s.claudePauses]);
  const before = numbersOf(ctx.store.load());
  const res = await generateReport(ctx, { voice, punchlineVoice, label: "Test run" });
  const html = readFileSync(res.files.html, "utf8");
  assert.match(html, /<p class="eyebrow">Night Crew · Test run · 19 Dec 2026<\/p>/);
  assert.match(html, /<title>Night Crew · Test run · 19 Dec 2026<\/title>/);
  assert.match(html, /<meta name="nc-label" content="Test run">/);
  assert.doesNotMatch(html, /Night of 19 Dec 2026/);
  const index = readFileSync(join(root, "docs", "index.html"), "utf8");
  assert.match(index, /<b>Test run · 19 Dec 2026<\/b>/);
  assert.match(index, /<b>Night of 20 Dec 2026<\/b>/);
  assert.equal(readFileSync(join(root, "docs", "nights", "2026-12-20.html"), "utf8"), official, "other nights' pages are never rewritten");
  const after = ctx.store.load();
  assert.equal(after.runLabel, "Test run");
  assert.equal(numbersOf(after), before, "no number in state changes");
  // The label sticks on later regenerations; an empty label removes it.
  await generateReport(ctx, { voice, punchlineVoice });
  assert.match(readFileSync(res.files.html, "utf8"), /Test run · 19 Dec 2026/);
  await generateReport(ctx, { voice, punchlineVoice, label: "" });
  assert.match(readFileSync(res.files.html, "utf8"), /Night Crew · Night of 19 Dec 2026/);
});

test("generateReport: failing voices fall back, a failing post is retried next time, old skips are enriched", async () => {
  const { ctx } = makeCtx({ issues: [sonarIssue("S1", { component: "lohith047_hackathon-starter:.github/workflows/x.yml", line: 3, rule: "githubactions:S7631" })] });
  seedNight(ctx);
  let ok = false;
  ctx.clients.discord = { send: async () => (ok ? { sent: true } : { sent: false, reason: "HTTP 500" }) };
  const res = await generateReport(ctx, { voice: async () => { throw new Error("haiku down"); }, punchlineVoice: async () => { throw new Error("haiku still down"); } });
  assert.equal(res.narrative, FALLBACK_NARRATIVE);
  assert.equal(res.punchline, null);
  assert.equal(ctx.store.load().report.discordPostedAt, undefined);
  const s1 = ctx.store.load().scout.skipped.find((s) => s.issueKey === "S1");
  assert.deepEqual([s1.rule, s1.file, s1.line], ["githubactions:S7631", ".github/workflows/x.yml", 3]);
  assert.equal(await enrichSkipped(ctx), 0, "enrichment happens once");
  ok = true;
  assert.equal((await generateReport(ctx)).discord.sent, true);
  const log = readFileSync(ctx.logger.file, "utf8");
  assert.match(log, /REPORT_VOICE_FAILED msg="haiku down"/);
  assert.match(log, /REPORT_PUNCHLINE_FAILED msg="haiku still down"/);
  assert.match(log, /REPORT_POST_FAILED msg="Discord: HTTP 500"/);

  const down = makeCtx();
  seedNight(down.ctx);
  down.ctx.clients.sonar.listOpenIssues = async () => {
    throw new Error("sonar down");
  };
  assert.equal(await enrichSkipped(down.ctx), 0);
  assert.match(readFileSync(down.ctx.logger.file, "utf8"), /REPORT_ENRICH_FAILED msg="sonar down"/);

  const none = makeCtx();
  delete none.ctx.clients.discord;
  assert.equal((await generateReport(none.ctx, { voice: async () => "Fine night.", punchlineVoice: async () => null })).discord.reason, "disabled");
  const empty = makeCtx({ withState: false });
  await assert.rejects(generateReport(empty.ctx), /no saved state/);
});

test("isTestPath: explicit groups match test directories and test file names only", () => {
  for (const f of ["test/a.js", "src/tests/b.mjs", "x/__tests__/c.ts", "e2e-nokey/d.js", "a/fixtures/e.json", "src/a.spec.js", "src/b.test.mjs", "c.e2e.tsx", "TEST/X.JS"]) assert.equal(isTestPath(f), true, f);
  for (const f of ["src/testing.js", "contest/a.js", "latest.js", "src/spec.js", "a.test.json", "src/test.js", "tests.js", "fixtures.js"]) assert.equal(isTestPath(f), false, f);
});

test("tidy and slug run in linear time on long adversarial input", () => {
  assert.equal(tidy("night x in phase fixing; window ends 2026-12-19T06:30:00.000Z"), "night x in phase fixing");
  assert.equal(tidy("target=a base=master window_end=2026-12-19T06:30:00.000Z"), "target=a base=master");
  assert.equal(tidy("merge X ; ok"), "merge X; ok");
  assert.equal(tidy(null), "");
  assert.equal(slug("--a--b--"), "a-b");
  const t0 = Date.now();
  tidy(`${";".repeat(50_000)}${" ".repeat(50_000)}window${" ".repeat(50_000)}x`);
  tidy("window ".repeat(30_000));
  const long = slug(`${"-".repeat(100_000)}a`);
  slug("!".repeat(200_000));
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
  assert.equal(long, "a");
});

test("report text is plain English: no superstep, fix_1, phase or key=value internals", () => {
  assert.equal(resumeText("from checkpoint superstep 0; next: fix_1; completed: in", "app.js:42 · parseInt → Number.parseInt", { afterChaos: true }), "Resumed app.js:42 · parseInt → Number.parseInt from its checkpoint after the chaos test; finished steps were not redone.");
  assert.equal(resumeText("night 2026-12-19 in phase patrolling", null), "Worker restarted and went back to patrolling where it left off.");
  assert.match(resumeText("interrupted Tirion run: reset --hard + clean -fd", "a"), /half-finished Tirion run was reset/);
  assert.match(resumeText("commit already made before the interruption", "a"), /already landed/);
  assert.match(resumeText("patrol rebase of PR #7 at stage rebased", "a"), /^Resumed the rebase of a where it stopped\.$/);
  assert.equal(resumeText("something new", "a"), "Resumed a.");
  assert.equal(resumeText("worker life 2", null), "Worker restarted and went back to work where it left off.");
  assert.equal(heartbeatText("queue=0 blocked=2 open_prs=1 merges=7 verified_fixed=7 haiku_tokens_in=9 cost_usd=0.1"), "0 queued, 2 waiting on a busy file, 1 open PRs, 7 merged, 7 verified fixed");
  assert.equal(heartbeatText(""), "all quiet");
  assert.equal(nightEndText("open issues 45 -> 38; merged=7 verified_fixed=7 cost_usd=0.04"), "Shift ended: open issues 45 → 38, 7 merged, 7 verified fixed.");
  assert.equal(nightEndText(""), "Shift ended.");

  const { ctx } = makeCtx();
  seedNight(ctx);
  const t = "task=M1 step=3 attempt=1";
  appendFileSync(ctx.logger.file, [
    `${T(3, 12)} [crew] ${t} event=RESUMED msg="from checkpoint superstep 0; next: fix_1; completed: in"`,
    `${T(3, 13)} [fixer] ${t} event=RESUMED msg="interrupted Tirion run: reset --hard + clean -fd in the target clone before rerunning"`,
    `${T(5, 0)} [crew] event=RESUMED msg="night 2026-12-19 in phase patrolling; window ends 2026-12-19T06:30:00.000Z"`,
  ].join("\n") + "\n");
  const d = data(ctx);
  const texts = d.timelineItems.map((e) => e.text).join("\n");
  assert.doesNotMatch(texts, /superstep|\bfix_\d|\bverify_\d|\bphase\b|\b[a-z_]+=\S/i, texts);
  assert.match(texts, /Resumed controllers\/api\.js:10 · parseInt → Number\.parseInt from its checkpoint after the chaos test/);
  assert.match(texts, /Worker restarted and went back to patrolling where it left off\./);
  assert.match(texts, /Shift ended: open issues 45 → 38\./);
  assert.match(texts, /the last one: 0 queued, 2 open PRs\./);
  assert.match(texts, /Claude plan pause: Claude plan five-hour limit reached/);
  const html = renderDashboard(d, { narrative: "n", links: LINKS });
  const timeline = html.slice(html.indexOf('id="timeline"'), html.indexOf('id="footer"'));
  assert.doesNotMatch(timeline, /superstep|fix_1|\bphase\b/);
});

// The official night's shape: merged fixes, two ready T3 PRs, three fixes deferred behind PR #16, and a
// Wi-Fi outage (four patrol errors) that recovered on its own.
function recoveredNight() {
  const { ctx } = makeCtx();
  const issue = (key, file, line, rule) => ({ key, rule, file, line, message: "m" });
  queueTask(ctx, { id: "M1", status: "merged", step: 10, stepName: "finished", pr: { number: 9 }, verify: { status: "fixed" }, issue: issue("M1", "app.js", 42, "javascript:S7773") });
  queueTask(ctx, { id: "R16", tier: "T3", status: "ready", step: 10, stepName: "finished", pr: { number: 16 }, issue: issue("R16", "controllers/api.js", 30, "jssecurity:S5145") });
  queueTask(ctx, { id: "R17", tier: "T3", status: "ready", step: 10, stepName: "finished", pr: { number: 17 }, issue: issue("R17", "controllers/ai.js", 12, "javascript:S5332") });
  for (const n of [1, 2, 3]) queueTask(ctx, { id: `D${n}`, status: "deferred", reason: "night window closed while waiting for PR #16 on controllers/api.js", issue: issue(`D${n}`, "controllers/api.js", 100 + n, "javascript:S7773") });
  ctx.store.update((s) => {
    s.endedAt = T(6, 0);
    s.windowEnd = T(6, 0);
    s.scout.skipped = [{ issueKey: "U1", reason: "needs_human_review: SSRF needs an allowlist", rule: "jssecurity:S5144", file: "controllers/api.js", line: 7, type: "VULNERABILITY", severity: "MAJOR" }];
  });
  const err = (h, m) => `${T(h, m)} [crew] event=PATROL_ERROR msg="fetch: git fetch failed (exit 128): fatal: unable to access 'https://github.com/x/y/'"`;
  appendFileSync(ctx.logger.file, [`${T(2, 0)} [crew] event=NIGHT_START msg="x"`, err(3, 15), err(3, 16), `${T(3, 20)} [crew] event=HEARTBEAT msg="queue=0"`, err(3, 21), err(3, 36), `${T(3, 37)} [scout] event=SCOUT_DONE msg="fetched=38"`].join("\n") + "\n");
  return { ctx, d: reportData(ctx.store.load(), { logText: readFileSync(ctx.logger.file, "utf8") }) };
}

test("patrolIncidents: errors followed by a successful patrol or Scout round are recovered incidents", () => {
  const ev = (h, m, event, msg = "") => ({ at: T(h, m), event, msg, task: null });
  const { recovered, unrecovered } = patrolIncidents([ev(3, 15, "PATROL_ERROR", "unable to access"), ev(3, 36, "PATROL_ERROR", "unable to access"), ev(3, 37, "SCOUT_DONE"), ev(4, 0, "PATROL_ERROR", "gh: boom"), ev(4, 5, "MERGED"), ev(5, 0, "PATROL_ERROR", "x")]);
  assert.deepEqual(recovered.map((i) => i.text), [
    "Network down 08:45–09:06 IST (git could not reach GitHub; 2 patrol errors); crew kept running; patrol succeeded again at 09:07 IST.",
    "Patrol errors at 09:30 IST (1 patrol error); crew kept running; patrol succeeded again at 09:35 IST.",
  ]);
  assert.equal(unrecovered.length, 1, "an error never followed by success stays a failure");
  assert.deepEqual(patrolIncidents([]), { recovered: [], unrecovered: [] });
});

test("recovered patrol errors are incidents, never failures, morning actions or a warning colour", () => {
  const { d } = recoveredNight();
  assert.deepEqual(d.failures, []);
  assert.equal(d.failedFixes, 0);
  assert.deepEqual(d.incidents.map((i) => i.text), ["Network down 08:45–09:06 IST (git could not reach GitHub; 4 patrol errors); crew kept running; patrol succeeded again at 09:07 IST."]);
  assert.deepEqual(d.actions.map((a) => a.text), [
    "Review PR #16: controllers/api.js:30 · log injection",
    "Review PR #17: controllers/ai.js:12 · clear-text http:// URL",
    "Merge or close PR #16 to unblock 3 deferred fixes on controllers/api.js",
  ]);
  assert.equal(d.actions[2].url, "#needs-deferred");
  for (const a of d.actions) assert.doesNotMatch(`${a.text} ${a.detail}`, /network|patrol|incident|error/i);
  assert.equal(embedColor(d), COLORS.green, "merged and nothing failed: green, whatever the incidents");
  const html = renderDashboard(d, { narrative: "n", links: LINKS });
  assert.match(html, /<h2>What went wrong<\/h2><p>Nothing failed tonight\.<\/p>/);
  assert.match(html, /<section id="incidents"><h2>Incidents \(recovered\)<\/h2><ul><li>Network down 08:45–09:06 IST/);
  assert.ok(html.indexOf('id="wrong"') < html.indexOf('id="incidents"') && html.indexOf('id="incidents"') < html.indexOf('id="fixed"'));
  assert.match(html, /class="k-incident">.*Recovered incident: Network down/);
  // Only one stand-alone incident section, and a night without incidents has none.
  assert.doesNotMatch(renderDashboard(reportData(makeCtx().ctx.store.load()), { narrative: "n", links: LINKS }), /id="incidents"/);
});

test("0 failed fixes and recovered patrol errors produce no 'failed' or 'stalled' claim in the narrative", () => {
  const { d } = recoveredNight();
  const facts = factsInWords(d);
  assert.match(facts, /Fixes that failed or stalled: none\./);
  assert.match(facts, /Recovered incidents \(not failures\): the network dropped/);
  const claims = (text) => (text.match(/[^.!?]+[.!?]*/g) ?? []).filter((s) => /\b(fail\w*|stall\w*)\b/i.test(s) && !/\b(no|nothing|none|never|not|without)\b|n't\b/i.test(s));
  assert.deepEqual(claims(facts.replace(/^Fixes that failed or stalled: none\./m, "")), []);
  const model = "Some fixes failed or stalled when the network dropped. Nothing failed in the end, and the crew kept going. The day shift gets a tidier repo.";
  const out = sanitizeNarrative(model, { noFailures: true });
  assert.equal(out, "Nothing failed in the end, and the crew kept going. The day shift gets a tidier repo.");
  assert.deepEqual(claims(out), []);
  assert.match(sanitizeNarrative(model), /Some fixes failed/, "real failures may still be reported when there are some");
});

test("re-post reasons: --repost <reason> sets the footer note", async () => {
  assert.equal(repostNote("report fix"), "(re-post: report fix)");
  assert.equal(repostNote(true), "(re-post: new format)");
  const { ctx } = makeCtx();
  seedNight(ctx);
  const posts = [];
  ctx.clients.discord = { send: async (p) => (posts.push(p), { sent: true }) };
  await generateReport(ctx, { voice: async () => "Fine night.", punchlineVoice: async () => null, repost: "report fix" });
  assert.match(posts[0].embeds[0].footer.text, /· \(re-post: report fix\)$/);
});

test("rule descriptions: short human names, topics and labels", () => {
  assert.equal(ruleShort("javascript:S7773"), "parseInt → Number.parseInt");
  assert.equal(ruleShort("x:S1", "Remove this `useless` assignment to variable foo, which is never read again later."), "Remove this useless assignment to variable foo,…");
  assert.equal(ruleShort("x:S1", "Short one."), "Short one");
  assert.equal(ruleShort("x:S1"), "x:S1");
  assert.equal(issueLabel({ file: "app.js", line: 42, rule: "javascript:S7773" }), "app.js:42 · parseInt → Number.parseInt");
  assert.equal(issueLabel({ rule: "Web:S5254" }), "add lang to <html>");
  assert.equal(topicOf({ file: ".github/workflows/a.yml", rule: "jssecurity:S5144" }), "ci");
  assert.equal(topicOf({ file: "test/a.js", rule: "jssecurity:S5144" }), "tests");
  assert.equal(topicOf({ file: "src/a.spec.js" }), "tests");
  assert.equal(topicOf({ file: "a.js", rule: "jssecurity:S5144" }), "url-validation");
  assert.equal(topicOf({ file: "a.js", rule: "x:S9" }), "rule:x:S9");
});

test("the narrative never says crash without chaos, describes chaos as deliberate, and keeps to three sentences", () => {
  const samples = [
    "The worker was killed or crashed and came back. Rough night. The board is quieter.",
    "We survived every deliberate chaos test without a crash. Fixes landed. The repo is tidier. Coffee is on. Your shift.",
    "Crashes everywhere tonight.",
    "Steady shift. Nothing broke.",
  ];
  for (const text of samples) {
    const out = sanitizeNarrative(text);
    if (/crash/i.test(out)) assert.match(out, /chaos/i, out);
    assert.ok((out.match(/[.!?](\s|$)/g) ?? []).length <= 3, out);
  }
  assert.equal(sanitizeNarrative(samples[1]), "We survived every deliberate chaos test without a crash. Fixes landed. The repo is tidier.");
  assert.equal(sanitizeNarrative(samples[0]), "Rough night. The board is quieter.");
  const { ctx } = makeCtx();
  seedNight(ctx);
  const facts = factsInWords(data(ctx));
  assert.match(facts, /Deliberate chaos tests: a few\. The supervisor unplugged the worker on purpose, as planned/);
  assert.doesNotMatch(facts, /killed or crashed|Real, unplanned crashes/);
  assert.match(factsInWords(reportData(makeCtx().ctx.store.load())), /Deliberate chaos tests: none tonight\./);
});

test("no raw SonarCloud issue key reaches the timeline, the actions or the failures", () => {
  const K = (n) => `AaKJ8Uf4GQfYWVPx4Oz${n}`;
  const { ctx } = makeCtx();
  const issue = (n, file, line, rule) => ({ key: K(n), rule, file, line, message: "m" });
  queueTask(ctx, { id: K("u"), issue: issue("u", "app.js", 42, "javascript:S7773"), status: "merged", step: 10, stepName: "finished", pr: { number: 2 }, verify: { status: "fixed" } });
  queueTask(ctx, { id: K("v"), issue: issue("v", "app.js", 43, "javascript:S7773"), status: "needs_human_review", reason: `gate red on ${K("v")}` });
  queueTask(ctx, { id: K("w"), issue: issue("w", "app.js", 44, "javascript:S7773"), status: "ready", pr: { number: 4 } });
  ctx.store.update((s) => {
    s.scout.skipped = [{ issueKey: K("x"), reason: "needs_human_review: CI workflow file (.github/**)", rule: "githubactions:S8233", file: ".github/workflows/a.yml", line: 3, type: "VULNERABILITY", severity: "MAJOR" }];
    s.endedAt = T(6, 0);
  });
  const t = (id) => `task=${id} step=1 attempt=1`;
  appendFileSync(ctx.logger.file, [
    `${T(2, 1)} [crew] ${t(K("u"))} event=TASK_START msg="T1 javascript:S7773 app.js:42"`,
    `${T(2, 2)} [crew] ${t(K("u"))} event=MERGED msg="PR #2 squash-merged"`,
    `${T(2, 3)} [crew] ${t(K("u"))} event=VERIFIED_FIXED msg="verified fixed: ${K("u")} is CLOSED on master"`,
    `${T(2, 4)} [fixer] ${t(K("v"))} event=TASK_STOPPED msg="needs_human_review: gate red on ${K("v")}"`,
    `${T(2, 5)} [verifier] ${t(K("w"))} event=TASK_READY msg="ready: gate green"`,
    `${T(2, 6)} [crew] ${t(K("w"))} event=RESUMED msg="patrol rebase of ${K("w")}"`,
    `${T(2, 7)} [crew] ${t(K("w"))} event=MERGE_FAILED msg="not mergeable ${K("x")}"`,
    `${T(2, 8)} [crew] event=HEARTBEAT msg="queue=0 last=${K("x")}"`,
  ].join("\n") + "\n");
  const d = reportData(ctx.store.load(), { logText: readFileSync(ctx.logger.file, "utf8") });
  const shown = [...d.timelineItems.map((e) => `${e.text} ${e.linkText ?? ""}`), ...d.actions.flatMap((a) => [a.text, a.detail ?? ""]), ...d.failures.flatMap((f) => [f.what, f.why])].join("\n");
  assert.doesNotMatch(shown, /AaKJ8Uf4GQfYWVPx4Oz/, shown);
  assert.match(shown, /Started app\.js:42 · parseInt → Number\.parseInt \(T1\)/);
  assert.match(shown, /Stopped: app\.js:43 · parseInt → Number\.parseInt — needs a human: gate red on app\.js:43/);
  assert.match(shown, /Merge failed at 07:37 IST \(app\.js:44 · parseInt → Number\.parseInt\)/);
  assert.match(shown, /the last one: 0 queued\./);
  assert.equal(d.timelineItems.find((e) => e.kind === "task" && e.text.startsWith("Ready")).linkText, "PR #4");
});

function comicData(n, { failures = false, paused = false } = {}) {
  const many = (k) => Array.from({ length: k }, () => ({ resumedAt: "2026-12-19T03:00:00.000Z" }));
  return {
    numbers: { prs: { merged: n, ready: n }, baseline: { total: n }, endCounts: { total: n } },
    fixed: many(n * 2),
    failures: failures ? many(n) : [],
    pauses: paused ? [{}] : [],
    chaosTests: n,
    chaos: many(n),
    crashes: n,
    needsCount: n,
    startedAt: "2026-12-19T17:30:00.000Z",
  };
}

test("comic: every bubble fits inside its bubble for 1-, 2- and 3-digit numbers", () => {
  for (const n of [1, 22, 333]) {
    for (const variant of [{}, { failures: true }, { paused: true }, { failures: true, paused: true }]) {
      const d = comicData(n, variant);
      const s = comicScript(d);
      const svg = renderComic(d);
      for (const text of [s.clockIn, s.work, s.chaos, s.handover]) {
        const lines = wrap(text);
        assert.ok(lines.length <= MAX_BUBBLE_LINES, `${n} ${JSON.stringify(variant)}: "${text}" needs ${lines.length} lines`);
        for (const l of lines) assert.ok(textWidth(l) <= BUBBLE_TEXT_WIDTH, `"${l}" is ${textWidth(l)} wide`);
      }
      const spans = (svg.match(/<tspan /g) ?? []).length;
      assert.equal(spans, [s.clockIn, s.work, s.chaos, s.handover].reduce((k, t) => k + wrap(t).length, 0), "no bubble line is dropped");
    }
  }
  assert.equal(comicScript(comicData(1, { paused: true })).work, "Fixed 2: 1 merged, 1 ready. Waited out a plan limit.");
});

test("comic: the Tirion label sits inside panel 2", () => {
  for (const d of [comicData(3), reportData(makeCtx().ctx.store.load())]) {
    const svg = renderComic(d);
    const panel2 = svg.slice(svg.indexOf('data-panel="2"'), svg.indexOf('data-panel="3"'));
    const height = Number(/viewBox="0 0 200 (\d+)"/.exec(svg)[1]);
    const dy = Number(/<g transform="translate\(0 (\d+)\)">/.exec(panel2)[1]);
    const y = Number(/y="([\d.]+)" font-size="16"[^>]*>Tirion</.exec(panel2)[1]);
    assert.ok(y + dy + 4 <= height, `label baseline ${y + dy} in a ${height}-high panel`);
  }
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

test("`report --night` writes the dashboard and posts the embed; `--repost` re-posts once", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-report-cli-"));
  const { ctx } = makeCtx({ root });
  seedNight(ctx);
  const posted = [];
  const fetch = async (_url, init) => (posted.push(JSON.parse(init.body)), { ok: true, status: 204 });
  const model = functionModel({ id: "m", respond: () => ({ content: "Handing over a quieter repo." }) });
  const lines = [];
  assert.equal(await main(["report", "--night", "2026-12-19"], { root, env, out: (l) => lines.push(l), provider: model, fetch }), 0);
  assert.match(lines[0], /45 → 38 issues · 2 merged/);
  assert.match(lines[0], /https:\/\/lohith047\.github\.io\/night-crew\/nights\/2026-12-19\.html/);
  assert.match(lines[0], /discord: posted/);
  assert.equal(posted[0].embeds.length, 1);
  assert.deepEqual(posted[0].allowed_mentions, { parse: [] });
  assert.ok(existsSync(join(root, "docs", "nights", "2026-12-19.html")));
  await main(["report"], { root, env, out: () => {}, provider: model, fetch });
  assert.equal(posted.length, 1, "posted once per night");
  const re = [];
  await main(["report", "--night", "2026-12-19", "--repost"], { root, env: { ...env, DASHBOARD_BASE_URL: "https://pages.example/nc" }, out: (l) => re.push(l), provider: model, fetch });
  assert.match(re[0], /discord: re-posted/);
  assert.equal(posted[1].embeds[0].url, "https://pages.example/nc/nights/2026-12-19.html");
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
});
