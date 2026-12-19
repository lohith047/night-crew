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
].join("\n");

export const FALLBACK_NARRATIVE =
  "Long night, steady hands. Everything I touched is written down below, the wins and the misses, so nothing is hiding. Coffee's on; it's your shift now.";

const NUMBER_WORDS = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|twenty|thirty|forty|fifty|hundred|thousand|half|once|twice)\b/i;

// Keeps only sentences without numbers; falls back to a fixed paragraph when nothing is left.
export function sanitizeNarrative(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const sentences = flat.match(/[^.!?]+[.!?]*/g) ?? [];
  const kept = sentences.map((s) => s.trim()).filter((s) => s && !/\d/.test(s) && !NUMBER_WORDS.test(s));
  const out = kept.join(" ").slice(0, 700).trim();
  return out.length >= 20 ? out : FALLBACK_NARRATIVE;
}

// The night in words only, from the report data.
export function factsInWords(data) {
  const some = (n, none, few, many) => (n === 0 ? none : n < 4 ? few : many);
  return [
    `Fixes merged into master: ${some(data.numbers.prs.merged, "none", "a few", "a good handful")}.`,
    `Merged fixes confirmed closed by SonarCloud: ${data.numbers.verifiedFixed === data.numbers.prs.merged && data.numbers.prs.merged > 0 ? "all of them" : some(data.numbers.verifiedFixed, "none yet", "some", "most")}.`,
    `Fixes that failed or stopped for a human: ${some(data.failures.length, "none", "a few", "several")}.`,
    `Issues left waiting for a human decision: ${some(data.needsYou.length, "none", "a few", "plenty")}.`,
    `Times the worker was killed or crashed and came back: ${some(data.crashesSurvived, "never", "a few", "many")}.`,
    `Claude plan usage limits hit: ${data.pauses.length ? "yes, had to wait for a reset" : "no"}.`,
    `Open issues on master went ${data.numbers.endCounts && data.numbers.baseline ? (data.numbers.endCounts.total < data.numbers.baseline.total ? "down" : "nowhere") : "unmeasured"}.`,
  ].join("\n");
}

export async function writeNarrative(ctx, data) {
  const reporter = agent({ id: "reporter", name: "Reporter", instructions: REPORTER_INSTRUCTIONS, model: ctx.modelIds.reporter, tools: [] });
  const { workflow } = defineWorkflow({
    id: "night-crew-report",
    name: "Night Crew report",
    steps: [inputStep("in"), agentStep("voice", reporter, { input: `Tonight, in words:\n${factsInWords(data)}\n\nWrite the handover paragraph.` }), outputStep("out")],
  });
  const runtime = new OmegaRuntime({ tools: new ToolRegistry(), providers: registerAll(ctx.providers), ...traceOptions(ctx) });
  const runner = new AgentWorkflowRunner({ runtime, agents: [reporter.spec], journal: false });
  ctx.currentTaskId = null;
  const out = await runner.run(workflow, { input: {} });
  const content = out.steps.find((s) => s.nodeId === "voice")?.output?.content;
  if (out.status !== "succeeded" || typeof content !== "string") throw new Error(`reporter agent ${out.status}`);
  return sanitizeNarrative(content);
}
