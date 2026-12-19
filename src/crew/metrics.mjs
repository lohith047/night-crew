// The numbers the morning report shows. Everything is counted from saved state (and the supervisor's
// chaos record), never from a model.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomic } from "../state/store.mjs";

// USD per million tokens.
export const PRICES = Object.freeze({ "claude-haiku-5-5": { input: 0.1, output: 0.5 } });

export function tokenCost(calls) {
  let input = 0;
  let output = 0;
  let costUsd = 0;
  for (const c of calls) {
    input += c.inputTokens;
    output += c.outputTokens;
    const price = PRICES[c.model];
    if (price) costUsd += (c.inputTokens * price.input + c.outputTokens * price.output) / 1e6;
  }
  return { calls: calls.length, input, output, costUsd };
}

export function readChaosLog(file) {
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(readFileSync(file, "utf8")).kills ?? [];
  } catch {
    return [];
  }
}

export function recordChaosKill(file, entry) {
  mkdirSync(dirname(file), { recursive: true });
  writeJsonAtomic(file, { kills: [...readChaosLog(file), entry] });
}

export function nightNumbers(state, { chaosKills = [] } = {}) {
  const m = state.metrics ?? {};
  const tasks = state.tasks;
  const count = (pred) => tasks.filter(pred).length;
  const startMs = Date.parse(state.startedAt);
  const endMs = state.endedAt ? Date.parse(state.endedAt) : Infinity;
  return {
    startedAt: state.startedAt,
    endedAt: state.endedAt ?? null,
    baseline: state.baseline ?? null,
    endCounts: state.endCounts ?? null,
    queue: count((t) => ["queued", "in_progress", "paused"].includes(t.status)),
    blocked: count((t) => t.status === "blocked"),
    tasks: Object.fromEntries([...new Set(tasks.map((t) => t.status))].map((s) => [s, count((t) => t.status === s)])),
    verifiedFixed: m.verifiedFixed ?? 0,
    verifyFailed: m.verifyFailed ?? 0,
    prs: {
      opened: count((t) => Boolean(t.pr?.number)),
      open: count((t) => Boolean(t.pr?.number) && t.status !== "merged"),
      ready: count((t) => t.status === "ready"),
      merged: count((t) => t.status === "merged"),
    },
    gate: { pass: m.gatePass ?? 0, fail: m.gateFail ?? 0 },
    retries: m.retries ?? 0,
    rebases: m.rebases ?? 0,
    chaosKills: chaosKills.filter((k) => Date.parse(k.at) >= startMs && Date.parse(k.at) <= endMs).length,
    resumes: { worker: m.workerResumes ?? 0, task: m.taskResumes ?? 0 },
    tirionRuns: m.tirionRuns ?? 0,
    tokens: tokenCost(state.usage?.calls ?? []),
  };
}

export function formatNumbers(n) {
  const counts = (c) => (c ? `${c.total} ${JSON.stringify(c.byType)} ${JSON.stringify(c.bySeverity)}` : "-");
  return [
    `  window ${n.startedAt} -> ${n.endedAt ?? "(running)"}`,
    `  open issues at start: ${counts(n.baseline)}`,
    `  open issues at end:   ${counts(n.endCounts)}`,
    `  verified fixed=${n.verifiedFixed} not_fixed=${n.verifyFailed}`,
    `  PRs opened=${n.prs.opened} ready=${n.prs.ready} merged=${n.prs.merged}; gate pass=${n.gate.pass} fail=${n.gate.fail}; retries=${n.retries} rebases=${n.rebases}`,
    `  chaos kills=${n.chaosKills} resumes worker=${n.resumes.worker} task=${n.resumes.task}; tirion runs=${n.tirionRuns}`,
    `  haiku calls=${n.tokens.calls} tokens in=${n.tokens.input} out=${n.tokens.output} est_cost=$${n.tokens.costUsd.toFixed(4)}`,
  ].join("\n");
}
