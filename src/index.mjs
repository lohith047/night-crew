// Night Crew CLI.
//   node src/index.mjs run [--tiers T1,T2] [--limit N]   one worker: run (or resume) tonight's crew
//   node src/index.mjs supervise [--tiers ..] [--limit N] keep a worker running until NIGHT_WINDOW_END
//                                                       (CHAOS=on adds random worker kills)
//   node src/index.mjs night [--tiers ..]                 the nightly entry point: checks, then supervise
//   node src/index.mjs status                            the current night, task, step, attempt and numbers
//   node src/index.mjs tick                              for a 15-minute OS trigger: runs `night` only when
//                                                       Omega's durable daily schedule is due and the window is open
//   node src/index.mjs trace <taskId> [--night DATE]     one task's Omega trace as a tree
//   node src/index.mjs report [--night DATE]             (re)write the morning report
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDiscordClient } from "./clients/discord.mjs";
import { createGitClient } from "./clients/git.mjs";
import { createGithubClient } from "./clients/github.mjs";
import { runCommand } from "./clients/exec.mjs";
import { createSonarClient } from "./clients/sonar.mjs";
import { createTestRunner } from "./clients/tests.mjs";
import { createTirionClient } from "./clients/tirion.mjs";
import { loadConfig, windowEndAfter } from "./config.mjs";
import { createWorkerLock } from "./crew/lock.mjs";
import { readChaosLog, recordChaosKill } from "./crew/metrics.mjs";
import { archiveNights, describeState, latestNightId, pickNightId, runNight } from "./crew/night.mjs";
import { isAlive, killTree } from "./crew/processes.mjs";
import { openCrewMemory } from "./crew/memory.mjs";
import { generateReport } from "./crew/report.mjs";
import { insideWindow, markNightDone, planNight } from "./crew/schedule.mjs";
import { createNightTraceSink, formatTaskTrace, readTraceFile, traceFileFor } from "./omega/tracing.mjs";
import { EXIT, createWorkerSpawner, supervise } from "./crew/supervisor.mjs";
import { anthropicProvider, roleModels } from "./omega/models.mjs";
import { secretsFromEnv } from "./redact.mjs";
import { createLogger, nightIdFor } from "./state/log.mjs";
import { createStateStore } from "./state/store.mjs";

export function parseArgs(argv) {
  const [command = "run", ...rest] = argv;
  const opts = { command, tiers: undefined, limit: Infinity, resume: false, night: undefined, repost: false, freshNarrative: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (command === "trace" && !arg.startsWith("--") && opts.target === undefined) opts.target = arg;
    else if (arg === "--tiers") opts.tiers = rest[++i].split(",").map((t) => t.trim().toUpperCase());
    else if (arg === "--limit") opts.limit = Number(rest[++i]);
    else if (arg === "--resume") opts.resume = true;
    else if (arg === "--night") opts.night = rest[++i];
    else if (arg === "--repost" && command === "report") opts.repost = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true;
    else if (arg === "--fresh-narrative" && command === "report") opts.freshNarrative = true;
    else if (arg === "--label" && command === "report") opts.label = rest[++i] ?? "";
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!["run", "status", "supervise", "night", "tick", "report", "trace"].includes(command)) throw new Error(`unknown command ${command}`);
  if (command === "trace" && !opts.target) throw new Error("trace needs a task id");
  if (opts.night !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.night ?? "")) throw new Error("--night must be YYYY-MM-DD");
  if (!(opts.limit === Infinity || (Number.isInteger(opts.limit) && opts.limit > 0))) throw new Error("--limit must be a positive integer");
  return opts;
}

export function buildContext({ root, env = process.env, now = () => new Date(), exec = runCommand, fetch = globalThis.fetch, nightId: chosenNight }) {
  const config = loadConfig(env, { root });
  const runsDir = resolve(root, "runs");
  const stateDir = resolve(runsDir, "state");
  // One night keeps one id (one state file, one log) across worker restarts, even past midnight: the
  // supervisor hands its night id to every worker it starts.
  const handed = /^\d{4}-\d{2}-\d{2}$/.test(env.NIGHT_CREW_NIGHT_ID ?? "") ? env.NIGHT_CREW_NIGHT_ID : null;
  const nightId = chosenNight ?? handed ?? pickNightId(stateDir, now(), (id) => createStateStore({ dir: stateDir, nightId: id }).load()).nightId;
  const store = createStateStore({ dir: stateDir, nightId, now });
  const logger = createLogger({ dir: runsDir, nightId, secrets: secretsFromEnv(env), now });
  // The supervisor fixes the window once and hands it to every worker it starts.
  const fixedEnd = env.NIGHT_CREW_WINDOW_END ? new Date(env.NIGHT_CREW_WINDOW_END) : null;
  const chaosFile = resolve(stateDir, "chaos.json");
  // Every Omega runtime the crew builds traces into runs/traces/<night>.jsonl, stamped with the task.
  const tracing = createNightTraceSink({ runsDir, nightId, env, taskOf: () => ctx.currentTaskId });
  const ctx = {
    config,
    nightId,
    store,
    logger,
    now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    windowEnd: fixedEnd && !Number.isNaN(fixedEnd.getTime()) ? fixedEnd : windowEndAfter(config.nightWindowEnd, now()),
    windowEndFixed: Boolean(fixedEnd),
    paths: {
      root,
      runsDir,
      stateDir,
      tasksDir: resolve(runsDir, "tasks"),
      lockFile: resolve(stateDir, "worker.lock"),
      supervisorLockFile: resolve(stateDir, "supervisor.lock"),
      scheduleFile: resolve(stateDir, "schedule.json"),
      memoryFile: resolve(runsDir, "memory", "night-crew-memory.json"),
      docsDir: resolve(root, "docs"),
      chaosFile,
    },
    trace: tracing.sink,
    traceFile: tracing.file,
    flushTrace: tracing.flush,
    secrets: secretsFromEnv(env),
    chaosKills: () => readChaosLog(chaosFile),
    currentTaskId: null,
    // The worker lock plugs in here to record every child process the clients start.
    tracker: { onSpawn() {}, onExit() {} },
  };
  const tracked = (cmd, args, opts = {}) =>
    exec(cmd, args, { ...opts, onSpawn: (pid) => ctx.tracker.onSpawn(pid), onExit: (pid) => ctx.tracker.onExit(pid) });
  const token = config.github.token;
  ctx.clients = {
    discord: createDiscordClient({ webhookUrl: config.discord.webhookUrl, fetch }),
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

// Memory across nights (runs/memory/night-crew-memory.json, an Omega portable memory bundle).
export async function attachMemory(ctx) {
  ctx.memory = await openCrewMemory(ctx.paths.memoryFile, { secrets: ctx.secrets, log: (event, msg) => ctx.logger.log({ agent: "crew", event, msg }) });
  return ctx;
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
    await attachMemory(ctx);
    const state = await runNight(ctx, { tiers: opts.tiers ?? ["T1", "T2", "T3"], limit: opts.limit });
    if (state && (state.phase === "reporting" || state.phase === "done")) await reportSafely(ctx);
    out(describeState(ctx.store.load(), { chaosKills: ctx.chaosKills() }));
    return EXIT.NIGHT_DONE;
  } finally {
    await ctx.flushTrace?.().catch(() => {});
    lock.release();
  }
}

// The night's report must never take the worker down; a failure is logged and `report` can redo it.
export async function reportSafely(ctx, options) {
  try {
    return await generateReport(ctx, options);
  } catch (err) {
    ctx.logger.log({ agent: "reporter", event: "REPORT_FAILED", msg: String(err.message).slice(0, 300) });
    return null;
  }
}

// `night` without --resume: set earlier nights aside so the workers start a fresh one.
export function startFreshNight(ctx) {
  const lock = (() => {
    try {
      return JSON.parse(readFileSync(ctx.paths.lockFile, "utf8"));
    } catch {
      return null;
    }
  })();
  if (lock?.pid && lock.pid !== process.pid && isAlive(lock.pid)) throw new Error(`already running (pid ${lock.pid} since ${lock.startedAt})`);
  const today = nightIdFor(ctx.now());
  const moved = archiveNights(ctx.paths.stateDir, today, { now: ctx.now(), readState: (id) => createStateStore({ dir: ctx.paths.stateDir, nightId: id }).load() });
  return { today, moved };
}

// What every worker the supervisor starts inherits: the night's fixed window end and its night id.
export function workerEnv(ctx, env = process.env) {
  return { ...env, NIGHT_CREW_WINDOW_END: ctx.windowEnd.toISOString(), NIGHT_CREW_NIGHT_ID: ctx.nightId };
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
        env: workerEnv(ctx, env),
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

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// `night` and `tick`: plan through Omega's durable daily schedule, then run a fresh supervised night.
// `night` forces the plan (it always runs, as before); `tick` runs only when the schedule is due and
// the window is open. A live supervisor means a night is already running: nothing new starts.
export async function scheduledNight(ctx, opts, { env, out, force, supervise: superviseFn = superviseNight, buildCtx }) {
  const holder = readJson(ctx.paths.supervisorLockFile);
  if (holder?.pid && holder.pid !== process.pid && isAlive(holder.pid)) {
    out(`already running (supervisor pid ${holder.pid} since ${holder.startedAt})`);
    return EXIT.ALREADY_RUNNING;
  }
  if (!force && !insideWindow(ctx.now(), ctx.config.nightWindowStart, ctx.config.nightWindowEnd)) {
    out(`not due: outside the night window ${ctx.config.nightWindowStart}-${ctx.config.nightWindowEnd}`);
    return 0;
  }
  const plan = await planNight(ctx.paths.scheduleFile, { now: ctx.now(), force });
  if (!plan.queued) {
    out(`not due: ${plan.alreadyQueued ? `run ${plan.runKey} already queued` : plan.reason}`);
    return 0;
  }
  let night = ctx;
  if (!opts.resume) {
    const { today, moved } = startFreshNight(ctx);
    night = buildCtx(today);
    if (moved.length) night.logger.log({ agent: "supervisor", event: "NIGHTS_ARCHIVED", msg: `fresh night: set aside ${moved.join(", ")}` });
  }
  if (!existsSync(join(night.config.git.cloneDir, ".git"))) throw new Error(`no clone of ${night.config.github.targetRepo} at ${night.config.git.cloneDir}`);
  night.logger.log({ agent: "supervisor", event: "NIGHT_SCHEDULED", msg: `Omega durable schedule ${plan.runKey} (${plan.reason}); from ${night.now().toISOString()} until ${night.windowEnd.toISOString()}` });
  writeFileSync(night.paths.supervisorLockFile, JSON.stringify({ pid: process.pid, startedAt: night.now().toISOString(), runKey: plan.runKey }));
  try {
    await superviseFn(night, opts, { env });
  } finally {
    rmSync(night.paths.supervisorLockFile, { force: true });
  }
  const state = night.store.load();
  if (state && (state.phase === "reporting" || state.phase === "done")) markNightDone(night.paths.scheduleFile, { epochId: plan.epochId, at: night.now().toISOString() });
  out(describeState(state, { chaosKills: night.chaosKills() }));
  return 0;
}

export async function main(argv, { root = process.cwd(), env = process.env, out = console.log, provider, fetch, supervise: superviseFn } = {}) {
  const opts = parseArgs(argv);
  if (opts.command === "trace") {
    const nightId = opts.night ?? latestNightId(resolve(root, "runs", "state")) ?? nightIdFor(new Date());
    out(formatTaskTrace(readTraceFile(traceFileFor(resolve(root, "runs"), nightId)), opts.target));
    return 0;
  }
  if (opts.command === "report") {
    const stateDir = resolve(root, "runs", "state");
    const nightId = opts.night ?? latestNightId(stateDir);
    if (!nightId) throw new Error("no night to report on");
    const rctx = buildContext({ root, env, nightId, ...(fetch ? { fetch } : {}) });
    attachModels(rctx, provider ?? anthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: rctx.config.omega.model }));
    await attachMemory(rctx);
    const res = await generateReport(rctx, { repost: opts.repost, freshNarrative: opts.freshNarrative, ...(opts.label === undefined ? {} : { label: opts.label }) });
    await rctx.flushTrace?.().catch(() => {});
    out(`${res.data.headline}\n${res.files.html}\n${res.files.docsPage}\n${res.url}\ndiscord: ${res.discord.sent ? (opts.repost ? "re-posted" : "posted") : res.discord.reason}`);
    return 0;
  }
  const ctx = buildContext({ root, env });
  if (opts.command === "status") {
    out(describeState(ctx.store.load(), { chaosKills: ctx.chaosKills() }));
    return 0;
  }
  if (opts.command === "run") return runWorker(ctx, opts, { env, out });
  if (opts.command === "night" || opts.command === "tick") {
    return scheduledNight(ctx, opts, {
      env,
      out,
      force: opts.command === "night",
      ...(superviseFn ? { supervise: superviseFn } : {}),
      buildCtx: (nightId) => buildContext({ root, env, nightId }),
    });
  }
  await (superviseFn ?? superviseNight)(ctx, opts, { env });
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
