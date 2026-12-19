// Runs the Scout eval against Claude Haiku 5.5. Skips (exit 0) without ANTHROPIC_API_KEY, so CI runs it
// only when the secret is configured. Writes evals/scout-eval-result.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { formatScoutEval, runScoutEval } from "../src/evals/scout-eval.mjs";
import { anthropicProvider } from "../src/omega/models.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
if (!process.env.ANTHROPIC_API_KEY) {
  console.log("Scout eval skipped: ANTHROPIC_API_KEY is not set.");
  process.exit(0);
}
const model = process.env.OMEGA_MODEL || "claude-haiku-5-5";
const { cases } = JSON.parse(readFileSync("evals/scout-dataset.json", "utf8"));
const provider = anthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY, model });
const result = await runScoutEval({ cases, providers: [provider], modelId: provider.id });
writeFileSync("evals/scout-eval-result.json", `${JSON.stringify({ model, ranAt: new Date().toISOString(), ...result }, null, 2)}\n`);
console.log(formatScoutEval(result));
