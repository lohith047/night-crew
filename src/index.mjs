// Night Crew CLI.
//   node src/index.mjs run [--tiers T1,T2] [--limit N]   run (or resume) tonight's crew
//   node src/index.mjs status                            print the current night, task, step and attempt
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitClient } from "./clients/git.mjs";
import { createGithubClient } from "./clients/github.mjs";
import { runCommand } from "./clients/exec.mjs";
import { createSonarClient } from "./clients/sonar.mjs";
import { createTirionClient } from "./clients/tirion.mjs";
import { loadConfig, windowEndAfter } from "./config.mjs";
import { describeState, pickNightId, runNight } from "./crew/night.mjs";
import { anthropicProvider, roleModels } from "./omega/models.mjs";
import { secretsFromEnv } from "./redact.mjs";
import { createLogger } from "./state/log.mjs";
import { createStateStore } from "./state/store.mjs";

export function parseArgs(argv) {
  const [command = "run", ...rest] = argv;
  const opts = { command, tiers: undefined, limit: Infinity };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tiers") opts.tiers = rest[++i].split(",").map((t) => t.trim().toUpperCase());
    else if (arg === "--limit") opts.limit = Number(rest[++i]);
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!["run", "status"].includes(command)) throw new Error(`unknown command ${command}`);
  if (!(opts.limit === Infinity || (Number.isInteger(opts.limit) && opts.limit > 0))) throw new Error("--limit must be a positive integer");
  return opts;
}

export function buildContext({ root, env = process.env, now = () => new Date(), exec = runCommand, fetch = globalThis.fetch }) {
  const config = loadConfig(env, { root });
  const runsDir = resolve(root, "runs");
  const stateDir = resolve(runsDir, "state");
  const { nightId } = pickNightId(stateDir, now(), (id) => createStateStore({ dir: stateDir, nightId: id }).load());
  const store = createStateStore({ dir: stateDir, nightId, now });
  const logger = createLogger({ dir: runsDir, nightId, secrets: secretsFromEnv(env), now });
  const ctx = {
    config,
    nightId,
    store,
    logger,
    now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    windowEnd: windowEndAfter(config.nightWindowEnd, now()),
    paths: { runsDir, stateDir, tasksDir: resolve(runsDir, "tasks") },
    currentTaskId: null,
  };
  const token = config.github.token;
  ctx.clients = {
    sonar: createSonarClient({ ...config.sonar, fetch }),
    github: createGithubClient({ repo: config.github.targetRepo, upstream: config.github.upstreamRepo, token, exec }),
    git: createGitClient({ cloneDir: config.git.cloneDir, workRoot: config.git.workRoot, exec, token }),
    tirion: createTirionClient({ bin: config.tirion.bin, model: config.tirion.model, timeoutSeconds: config.tirion.timeoutSeconds, exec }),
  };
  return ctx;
}

// Records each agent model call's tokens in state, against the task being worked on.
export function usageRecorder(ctx) {
  return ({ agent, model, inputTokens, outputTokens }) => {
    ctx.store.update((s) => {
      s.usage ??= { calls: [] };
      s.usage.calls.push({ agent, task: ctx.currentTaskId ?? null, at: ctx.now().toISOString(), model, inputTokens, outputTokens });
    });
  };
}

export function attachModels(ctx, base) {
  const { providers, modelIds } = roleModels(base, usageRecorder(ctx));
  ctx.providers = providers;
  ctx.modelIds = modelIds;
  return ctx;
}

export async function main(argv, { root = process.cwd(), env = process.env, out = console.log } = {}) {
  const opts = parseArgs(argv);
  const ctx = buildContext({ root, env });
  if (opts.command === "status") {
    out(describeState(ctx.store.load()));
    return 0;
  }
  if (ctx.config.omega.provider !== "anthropic") throw new Error("only OMEGA_MODEL_PROVIDER=anthropic is supported");
  attachModels(ctx, anthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: ctx.config.omega.model }));
  const state = await runNight(ctx, { tiers: opts.tiers ?? ["T1", "T2", "T3"], limit: opts.limit });
  out(describeState(state));
  return 0;
}

/* c8 ignore start */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  if (existsSync(resolve(root, ".env"))) process.loadEnvFile(resolve(root, ".env"));
  main(process.argv.slice(2), { root }).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`night-crew: ${err.message}`);
      process.exitCode = 1;
    }
  );
}
/* c8 ignore stop */
