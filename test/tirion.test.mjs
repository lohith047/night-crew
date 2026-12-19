import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backoffMs, buildTirionArgs, claudeLimitOf, classifyTirionRun, createTirionClient, parseAnswer, readResultFile } from "../src/clients/tirion.mjs";
import { fakeExec } from "./helpers/fakes.mjs";

// Shape of a real result-json from the step 0 probe, trimmed.
const success = {
  schema_version: 1,
  session_id: "sess_12b9aeadf2ff2ae1",
  outcome: { status: "completed" },
  exit_code: 0,
  exit_classification: "success",
  final_text: "OK",
  stop_reason: "end_turn",
  permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
  usage: { turn: { provider_requests: [{ requested_model: "claude-sonnet-5-5", served_model: "claude-sonnet-5-5" }] } },
};

const paths = { cwd: "C:/w/hs", promptFile: "p.md", resultFile: "r.json", answerFile: "a.md" };

test("buildTirionArgs runs headless, unattended and bounded", () => {
  const args = buildTirionArgs({ ...paths, model: "claude-sonnet-5-5", timeoutSeconds: 900, outputSchemaFile: "s.json" });
  const pairs = Object.fromEntries(args.flatMap((a, i) => (a.startsWith("-") ? [[a, args[i + 1]]] : [])));
  assert.equal(pairs["-C"], "C:/w/hs");
  assert.equal(pairs["--prompt"], "@p.md");
  assert.equal(pairs["--mode"], "build");
  assert.equal(pairs["--prompt-permission-mode"], "fail-on-ask");
  assert.equal(pairs["--format"], "result-json");
  assert.equal(pairs["--result-file"], "r.json");
  assert.equal(pairs["-o"], "a.md");
  assert.equal(pairs["--timeout"], "900");
  assert.equal(pairs["--build-base-model"], "claude-sonnet-5-5");
  assert.equal(pairs["--output-schema"], "@s.json");
  assert.ok(!args.includes("--model"));
  const bare = buildTirionArgs({ ...paths, timeoutSeconds: 60 });
  assert.ok(!bare.includes("--build-base-model") && !bare.includes("--output-schema"));
});

test("classify: success, limits, interruptions, invocation errors and failures", () => {
  const cases = [
    [{ exitCode: 0, result: success }, "continue", "success"],
    [{ exitCode: 0, result: null }, "continue", "success"],
    [{ exitCode: 0, result: { exit_classification: "partial" } }, "needs_human_review", "unexpected_classification"],
    [{ exitCode: 75 }, "pause", "connection_lost"],
    [{ exitCode: 1, result: { exit_classification: "provider_rate_limited" } }, "pause", "usage_limit"],
    [{ exitCode: 1, result: { outcome: { status: "failed", error: "Usage limit reached for claude-plan" } } }, "pause", "usage_limit"],
    [{ exitCode: 1, stderr: "HTTP 429 Too Many Requests" }, "pause", "usage_limit"],
    [{ exitCode: 143, result: { outcome: { status: "timed_out" } } }, "rerun", "interrupted"],
    [{ exitCode: 130 }, "rerun", "interrupted"],
    [{ exitCode: 2, stderr: "unexpected argument" }, "abort", "invocation_error"],
    [{ exitCode: 3 }, "abort", "invocation_error"],
    [{ exitCode: 1, result: { outcome: { status: "failed" }, error: "cli: --output-schema is not supported for provider `claude_code`" } }, "abort", "invocation_error"],
    [{ exitCode: 1, result: { outcome: { status: "failed" }, error: "provider: rate limit exceeded, retry after 60s" } }, "pause", "usage_limit"],
    [{ exitCode: 1, result: { permissions: { denied: 1 } } }, "needs_human_review", "permission_denied"],
    [{ exitCode: 1, stderr: "model refused" }, "needs_human_review", "failed"],
    [{ exitCode: null }, "needs_human_review", "failed"],
  ];
  for (const [input, action, kind] of cases) {
    assert.deepEqual(classifyTirionRun(input), { action, kind }, JSON.stringify(input));
  }
});

test("a successful run never pauses even if the answer mentions quotas", () => {
  assert.equal(classifyTirionRun({ exitCode: 0, result: { ...success, final_text: "fixed the quota check" } }).action, "continue");
});

test("backoff doubles and is capped at 30 minutes", () => {
  assert.equal(backoffMs(0), 60_000);
  assert.equal(backoffMs(1), 120_000);
  assert.equal(backoffMs(10), 30 * 60_000);
  assert.equal(backoffMs(-3), 60_000);
});

test("parseAnswer reads plain text, JSON and fenced JSON", () => {
  assert.equal(parseAnswer(success), "OK");
  assert.equal(parseAnswer(null), "");
  assert.deepEqual(parseAnswer({ final_text: '{"status":"fixed"}' }, { json: true }), { status: "fixed" });
  assert.deepEqual(parseAnswer({ final_text: 'Done:\n```json\n{"status":"fixed"}\n```' }, { json: true }), { status: "fixed" });
  assert.equal(parseAnswer({ final_text: "```json\n{bad\n```" }, { json: true }), null);
  assert.equal(parseAnswer({ final_text: "no json" }, { json: true }), null);
});

test("readResultFile handles missing, corrupt and valid files", () => {
  const dir = mkdtempSync(join(tmpdir(), "nc-tirion-"));
  assert.equal(readResultFile(join(dir, "missing.json")), null);
  writeFileSync(join(dir, "bad.json"), "{");
  assert.equal(readResultFile(join(dir, "bad.json")), null);
  writeFileSync(join(dir, "ok.json"), JSON.stringify(success));
  assert.equal(readResultFile(join(dir, "ok.json")).session_id, "sess_12b9aeadf2ff2ae1");
});

test("client run wires exec, result file and verdict together", async () => {
  const exec = fakeExec(() => ({ code: 0, stderr: "tirion: session sess_12b9aeadf2ff2ae1" }));
  const tirion = createTirionClient({ model: "claude-sonnet-5-5", timeoutSeconds: 60, exec, readResult: () => success });
  const out = await tirion.run(paths);
  assert.equal(out.action, "continue");
  assert.equal(out.answer, "OK");
  assert.equal(out.sessionId, "sess_12b9aeadf2ff2ae1");
  assert.equal(out.servedModel, "claude-sonnet-5-5");
  assert.equal(exec.calls[0].cmd, "tirion");
  assert.equal(exec.calls[0].opts.timeoutMs, 120_000);
});

test("client run treats our own kill on timeout as interrupted", async () => {
  const exec = fakeExec(() => ({ code: null, timedOut: true }));
  const tirion = createTirionClient({ exec, readResult: () => null });
  const out = await tirion.run({ ...paths, outputSchemaFile: "s.json" });
  assert.deepEqual([out.exitCode, out.action, out.answer, out.sessionId, out.servedModel], [143, "rerun", null, null, null]);
});

test("client parses a JSON answer without --output-schema when asked, and surfaces the error", async () => {
  const result = { ...success, final_text: '```json\n{"status":"fixed","summary":"s","filesChanged":["app.js"]}\n```' };
  const exec = fakeExec(() => ({ code: 0 }));
  const out = await createTirionClient({ exec, readResult: () => result }).run({ ...paths, jsonAnswer: true });
  assert.deepEqual(out.answer, { status: "fixed", summary: "s", filesChanged: ["app.js"] });
  assert.equal(out.error, null);
  assert.ok(!exec.calls[0].args.includes("--output-schema"));
  const failed = await createTirionClient({ exec: fakeExec(() => ({ code: 1 })), readResult: () => ({ error: "cli: nope" }) }).run(paths);
  assert.deepEqual([failed.action, failed.error], ["abort", "cli: nope"]);
});

// The Claude-plan limit as Tirion reported it live (a five_hour limit).
const planLimit = {
  schema_version: 1,
  outcome: { status: "failed" },
  exit_code: 1,
  exit_classification: "failure",
  error: "usage_limit_reached",
  claude_limit: { kind: "five_hour", resets_at: "2026-12-19T07:00:00Z", resets_in_seconds: 18000 },
};

test("claudeLimitOf reads usage_limit_reached with claude_limit.kind, resets_at and resets_in_seconds", () => {
  assert.deepEqual(claudeLimitOf(planLimit), { kind: "five_hour", resetsAt: "2026-12-19T07:00:00.000Z", resetsInSeconds: 18000 });
  const nested = { outcome: { status: "failed", error: { code: "usage_limit_reached", claude_limit: { kind: "weekly", resets_in_seconds: 60 } } } };
  assert.deepEqual(claudeLimitOf(nested, { nowMs: Date.parse("2026-12-19T02:00:00Z") }), { kind: "weekly", resetsAt: "2026-12-19T02:01:00.000Z", resetsInSeconds: 60 });
  assert.deepEqual(claudeLimitOf(null, { stderr: "error: usage_limit_reached" }), { kind: "unknown", resetsAt: null, resetsInSeconds: null });
  assert.equal(claudeLimitOf(success), null);
});

test("client run turns the plan limit into a pause carrying the reset time", async () => {
  const out = await createTirionClient({ exec: fakeExec(() => ({ code: 1 })), readResult: () => planLimit }).run(paths);
  assert.deepEqual([out.action, out.kind, out.limit.kind, out.limit.resetsAt], ["pause", "usage_limit", "five_hour", "2026-12-19T07:00:00.000Z"]);
  const ok = await createTirionClient({ exec: fakeExec(() => ({ code: 0 })), readResult: () => success }).run(paths);
  assert.equal(ok.limit, null);
});

test("client requires exec", () => {
  assert.throws(() => createTirionClient({}), /exec is required/);
});
