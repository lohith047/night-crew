import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { attachModels, buildContext, main, parseArgs } from "../src/index.mjs";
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
  assert.deepEqual(parseArgs([]), { command: "run", tiers: undefined, limit: Infinity });
  assert.deepEqual(parseArgs(["run", "--tiers", "t1,T2", "--limit", "1"]), { command: "run", tiers: ["T1", "T2"], limit: 1 });
  assert.equal(parseArgs(["status"]).command, "status");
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
