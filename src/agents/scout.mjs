// Scout: reads open SonarQube Cloud issues, drops what is never safe overnight (deterministic
// pre-filter), then an Omega agent assigns T1/T2/T3 or needs_human_review to the rest.
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, agent, agentStep, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";

const TIER_RANK = { T1: 1, T2: 2, T3: 3 };
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e[\w-]*|fixtures)\//i;
const TEST_FILE = /\.(test|spec|e2e)\.[cm]?[jt]sx?$/i;

export function fileOf(issue) {
  const i = (issue.component ?? "").indexOf(":");
  return i === -1 ? null : issue.component.slice(i + 1);
}

// Highest-risk quality an issue touches decides the most a tier can be.
export function maxTierFor(issue) {
  const qualities = new Set((issue.impacts ?? []).map((i) => i.softwareQuality));
  if (qualities.has("SECURITY") || issue.type === "VULNERABILITY") return "T3";
  if (qualities.has("RELIABILITY") || issue.type === "BUG") return "T2";
  if (qualities.has("MAINTAINABILITY") || issue.type === "CODE_SMELL") return "T1";
  return null;
}

// Returns a reason the issue is never fixed unattended, or null when it may go to the agent.
export function rejectReason(issue) {
  const file = fileOf(issue);
  if (!file) return "not attached to a single file";
  if (file.startsWith(".github/")) return "CI workflow file (.github/**)";
  if (TEST_PATH.test(file) || TEST_FILE.test(file)) return "test code";
  const flowFiles = new Set((issue.flows ?? []).flatMap((f) => (f.locations ?? []).map((l) => l.component)).filter(Boolean));
  flowFiles.add(issue.component);
  if (flowFiles.size > 1) return "cross-file data flow (taint spans several files)";
  if (!maxTierFor(issue)) return "unknown issue type";
  return null;
}

// What the morning report shows for a skipped issue, kept with the skip record.
export const issueDetails = (issue) => ({ rule: issue.rule ?? null, file: fileOf(issue), line: issue.line ?? null, message: issue.message ?? null, type: issue.type ?? null, severity: issue.severity ?? null });

export function prefilter(issues) {
  const candidates = [];
  const rejected = [];
  for (const issue of issues) {
    const reason = rejectReason(issue);
    if (reason) rejected.push({ issueKey: issue.key, reason: `needs_human_review: ${reason}`, ...issueDetails(issue) });
    else candidates.push(issue);
  }
  return { candidates, rejected };
}

export function baselineFrom(issues, at) {
  const count = (key) => issues.reduce((acc, i) => ({ ...acc, [i[key] ?? "UNKNOWN"]: (acc[i[key] ?? "UNKNOWN"] ?? 0) + 1 }), {});
  return { at, total: issues.length, byType: count("type"), bySeverity: count("severity") };
}

export const compact = (issue) => ({
  key: issue.key,
  rule: issue.rule,
  file: fileOf(issue),
  line: issue.line ?? null,
  message: issue.message,
  maxTier: maxTierFor(issue),
});

export const SCOUT_INSTRUCTIONS = [
  "You are Scout. You sort SonarQube issues by how safe they are to fix unattended overnight.",
  "Call get_candidates once, then call submit_tiers once with one entry per candidate.",
  "tier is T1 (maintainability), T2 (single-file reliability bug) or T3 (simple single-file security fix), never above the candidate's maxTier.",
  "Use needs_human_review when the fix could change behaviour, needs design judgement or context outside the file.",
  "reason is one short line. Do not write anything else.",
].join("\n");

// Validates the agent's classifications against the candidates and builds queued tasks.
export function applyClassifications(candidates, classifications, { tiers = ["T1", "T2", "T3"], limit = Infinity, at }) {
  const byKey = new Map(classifications.map((c) => [c.key, c]));
  const queued = [];
  const skipped = [];
  const ordered = [...candidates].sort((a, b) => TIER_RANK[maxTierFor(a)] - TIER_RANK[maxTierFor(b)]);
  const ranked = [];
  for (const issue of ordered) {
    const c = byKey.get(issue.key);
    const maxTier = maxTierFor(issue);
    if (!c) {
      skipped.push({ issueKey: issue.key, reason: "needs_human_review: not classified by Scout", ...issueDetails(issue) });
    } else if (c.tier === "needs_human_review") {
      skipped.push({ issueKey: issue.key, reason: `needs_human_review: ${c.reason}`, ...issueDetails(issue) });
    } else if (!TIER_RANK[c.tier] || TIER_RANK[c.tier] > TIER_RANK[maxTier]) {
      skipped.push({ issueKey: issue.key, reason: `needs_human_review: Scout tier ${c.tier} exceeds the ${maxTier} ceiling`, ...issueDetails(issue) });
    } else if (!tiers.includes(c.tier)) {
      skipped.push({ issueKey: issue.key, reason: `deferred: tier ${c.tier} not enabled this run` });
    } else {
      ranked.push({ issue, tier: c.tier, reason: c.reason });
    }
  }
  ranked.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);
  for (const { issue, tier, reason } of ranked) {
    if (queued.length >= limit) {
      skipped.push({ issueKey: issue.key, reason: `deferred: run limit of ${limit} task(s)` });
      continue;
    }
    queued.push({
      id: issue.key,
      issue: { key: issue.key, rule: issue.rule, file: fileOf(issue), line: issue.line ?? null, message: issue.message },
      tier,
      step: 1,
      stepName: "queued",
      attempt: 1,
      status: "queued",
      branch: null,
      reason: null,
      history: [{ step: 1, name: "queued", at, attempt: 1, note: `${tier}: ${reason}` }],
    });
  }
  return { queued, skipped };
}

// Scout runs at night start and again every 30 minutes. Each run classifies only candidates it has not
// classified before (cached in state.scout.classified), then queues new tasks deterministically.
// `exclude` holds issue keys memory says failed on an earlier night; they never reach the agent.
export function createScoutTools(ctx, { issues = null, exclude = new Set() } = {}) {
  const load = async () => (issues ??= await ctx.clients.sonar.listOpenIssues());
  const classifiedKeys = () => new Set(Object.keys(ctx.store.load().scout.classified ?? {}));
  const unclassified = async () => {
    const known = classifiedKeys();
    return prefilter(await load()).candidates.filter((c) => !known.has(c.key) && !exclude.has(c.key));
  };
  const log = (event, msg) => ctx.logger.log({ agent: "scout", event, msg });

  const recordBaseline = tool({
    name: "record_baseline",
    description: "Record open issue counts on the base branch at night start (once per night).",
    inputSchema: {},
    execute: async () => {
      const existing = ctx.store.load().baseline;
      if (existing) return { cached: true, total: existing.total };
      const baseline = baselineFrom(await load(), ctx.now().toISOString());
      ctx.store.update((s) => {
        s.baseline = baseline;
      });
      log("BASELINE", `open=${baseline.total} types=${JSON.stringify(baseline.byType)} severities=${JSON.stringify(baseline.bySeverity)}`);
      return { cached: false, total: baseline.total };
    },
  });

  const getCandidates = tool({
    name: "get_candidates",
    description: "Open SonarQube issues that passed the safety pre-filter and are not classified yet, with each one's maximum tier.",
    inputSchema: {},
    execute: async () => (await unclassified()).map(compact),
  });

  const submitTiers = tool({
    name: "submit_tiers",
    description: "Submit one classification per candidate.",
    inputSchema: {
      type: "object",
      required: ["classifications"],
      additionalProperties: false,
      properties: {
        classifications: {
          type: "array",
          items: {
            type: "object",
            required: ["key", "tier", "reason"],
            additionalProperties: false,
            properties: {
              key: { type: "string" },
              tier: { type: "string", enum: ["T1", "T2", "T3", "needs_human_review"] },
              reason: { type: "string" },
            },
          },
        },
      },
    },
    execute: async ({ classifications }) => {
      const open = new Set((await unclassified()).map((c) => c.key));
      const accepted = classifications.filter((c) => open.has(c.key));
      // Safe to repeat: classifications are stored by issue key; queueing happens after the agent, in code.
      ctx.store.update((s) => {
        s.scout.classified = { ...s.scout.classified };
        for (const c of accepted) s.scout.classified[c.key] = { tier: c.tier, reason: c.reason };
      });
      return { accepted: accepted.length, ignored: classifications.length - accepted.length };
    },
  });

  return { recordBaseline, getCandidates, submitTiers };
}

export function scoutWorkflow(ctx, opts = {}) {
  const tools = createScoutTools(ctx, opts);
  const classify = opts.classify !== false;
  const scout = agent({
    id: "scout",
    name: "Scout",
    instructions: SCOUT_INSTRUCTIONS,
    model: ctx.modelIds.scout,
    tools: [tools.getCandidates, tools.submitTiers],
  });
  const { workflow } = defineWorkflow({
    id: "night-crew-scout",
    name: "Night Crew scout",
    steps: [
      inputStep("in"),
      toolStep("baseline", tools.recordBaseline, { arguments: {} }),
      ...(classify ? [agentStep("classify", scout, { input: "Classify tonight's new candidates.", retry: ctx.agentRetry ?? { maxAttempts: 3, backoffMs: 20_000, backoffFactor: 2 } })] : []),
      outputStep("out"),
    ],
  });
  return { workflow, agents: [scout.spec], tools: Object.values(tools) };
}

// Runs one scout round. Safe to repeat: the baseline is kept, only unclassified candidates go to the
// agent (none: no model call at all), and only issues that are not tasks yet are queued.
export async function runScout(ctx, { tiers = ["T1", "T2", "T3"], limit = Infinity } = {}) {
  const all = await ctx.clients.sonar.listOpenIssues();
  const filtered = prefilter(all);
  const rejected = [...filtered.rejected];
  // Memory across nights: an issue that failed or needed a human on an earlier night is not retried blindly.
  const exclude = new Set();
  const existingIds = new Set(ctx.store.load().tasks.map((t) => t.id));
  for (const c of filtered.candidates) {
    if (existingIds.has(c.key)) continue;
    const prior = await ctx.memory?.priorFailure(c.key, ctx.nightId);
    if (!prior) continue;
    exclude.add(c.key);
    rejected.push({ issueKey: c.key, reason: `needs_human_review: failed on ${prior.night}: ${prior.reason ?? prior.status}`, ...issueDetails(c) });
  }
  if (exclude.size) ctx.logger.log({ agent: "scout", event: "MEMORY_SKIPPED", msg: `${exclude.size} issue(s) failed on an earlier night; marked needs_human_review instead of a blind retry` });
  const candidates = filtered.candidates.filter((c) => !exclude.has(c.key));
  const known = new Set(Object.keys(ctx.store.load().scout.classified ?? {}));
  const fresh = candidates.filter((c) => !known.has(c.key));
  const { workflow, agents, tools } = scoutWorkflow(ctx, { issues: all, exclude, classify: fresh.length > 0 });
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const runtime = new OmegaRuntime({ tools: registry, providers: registerAll(ctx.providers), ...traceOptions(ctx) });
  const runner = new AgentWorkflowRunner({ runtime, agents, journal: false });
  ctx.currentTaskId = null;
  const out = await runner.run(workflow, { input: {} });

  const state = ctx.store.load();
  const classified = state.scout.classified ?? {};
  const existing = new Set(state.tasks.map((t) => t.id));
  const classifications = Object.entries(classified).map(([key, c]) => ({ key, ...c }));
  const { queued, skipped } = applyClassifications(
    candidates.filter((c) => !existing.has(c.key) && classified[c.key]),
    classifications,
    { tiers, limit: Math.max(0, limit - state.tasks.length), at: ctx.now().toISOString() }
  );
  const missing = fresh.filter((c) => !classified[c.key]);
  ctx.store.update((s) => {
    s.tasks.push(...queued);
    s.scout = {
      ...s.scout,
      fetched: all.length,
      queued: s.tasks.length,
      skipped: [...rejected, ...skipped, ...missing.map((c) => ({ issueKey: c.key, reason: "needs_human_review: not classified by Scout", ...issueDetails(c) }))],
      lastRunAt: ctx.now().toISOString(),
    };
    if (s.phase === "scouting") s.phase = "fixing";
    s.metrics ??= {};
    s.metrics.scoutRounds = (s.metrics.scoutRounds ?? 0) + 1;
  });
  for (const t of queued) ctx.logger.log({ agent: "scout", task: t.id, step: 1, attempt: 1, event: "QUEUED", msg: `${t.tier} ${t.issue.rule} ${t.issue.file}:${t.issue.line}` });
  ctx.logger.log({ agent: "scout", event: "SCOUT_DONE", msg: `fetched=${all.length} candidates=${candidates.length} new=${fresh.length} queued=${queued.length} tasks=${state.tasks.length + queued.length}` });
  if (missing.length) {
    const error = out.steps.findLast((s) => s.error)?.error;
    throw new Error(`scout did not submit tiers for ${missing.length} candidate(s) (workflow ${out.status}${error ? `: ${error}` : ""})`);
  }
  return { ...ctx.store.load().scout, newlyQueued: queued.length };
}

// The night's trace sink, when the context has one (runs/traces/<night>.jsonl); environment tracing
// (Future AGI with FI_API_KEY + FI_SECRET_KEY) is attached by the sink itself, not by the runtime.
export function traceOptions(ctx) {
  return ctx.trace ? { trace: ctx.trace, autoTracing: false } : {};
}

export function registerAll(providers) {
  const registry = new ProviderRegistry();
  for (const p of providers) registry.register(p);
  return registry;
}
