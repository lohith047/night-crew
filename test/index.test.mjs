import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { createNightState } from "../src/state/schema.mjs";
import { attachModels, buildContext, main, parseArgs, runWorker, superviseNight, workerEnv } from "../src/index.mjs";
import { anthropicProvider, roleModels, withUsage } from "../src/omega/models.mjs";

const env = {
  GH_TOKEN: "x".repeat(12),
  TARGET_REPO: "lohith047/hackathon-starter",
  BASE_BRANCH: "master",
  SONAR_ORG: "lohith047",
  SONAR_PROJECT_KEY: "lohith047_hackathon-starter",
  NIGHT_WINDOW_END: "06:30",
};

test("parseArgs", () => {
  assert.deepEqual(parseArgs([]), { command: "run", tiers: undefined, limit: Infinity, resume: false, night: undefined, repost: false, freshNarrative: false });
  assert.deepEqual(parseArgs(["run", "--tiers", "t1,T2", "--limit", "1"]), { command: "run", tiers: ["T1", "T2"], limit: 1, resume: false, night: undefined, repost: false, freshNarrative: false });
  assert.equal(parseArgs(["report", "--fresh-narrative"]).freshNarrative, true);
  assert.equal(parseArgs(["report", "--label", "Test run"]).label, "Test run");
  assert.equal(parseArgs(["report"]).label, undefined);
  assert.throws(() => parseArgs(["run", "--label", "x"]), /unknown argument/);
  assert.equal(parseArgs(["report", "--repost"]).repost, true);
  assert.equal(parseArgs(["report", "--repost", "report fix", "--night", "2026-12-20"]).repost, "report fix");
  assert.equal(parseArgs(["report", "--repost", "--night", "2026-12-20"]).repost, true);
  assert.throws(() => parseArgs(["run", "--repost"]), /unknown argument/);
  assert.equal(parseArgs(["night", "--resume"]).resume, true);
  assert.equal(parseArgs(["report", "--night", "2026-12-19"]).night, "2026-12-19");
  assert.throws(() => parseArgs(["report", "--night", "yesterday"]), /YYYY-MM-DD/);
  assert.equal(parseArgs(["status"]).command, "status");
  assert.equal(parseArgs(["supervise", "--tiers", "T1"]).command, "supervise");
  assert.equal(parseArgs(["night"]).command, "night");
  assert.throws(() => parseArgs(["fly"]), /unknown command/);
  assert.throws(() => parseArgs(["run", "--nope"]), /unknown argument/);
  assert.throws(() => parseArgs(["run", "--limit", "0"]), /positive integer/);
});

test("buildContext wires config, state, log and clients under the root", () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  const ctx = buildContext({ root, env, now: () => new Date(2026, 11, 19, 2, 0) });
  assert.equal(ctx.nightId, "2026-12-19");
  assert.ok(ctx.store.file.startsWith(join(root, "runs", "state")));
  assert.ok(ctx.logger.file.endsWith("night-shift-2026-12-19.log"));
  assert.equal(ctx.clients.git.dir, join(root, "work", "hackathon-starter"));
  assert.equal(ctx.clients.github.repo, "lohith047/hackathon-starter");
  assert.equal(ctx.windowEnd.getHours(), 6);
});

test("status prints the night, and run refuses an unsupported provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  const lines = [];
  assert.equal(await main(["status"], { root, env, out: (l) => lines.push(l) }), 0);
  assert.deepEqual(lines, ["no night in progress"]);
  await assert.rejects(main(["run"], { root, env: { ...env, OMEGA_MODEL_PROVIDER: "openai" } }), /only OMEGA_MODEL_PROVIDER=anthropic/);
  await assert.rejects(main(["run"], { root, env }), /ANTHROPIC_API_KEY is required/);
  assert.equal(existsSync(join(root, "runs", "state", "worker.lock")), false, "the lock is released on failure");
  await assert.rejects(main(["night"], { root, env, supervise: async () => {} }), /no clone of lohith047\/hackathon-starter/);
});

test("trace prints one task's trace tree from runs/traces/<night>.jsonl", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  mkdirSync(join(root, "runs", "traces"), { recursive: true });
  writeFileSync(join(root, "runs", "traces", "2026-12-19.jsonl"), `${JSON.stringify({ kind: "tool.finished", task: "AZ1", timestamp: "2026-12-19T02:00:00.000Z", data: { name: "run_tirion_fix", ok: true, durationMs: 5 } })}\n`);
  const lines = [];
  assert.equal(await main(["trace", "AZ1", "--night", "2026-12-19"], { root, env, out: (l) => lines.push(l) }), 0);
  assert.match(lines[0], /tool run_tirion_fix ok 5ms/);
  assert.throws(() => parseArgs(["trace"]), /needs a task id/);
});

test("night runs through Omega's durable schedule; tick waits for the window; a live supervisor blocks both", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  mkdirSync(join(root, "work", "hackathon-starter", ".git"), { recursive: true });
  const supervised = [];
  const supervise = async (ctx) => {
    supervised.push(ctx.nightId);
    assert.ok(existsSync(ctx.paths.supervisorLockFile), "the supervisor lock is held while the night runs");
    ctx.store.save({ ...createNightState({ nightId: ctx.nightId, startedAt: new Date().toISOString(), target: { repo: "lohith047/hackathon-starter", sonarProject: "p", baseBranch: "master" } }), phase: "reporting" });
  };
  const lines = [];
  assert.equal(await main(["night"], { root, env, out: (l) => lines.push(l), supervise }), 0);
  assert.equal(supervised.length, 1);
  const doc = JSON.parse(readFileSync(join(root, "runs", "state", "schedule.json"), "utf8"));
  assert.ok(doc.schedule.lastRunAt, "a finished night moves lastRunAt forward");
  assert.match(readFileSync(join(root, "runs", `night-shift-${supervised[0]}.log`), "utf8"), /event=NIGHT_SCHEDULED msg="Omega durable schedule night-crew-nightly::night-crew::/);
  assert.equal(existsSync(join(root, "runs", "state", "supervisor.lock")), false);

  const tickLines = [];
  await main(["tick"], { root, env: { ...env, NIGHT_WINDOW_START: "00:00", NIGHT_WINDOW_END: "00:01" }, out: (l) => tickLines.push(l), supervise });
  await main(["tick"], { root, env: { ...env, NIGHT_WINDOW_START: "00:00", NIGHT_WINDOW_END: "23:59" }, out: (l) => tickLines.push(l), supervise });
  assert.match(tickLines.join("\n"), /not due/);
  assert.equal(supervised.length, 1, "the night already ran today");

  writeFileSync(join(root, "runs", "state", "supervisor.lock"), JSON.stringify({ pid: process.ppid, startedAt: "x" }));
  const blocked = [];
  assert.equal(await main(["night"], { root, env, out: (l) => blocked.push(l), supervise }), 3);
  assert.match(blocked[0], /already running \(supervisor pid/);
});

test("a night that crosses midnight keeps one night id, one log and one state file across worker restarts", () => {
  const root = mkdtempSync(join(tmpdir(), "nc-midnight-"));
  const at = (d, h, m) => () => new Date(2026, 11, d, h, m);
  // The supervisor starts at 23:00 on the 19th and hands its night id to every worker it starts.
  const supervisor = buildContext({ root, env, now: at(19, 23, 0) });
  assert.equal(supervisor.nightId, "2026-12-19");
  const handed = workerEnv(supervisor, env);
  assert.equal(handed.NIGHT_CREW_NIGHT_ID, "2026-12-19");
  assert.ok(handed.NIGHT_CREW_WINDOW_END);

  // Worker 1, before midnight, dies before it ever saved state; worker 2 starts after midnight.
  const w1 = buildContext({ root, env: handed, now: at(19, 23, 55) });
  w1.logger.log({ agent: "crew", event: "WORKER_START", msg: "before midnight" });
  const w2 = buildContext({ root, env: handed, now: at(20, 0, 5) });
  assert.equal(w2.nightId, "2026-12-19");
  w2.store.save(createNightState({ nightId: w2.nightId, startedAt: new Date(2026, 11, 19, 23, 0).toISOString(), target: { repo: "lohith047/hackathon-starter", sonarProject: "p", baseBranch: "master" } }));
  w2.logger.log({ agent: "crew", event: "RESUMED", msg: "after midnight" });

  // A restart with no handed id after midnight still finds the unfinished night.
  const w3 = buildContext({ root, env, now: at(20, 1, 0) });
  assert.equal(w3.nightId, "2026-12-19");
  // Even after wrap-up (phase reporting), a handed id keeps the same night.
  w3.store.update((s) => {
    s.phase = "reporting";
  });
  const w4 = buildContext({ root, env: handed, now: at(20, 6, 40) });
  assert.equal(w4.nightId, "2026-12-19");
  w4.logger.log({ agent: "crew", event: "NIGHT_END", msg: "after wrap-up" });

  assert.deepEqual(readdirSync(join(root, "runs")).filter((f) => f.endsWith(".log")), ["night-shift-2026-12-19.log"]);
  assert.deepEqual(readdirSync(join(root, "runs", "state")).filter((f) => f.startsWith("night-")), ["night-2026-12-19.json"]);
  assert.equal(readFileSync(w4.logger.file, "utf8").trim().split("\n").length, 3);
  assert.equal(buildContext({ root, env: { ...env, NIGHT_CREW_NIGHT_ID: "not-a-date" }, now: at(20, 7, 0) }).nightId, "2026-12-20", "a malformed id is ignored");
});

test("run exits 3 with 'already running' while a live worker holds the lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  const ctx = buildContext({ root, env });
  mkdirSync(ctx.paths.stateDir, { recursive: true });
  // The test runner's parent process stands in for a live worker.
  writeFileSync(ctx.paths.lockFile, JSON.stringify({ pid: process.ppid, startedAt: new Date(Date.now() + 60_000).toISOString(), children: [] }));
  const lines = [];
  assert.equal(await runWorker(ctx, parseArgs(["run"]), { env, out: (l) => lines.push(l) }), 3);
  assert.match(lines[0], new RegExp(`already running \\(pid ${process.ppid}`));
});

test("the worker records the child processes its clients start in the lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  const seen = [];
  const exec = async (_cmd, _args, opts) => {
    opts.onSpawn(4242);
    seen.push(JSON.parse(readFileSync(join(root, "runs", "state", "worker.lock"), "utf8")).children);
    opts.onExit(4242);
    return { code: 1, stdout: "", stderr: "offline" };
  };
  const ctx = buildContext({ root, env, exec });
  const model = functionModel({ id: "m", respond: () => "ok" });
  await assert.rejects(runWorker(ctx, parseArgs(["run"]), { env, provider: model, out: () => {} }), /gh api repos\/lohith047\/hackathon-starter failed/);
  assert.deepEqual(seen[0], [4242]);
  assert.equal(existsSync(ctx.paths.lockFile), false);
});

test("supervise passes the fixed window and the worker command, and records chaos kills", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  const ctx = buildContext({ root, env: { ...env, CHAOS: "on", CHAOS_MIN_MINUTES: "5", CHAOS_MAX_MINUTES: "10" } });
  assert.deepEqual(ctx.config.chaos, { enabled: true, minMinutes: 5, maxMinutes: 10 });
  let n = 0;
  let endFirst;
  const spawnWorker = () => {
    n += 1;
    return { pid: 900 + n, exited: n === 1 ? new Promise((r) => (endFirst = r)) : Promise.resolve({ code: 0 }) };
  };
  ctx.config.chaos = { enabled: true, minMinutes: 0, maxMinutes: 0 };
  const killTreeImpl = async () => {
    endFirst({ code: null, signal: "SIGKILL" });
    return true;
  };
  const summary = await superviseNight(ctx, parseArgs(["supervise"]), { spawnWorker, killTreeImpl, restartDelayMs: 10 });
  assert.equal(summary.chaosKills, 1);
  assert.equal(ctx.chaosKills().length, 1);
  assert.match(readFileSync(ctx.logger.file, "utf8"), /\[supervisor\] event=CHAOS_KILL/);
  const fixed = buildContext({ root, env: { ...env, NIGHT_CREW_WINDOW_END: "2026-12-20T01:00:00.000Z" } });
  assert.equal(fixed.windowEnd.toISOString(), "2026-12-20T01:00:00.000Z");
  assert.equal(fixed.windowEndFixed, true);
});

test("withUsage reports tokens per role and hides streaming", async () => {
  const calls = [];
  const base = functionModel({ id: "base", respond: () => ({ content: "hi", usage: { inputTokens: 7, outputTokens: 3 } }), stream: true });
  const wrapped = withUsage(base, { id: "base--fixer", agent: "fixer", onUsage: (u) => calls.push(u) });
  assert.equal(wrapped.id, "base--fixer");
  assert.equal(wrapped.stream, undefined);
  const res = await wrapped.generate({ messages: [{ role: "user", content: "x" }] });
  assert.equal(res.content, "hi");
  assert.deepEqual(calls, [{ agent: "fixer", model: "base", inputTokens: 7, outputTokens: 3 }]);
  const bare = withUsage(functionModel({ id: "b", respond: () => "ok" }), { id: "b2", agent: "scout", onUsage: (u) => calls.push(u) });
  await bare.generate({ messages: [{ role: "user", content: "x" }] });
  assert.deepEqual(calls.at(-1), { agent: "scout", model: "b", inputTokens: 0, outputTokens: 0 });
});

test("roleModels and the Anthropic provider", () => {
  const { providers, modelIds } = roleModels(functionModel({ id: "m", respond: () => "" }), () => {});
  assert.deepEqual(modelIds, { scout: "m--scout", fixer: "m--fixer", verifier: "m--verifier", reporter: "m--reporter" });
  assert.equal(providers.length, 4);
  const p = anthropicProvider({ apiKey: "k".repeat(10), model: "claude-haiku-5-5", fetch: async () => new Response("{}") });
  assert.equal(p.id, "anthropic-claude-haiku-5-5");
  assert.equal(p.requestModel, "claude-haiku-5-5");
  assert.throws(() => anthropicProvider({ model: "m" }), /ANTHROPIC_API_KEY/);
  const root = mkdtempSync(join(tmpdir(), "nc-index-"));
  const ctx = attachModels(buildContext({ root, env }), p);
  assert.equal(ctx.modelIds.fixer, "anthropic-claude-haiku-5-5--fixer");
});
