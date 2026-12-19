// Test harness for the crew: a temp state store, in-memory fakes of every client, and a scripted
// model that drives each agent through its tools the way its instructions say.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { roleModels } from "../../src/omega/models.mjs";
import { createLogger } from "../../src/state/log.mjs";
import { createNightState } from "../../src/state/schema.mjs";
import { createStateStore } from "../../src/state/store.mjs";
import { usageRecorder } from "../../src/index.mjs";

export const FILE = "controllers/api.js";

export function sonarIssue(key, overrides = {}) {
  return {
    key,
    rule: "javascript:S7773",
    component: `lohith047_hackathon-starter:${FILE}`,
    line: 10,
    message: "Prefer `Number.parseInt` over `parseInt`.",
    type: "CODE_SMELL",
    severity: "MINOR",
    impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }],
    flows: [],
    ...overrides,
  };
}

export function fakeGit() {
  const g = {
    dir: "/work/hackathon-starter",
    branch: "master",
    branches: new Set(["master"]),
    heads: { master: "base000" },
    changed: [],
    messages: {},
    remote: {},
    calls: [],
    commitFails: null,
    rebaseConflict: false,
    // The base-branch commit each branch / commit was built on, for isAncestor.
    baseOfBranch: {},
    baseOfSha: {},
    async fetch(b) { g.calls.push(["fetch", b]); },
    async isAncestor(_ancestor, sha) { return g.baseOfSha[sha] === g.heads.master; },
    async rebase() {
      g.calls.push(["rebase"]);
      if (g.rebaseConflict) return { ok: false, conflict: true, detail: "CONFLICT (content)" };
      const sha = `r${g.calls.length}`.padEnd(12, "0");
      g.baseOfSha[sha] = g.heads.master;
      g.heads[g.branch] = sha;
      return { ok: true };
    },
    async pushRebased(b, expected) {
      g.calls.push(["pushRebased", b, expected]);
      if (g.remote[b] !== expected) throw new Error("stale info (lease)");
      g.remote[b] = g.heads[b];
    },
    async currentBranch() { return g.branch; },
    async headSha(ref = "HEAD") { return ref === "HEAD" ? g.heads[g.branch] : ref.startsWith("origin/") ? g.heads.master : g.heads[ref]; },
    async branchExists(b) { return g.branches.has(b); },
    async checkoutBranch(b) {
      g.calls.push(["checkout", b]);
      if (!g.branches.has(b)) { g.branches.add(b); g.heads[b] = g.heads.master; g.baseOfBranch[b] = g.heads.master; }
      g.branch = b;
      return { created: true };
    },
    async resetHard(ref = "HEAD") {
      g.calls.push(["reset", ref]);
      g.changed = [];
      if (ref !== "HEAD") g.heads[g.branch] = ref;
    },
    async changedFiles() { return [...g.changed]; },
    async diffNames() { return g.branch === "master" ? [] : [FILE]; },
    async lastCommitMessage() { return g.messages[g.heads[g.branch]] ?? ""; },
    async commit({ message }) {
      g.calls.push(["commit"]);
      if (g.commitFails) throw new Error(g.commitFails);
      const sha = `c${Object.keys(g.messages).length + 1}`.padEnd(12, "0");
      g.messages[sha] = message;
      g.baseOfSha[sha] = g.baseOfBranch[g.branch] ?? g.heads.master;
      g.heads[g.branch] = sha;
      g.changed = [];
      return sha;
    },
    async remoteBranchSha(b) { return g.remote[b] ?? null; },
    async push(b) { g.calls.push(["push", b]); g.remote[b] = g.heads[b]; },
  };
  return g;
}

// Each run takes the next scripted outcome; a "fixed" outcome edits the given files in the fake clone.
export function fakeTirion(git, outcomes) {
  const t = { runs: 0, prompts: [] };
  t.run = async (files) => {
    const o = outcomes[Math.min(t.runs, outcomes.length - 1)];
    t.runs += 1;
    t.prompts.push(files.promptFile);
    if (typeof o === "function") return o(files);
    git.changed = o.edit ?? (o.action === "continue" ? [FILE] : []);
    return { exitCode: 0, action: "continue", kind: "success", answer: { status: "fixed", summary: "used Number.parseInt", filesChanged: [FILE] }, sessionId: "s1", servedModel: "claude-sonnet-5-5", ...o };
  };
  return t;
}

export function fakeGithub(git) {
  const gh = { prs: [], comments: [], readied: [], merged: [], asserted: 0, mergeFails: null };
  gh.viewPr = async (n) => {
    const pr = gh.prs.find((p) => p.number === n);
    return { number: n, state: pr.state, isDraft: pr.isDraft, headRefOid: git?.remote[pr.headRefName] ?? null, mergeable: "MERGEABLE", url: pr.url };
  };
  gh.merge = async (n, { headSha }) => {
    if (gh.mergeFails) throw new Error(gh.mergeFails);
    const pr = gh.prs.find((p) => p.number === n);
    if (git && git.remote[pr.headRefName] !== headSha) throw new Error("head moved");
    pr.state = "MERGED";
    gh.merged.push(n);
    if (git) git.heads.master = `m${gh.merged.length}`.padEnd(12, "0");
  };
  gh.assertTarget = async () => { gh.asserted += 1; return { defaultBranch: "master" }; };
  gh.findPrForBranch = async (branch) => gh.prs.find((p) => p.headRefName === branch) ?? null;
  gh.createDraftPr = async ({ branch }) => {
    const existing = await gh.findPrForBranch(branch);
    if (existing) return { ...existing, created: false };
    const pr = { number: 100 + gh.prs.length, url: `https://github.com/lohith047/hackathon-starter/pull/${100 + gh.prs.length}`, isDraft: true, state: "OPEN", headRefName: branch };
    gh.prs.push(pr);
    return { ...pr, created: true };
  };
  gh.markReady = async (n) => { gh.readied.push(n); gh.prs.find((p) => p.number === n).isDraft = false; };
  gh.comment = async (n, body) => { gh.comments.push({ n, body }); };
  return gh;
}

const RED = { status: "ERROR", passed: false, conditions: [], failing: [{ metric: "new_reliability_rating", status: "ERROR", actual: "3", threshold: "1", comparator: "GT" }] };
const GREEN = { status: "OK", passed: true, conditions: [{ metric: "new_security_rating", status: "OK", actual: "1", threshold: "1" }], failing: [] };
export const GATES = { RED, GREEN };

export function fakeSonar(issues, gates = [GREEN], { analyzed = true } = {}) {
  const s = { gateCalls: 0, analysisCalls: 0 };
  s.listOpenIssues = async () => issues;
  s.pullRequestAnalysis = async (_n, { expectedSha }) => {
    s.analysisCalls += 1;
    return analyzed ? { analyzed: true, analysisDate: "2026-12-19T03:00:00+0000", commitSha: expectedSha, qualityGateStatus: "OK" } : { analyzed: false };
  };
  s.qualityGate = async () => gates[Math.min(s.gateCalls++, gates.length - 1)];
  s.closed = new Set();
  s.masterAnalysisDate = "2026-12-20T05:00:00+0000";
  s.issue = async (key) => ({ key, status: s.closed.has(key) ? "CLOSED" : "OPEN", resolution: s.closed.has(key) ? "FIXED" : undefined });
  s.branchAnalysis = async () => (s.masterAnalysisDate ? { analysisDate: s.masterAnalysisDate, commitSha: null } : null);
  return s;
}

const SEQUENCES = {
  scout: ["get_candidates", "submit_tiers"],
  fixer: ["prepare_branch", "run_tirion_fix", "commit_fix"],
  verifier: ["push_branch", "open_draft_pr", "wait_for_gate"],
};

function roleOf(request) {
  const system = String(request.messages.find((m) => m.role === "system")?.content ?? "");
  if (system.startsWith("You are Scout")) return "scout";
  if (system.startsWith("You are Fixer")) return "fixer";
  if (system.startsWith("You are Verifier, checking")) return "verifier-final";
  return "verifier";
}

const parse = (content) => {
  try {
    return JSON.parse(typeof content === "string" ? content : JSON.stringify(content));
  } catch {
    return {};
  }
};

// A model that follows each agent's instructions literally. `classify(candidates)` answers Scout.
export function obedientModel({ classify = (cands) => cands.map((c) => ({ key: c.key, tier: c.maxTier, reason: "small local change" })), handoffReason = "gate red" } = {}) {
  let n = 0;
  const call = (name, args = {}) => ({ content: "", toolCalls: [{ id: `call_${++n}`, name, arguments: args }], usage: { inputTokens: 100, outputTokens: 10 } });
  const done = (text) => ({ content: text, usage: { inputTokens: 50, outputTokens: 5 } });
  return functionModel({
    id: "fake",
    respond: (request) => {
      const role = roleOf(request);
      const called = request.messages.flatMap((m) => (m.toolCalls ?? []).map((c) => c.name));
      const results = request.messages.filter((m) => m.role === "tool").map((m) => parse(m.content));
      const last = results.at(-1) ?? {};
      if (last.stop || called.includes("omega_handoff") || called.includes("mark_ready") || called.includes("give_up")) return done("stopped");
      const seq = SEQUENCES[role === "verifier-final" ? "verifier" : role];
      const next = seq.find((name) => !called.includes(name));
      if (role === "scout" && next === "submit_tiers") return call("submit_tiers", { classifications: classify(last) });
      if (role === "fixer" && next === "run_tirion_fix") {
        const user = String(request.messages.find((m) => m.role === "user")?.content ?? "");
        const handoff = parse(user);
        return call("run_tirion_fix", handoff.reason ? { retryInstructions: handoff.reason } : {});
      }
      if (next) return call(next);
      if (role.startsWith("verifier")) {
        if (last.status === "OK") return call("mark_ready");
        if (role === "verifier") return call("omega_handoff", { agent: "fixer", reason: handoffReason, payload: { conditions: last.failing ?? [] } });
        return call("give_up", { reason: "quality gate still red after the retry" });
      }
      return done("done");
    },
  });
}

export function makeCtx({ issues = [sonarIssue("AZ1")], gates, tirionOutcomes = [{ action: "continue" }], model = obedientModel(), now, windowEnd, analyzed, withState = true, root: givenRoot, autoMergeTiers = [], testsPass = true } = {}) {
  const root = givenRoot ?? mkdtempSync(join(tmpdir(), "nc-crew-"));
  // A clock that only moves when the crew sleeps, so patrol timers can be tested without waiting.
  let nowMs = Date.parse("2026-12-19T02:00:00.000Z");
  const clock = now ?? (() => new Date(nowMs));
  const store = createStateStore({ dir: join(root, "runs", "state"), nightId: "2026-12-19", now: clock });
  const logger = createLogger({ dir: join(root, "runs"), nightId: "2026-12-19", secrets: [], now: clock });
  const git = fakeGit();
  const ctx = {
    config: {
      github: { targetRepo: "lohith047/hackathon-starter", upstreamRepo: "sahat/hackathon-starter", baseBranch: "master" },
      sonar: { projectKey: "lohith047_hackathon-starter" },
      autoMergeTiers,
    },
    nightId: "2026-12-19",
    store,
    logger,
    now: clock,
    sleeps: [],
    windowEnd: windowEnd ?? new Date("2026-12-19T06:30:00.000Z"),
    paths: { runsDir: join(root, "runs"), stateDir: join(root, "runs", "state"), tasksDir: join(root, "runs", "tasks") },
    currentTaskId: null,
    agentRetry: { maxAttempts: 1 },
    clients: {
      git,
      github: fakeGithub(git),
      sonar: fakeSonar(issues, gates, { analyzed }),
      tirion: fakeTirion(git, tirionOutcomes),
      tests: { runs: 0, pass: testsPass, async run() { this.runs += 1; return { ok: this.pass, code: this.pass ? 0 : 1, tail: "" }; } },
    },
  };
  ctx.sleep = async (ms) => {
    ctx.sleeps.push(ms);
    nowMs += ms;
  };
  ctx.advance = (ms) => {
    nowMs += ms;
  };
  const { providers, modelIds } = roleModels(model, usageRecorder(ctx));
  ctx.providers = providers;
  ctx.modelIds = modelIds;
  if (withState && !store.load()) {
    store.save(createNightState({ nightId: "2026-12-19", startedAt: "2026-12-19T02:00:00.000Z", target: { repo: "lohith047/hackathon-starter", sonarProject: "lohith047_hackathon-starter", baseBranch: "master" } }));
  }
  return { ctx, root, git, model };
}

export function queueTask(ctx, overrides = {}) {
  const task = {
    id: "AZ1",
    issue: { key: "AZ1", rule: "javascript:S7773", file: FILE, line: 10, message: "Prefer `Number.parseInt` over `parseInt`." },
    tier: "T1",
    step: 1,
    stepName: "queued",
    attempt: 1,
    status: "queued",
    branch: null,
    reason: null,
    history: [{ step: 1, name: "queued", at: "2026-12-19T02:00:00.000Z", attempt: 1 }],
    ...overrides,
  };
  ctx.store.update((s) => {
    s.tasks.push(task);
    s.phase = "fixing";
  });
  return task;
}

export const logLines = (ctx) => {
  try {
    return readLog(ctx);
  } catch {
    return [];
  }
};

import { readFileSync } from "node:fs";
function readLog(ctx) {
  return readFileSync(ctx.logger.file, "utf8").trimEnd().split("\n");
}
