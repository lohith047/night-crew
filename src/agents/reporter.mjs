// Reporter's voice: an Omega agent (Haiku) that writes one short handover paragraph. It never supplies
// a number: it is told the night in words, and any sentence it writes with a number in it is dropped.
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, agent, agentStep, defineWorkflow, inputStep, outputStep } from "@future-agi/omega-core";
import { registerAll, traceOptions } from "./scout.mjs";

export const REPORTER_INSTRUCTIONS = [
  "You are Reporter, the night-shift worker on Night Crew handing over to the day shift.",
  "Write ONE short paragraph (two to four sentences): tired but proud, plain words, a little dry humour.",
  "Use only the facts you are given. Never write any number, count, time, percentage or cost, in digits or in words:",
  "the report around your paragraph already has every number. Do not invent events, names or PRs.",
  "If something failed or needs a human, say so honestly. No headings, no lists, no emoji.",
  "Recovered incidents are not failures: never say fixes failed or stalled unless the facts say some did.",
  "Deliberate chaos tests are planned on purpose and surviving them is a success: never call them crashes, kills or a rough night.",
  "Write at most three sentences.",
].join("\n");

export const MAX_NARRATIVE_SENTENCES = 3;
// A sentence about crashing or being killed must say it was a chaos test, or it is dropped.
const CRASH_WORDS = /crash|\bkill(ed|s|ing)?\b/i;

export const FALLBACK_NARRATIVE =
  "Long night, steady hands. Everything I touched is written down below, the wins and the misses, so nothing is hiding. Coffee's on; it's your shift now.";

const NUMBER_WORDS = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|twenty|thirty|forty|fifty|hundred|thousand|half|once|twice)\b/i;

// A sentence claiming something failed or stalled, without a negation ("nothing failed" is fine).
const FAILURE_CLAIM = /\b(fail\w*|stall\w*|stuck)\b/i;
const NEGATION = /\b(no|nothing|none|never|not|without|zero)\b|n't\b/i;

// Keeps only sentences without numbers; falls back to a fixed paragraph when nothing is left. With
// noFailures, any sentence claiming a failure or a stall is dropped too.
export function sanitizeNarrative(text, { noFailures = false } = {}) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const sentences = flat.match(/[^.!?]+[.!?]*/g) ?? [];
  const kept = sentences
    .map((s) => s.trim())
    .filter((s) => s && !/\d/.test(s) && !NUMBER_WORDS.test(s) && !(CRASH_WORDS.test(s) && !/chaos/i.test(s)))
    .filter((s) => !(noFailures && FAILURE_CLAIM.test(s) && !NEGATION.test(s)))
    .slice(0, MAX_NARRATIVE_SENTENCES);
  const out = kept.join(" ").slice(0, 700).trim();
  return out.length >= 20 ? out : FALLBACK_NARRATIVE;
}

// The night in words only, from the report data.
export function factsInWords(data) {
  const some = (n, none, few, many) => (n === 0 ? none : n < 4 ? few : many);
  return [
    `Fixes merged into master: ${some(data.numbers.prs.merged, "none", "a few", "a good handful")}.`,
    `Merged fixes confirmed closed by SonarCloud: ${data.numbers.verifiedFixed === data.numbers.prs.merged && data.numbers.prs.merged > 0 ? "all of them" : some(data.numbers.verifiedFixed, "none yet", "some", "most")}.`,
    data.failedFixes ?? data.failures.length
      ? `Fixes that failed or stopped for a human: ${some(data.failedFixes ?? data.failures.length, "none", "a few", "several")}.`
      : "Fixes that failed or stalled: none. Every fix the crew started finished.",
    ...(data.failures.length > (data.failedFixes ?? data.failures.length) ? [`Other errors that did not recover on their own: ${some(data.failures.length - data.failedFixes, "none", "a few", "several")}.`] : []),
    ...((data.incidents ?? []).length
      ? [
          `Recovered incidents (not failures): ${(data.incidents ?? []).some((i) => i.network) ? "the network dropped for a while and patrol could not reach GitHub" : "patrol hit errors for a while"}; the crew kept running and patrol succeeded again on its own. No fix was lost or stalled.`,
        ]
      : []),
    `Issues left waiting for a human decision: ${some(data.needsCount ?? data.needsYou.length, "none", "a few", "plenty")}.`,
    (data.chaosTests ?? 0) > 0
      ? `Deliberate chaos tests: ${some(data.chaosTests, "none", "a few", "several")}. The supervisor unplugged the worker on purpose, as planned, to prove it resumes; the crew came back every time and redid nothing. That is a success, not a rough patch.`
      : "Deliberate chaos tests: none tonight.",
    ...((data.crashes ?? 0) > 0 ? [`Real, unplanned crashes it recovered from: ${some(data.crashes, "none", "a few", "several")}.`] : []),
    `Claude plan usage limits hit: ${data.pauses.length ? "yes, had to wait for a reset" : "no"}.`,
    `Open issues on master went ${data.numbers.endCounts && data.numbers.baseline ? (data.numbers.endCounts.total < data.numbers.baseline.total ? "down" : "nowhere") : "unmeasured"}.`,
  ].join("\n");
}

export const PUNCHLINE_INSTRUCTIONS = [
  "You are Reporter, captioning the last panel of a four-panel comic about Night Crew's night shift.",
  "Write ONE punchline of at most ten words: dry, warm, plain. Never use any number, in digits or in words.",
  "No quotes, no emoji, no hashtags. Answer with the punchline only.",
].join("\n");

// One short sentence, no numbers, no markup; null when the model's line does not qualify.
export function sanitizePunchline(text) {
  const line = String(text ?? "").replace(/["“”*_#`<>]/g, "").replace(/\s+/g, " ").trim();
  if (!line || line.length > 70 || /\d/.test(line) || NUMBER_WORDS.test(line)) return null;
  const sentences = line.match(/[^.!?]+[.!?]*/g) ?? [];
  return sentences.length === 1 ? sentences[0].trim() : null;
}

async function runReporter(ctx, instructions, input) {
  const reporter = agent({ id: "reporter", name: "Reporter", instructions, model: ctx.modelIds.reporter, tools: [] });
  const { workflow } = defineWorkflow({ id: "night-crew-report", name: "Night Crew report", steps: [inputStep("in"), agentStep("voice", reporter, { input }), outputStep("out")] });
  const runtime = new OmegaRuntime({ tools: new ToolRegistry(), providers: registerAll(ctx.providers), ...traceOptions(ctx) });
  const runner = new AgentWorkflowRunner({ runtime, agents: [reporter.spec], journal: false });
  ctx.currentTaskId = null;
  const out = await runner.run(workflow, { input: {} });
  const content = out.steps.find((s) => s.nodeId === "voice")?.output?.content;
  if (out.status !== "succeeded" || typeof content !== "string") throw new Error(`reporter agent ${out.status}`);
  return content;
}

// The comic's optional punchline: one Haiku call per night, sanitised; null if it has a number.
export async function writePunchline(ctx, data) {
  return sanitizePunchline(await runReporter(ctx, PUNCHLINE_INSTRUCTIONS, `Tonight, in words:\n${factsInWords(data)}\n\nWrite the punchline.`));
}

export async function writeNarrative(ctx, data) {
  const text = await runReporter(ctx, REPORTER_INSTRUCTIONS, `Tonight, in words:\n${factsInWords(data)}\n\nWrite the handover paragraph.`);
  return sanitizeNarrative(text, { noFailures: (data.failures?.length ?? 0) === 0 });
}

