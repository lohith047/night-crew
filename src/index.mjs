// Night Crew CLI.
//   node src/index.mjs run [--tiers T1,T2] [--limit N]   one worker: run (or resume) tonight's crew
//   node src/index.mjs supervise [--tiers ..] [--limit N] keep a worker running until NIGHT_WINDOW_END
//                                                       (CHAOS=on adds random worker kills)
//   node src/index.mjs night [--tiers ..]                 the nightly entry point: checks, then supervise
//   node src/index.mjs status                            the current night, task, step, attempt and numbers
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitClient } from "./clients/git.mjs";
import { createGithubClient } from "./clients/github.mjs";
import { runCommand } from "./clients/exec.mjs";
import { createSonarClient } from "./clients/sonar.mjs";
import { createTestRunner } from "./clients/tests.mjs";
import { createTirionClient } from "./clients/tirion.mjs";
import { loadConfig, windowEndAfter } from "./config.mjs";
import { createWorkerLock } from "./crew/lock.mjs";
import { readChaosLog, recordChaosKill } from "./crew/metrics.mjs";
import { describeState, pickNightId, runNight } from "./crew/night.mjs";
import { killTree } from "./crew/processes.mjs";
import { EXIT, createWorkerSpawner, supervise } from "./crew/supervisor.mjs";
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
  if (!["run", "status", "supervise", "night"].includes(command)) throw new Error(`unknown command ${command}`);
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
  // The supervisor fixes the window once and hands it to every worker it starts.
  const fixedEnd = env.NIGHT_CREW_WINDOW_END ? new Date(env.NIGHT_CREW_WINDOW_END) : null;
  const chaosFile = resolve(stateDir, "chaos.json");
  const ctx = {
    config,
    nightId,
    store,
    logger,
    now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    windowEnd: fixedEnd && !Number.isNaN(fixedEnd.getTime()) ? fixedEnd : windowEndAfter(config.nightWindowEnd, now()),
    windowEndFixed: Boolean(fixedEnd),
    paths: { root, runsDir, stateDir, tasksDir: resolve(runsDir, "tasks"), lockFile: resolve(stateDir, "worker.lock"), chaosFile },
    chaosKills: () => readChaosLog(chaosFile),
    currentTaskId: null,
    // The worker lock plugs in here to record every child process the clients start.
    tracker: { onSpawn() {}, onExit() {} },
  };
  const tracked = (cmd, args, opts = {}) =>
    exec(cmd, args, { ...opts, onSpawn: (pid) => ctx.tracker.onSpawn(pid), onExit: (pid) => ctx.tracker.onExit(pid) });
  const token = config.github.token;
  ctx.clients = {
    tests: createTestRunner({ dir: config.git.cloneDir, exec: tracked }),
    sonar: createSonarClient({ ...config.sonar, fetch }),
    github: createGithubClient({ repo: config.github.targetRepo, upstream: config.github.upstreamRepo, token, exec: tracked }),
    git: createGitClient({ cloneDir: config.git.cloneDir, workRoot: config.git.workRoot, exec: tracked, token }),
    tirion: createTirionClient({ bin: config.tirion.bin, model: config.tirion.model, timeoutSeconds: config.tirion.timeoutSeconds, exec: tracked }),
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

// The worker: takes runs/state/worker.lock (cleaning up after a dead holder), then runs the night.
export async function runWorker(ctx, opts, { env = process.env, out = console.log, lockOptions = {}, provider } = {}) {
  const lock = createWorkerLock({
    file: ctx.paths.lockFile,
    cloneDir: ctx.config.git.cloneDir,
    now: ctx.now,
    log: (event, msg) => ctx.logger.log({ agent: "crew", event, msg }),
    ...lockOptions,
  });
  const taken = await lock.acquire();
  if (!taken.acquired) {
    out(`already running (pid ${taken.holder.pid} since ${taken.holder.startedAt})`);
    return EXIT.ALREADY_RUNNING;
  }
  ctx.tracker = { onSpawn: (pid) => lock.addChild(pid), onExit: (pid) => lock.removeChild(pid) };
  try {
    if (ctx.config.omega.provider !== "anthropic") throw new Error("only OMEGA_MODEL_PROVIDER=anthropic is supported");
    attachModels(ctx, provider ?? anthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: ctx.config.omega.model }));
    const state = await runNight(ctx, { tiers: opts.tiers ?? ["T1", "T2", "T3"], limit: opts.limit });
    out(describeState(state, { chaosKills: ctx.chaosKills() }));
    return EXIT.NIGHT_DONE;
  } finally {
    lock.release();
  }
}

export function superviseNight(ctx, opts, { env = process.env, script = fileURLToPath(import.meta.url), spawnWorker, killTreeImpl = killTree, restartDelayMs } = {}) {
  const { chaos } = ctx.config;
  const workerArgs = [script, "run", ...(opts.tiers ? ["--tiers", opts.tiers.join(",")] : []), ...(opts.limit !== Infinity ? ["--limit", String(opts.limit)] : [])];
  return supervise({
    spawnWorker:
      spawnWorker ??
      createWorkerSpawner({
        args: workerArgs,
        cwd: ctx.paths.root,
        env: { ...env, NIGHT_CREW_WINDOW_END: ctx.windowEnd.toISOString() },
        outFile: join(ctx.paths.stateDir, "worker-output.log"),
      }),
    killTree: (pid) => killTreeImpl(pid),
    ...(restartDelayMs === undefined ? {} : { restartDelayMs }),
    windowEnd: ctx.windowEnd,
    now: ctx.now,
    log: (event, msg) => ctx.logger.log({ agent: "supervisor", event, msg }),
    chaos: { enabled: chaos.enabled, minMs: chaos.minMinutes * 60_000, maxMs: chaos.maxMinutes * 60_000 },
    onChaosKill: (entry) => recordChaosKill(ctx.paths.chaosFile, entry),
  });
}

export async function main(argv, { root = process.cwd(), env = process.env, out = console.log } = {}) {
  const opts = parseArgs(argv);
  const ctx = buildContext({ root, env });
  if (opts.command === "status") {
    out(describeState(ctx.store.load(), { chaosKills: ctx.chaosKills() }));
    return 0;
  }
  if (opts.command === "run") return runWorker(ctx, opts, { env, out });
  if (opts.command === "night") {
    if (!existsSync(join(ctx.config.git.cloneDir, ".git"))) throw new Error(`no clone of ${ctx.config.github.targetRepo} at ${ctx.config.git.cloneDir}`);
    ctx.logger.log({ agent: "supervisor", event: "NIGHT_SCHEDULED", msg: `from ${ctx.now().toISOString()} until ${ctx.windowEnd.toISOString()}` });
  }
  await superviseNight(ctx, opts, { env });
  out(describeState(ctx.store.load(), { chaosKills: ctx.chaosKills() }));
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
