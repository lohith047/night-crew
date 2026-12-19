// The supervisor keeps one worker running until the night window closes: a worker that exits or
// crashes is restarted after a short delay (always well under 30 s). With chaos mode on, it also kills
// the worker's whole process tree at a random moment and restarts it, to prove the crew resumes.
// It never asks anyone anything.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

export const EXIT = Object.freeze({ NIGHT_DONE: 0, ALREADY_RUNNING: 3 });
const DEFAULT_RESTART_MS = 10_000;
const DEFAULT_GRACE_MS = 20 * 60_000;

// A random delay in [minMs, maxMs].
export function chaosDelayMs(minMs, maxMs, random = Math.random) {
  return Math.round(minMs + random() * (maxMs - minMs));
}

// Starts `node <script> run ...` with its output appended to `outFile`.
export function createWorkerSpawner({ command = process.execPath, args, cwd, env = process.env, outFile, platform = process.platform }) {
  return () => {
    mkdirSync(dirname(outFile), { recursive: true });
    const fd = openSync(outFile, "a");
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      // Its own process group elsewhere, so a group kill takes the whole tree; Windows uses taskkill /T.
      detached: platform !== "win32",
    });
    closeSync(fd);
    const exited = new Promise((resolve) => {
      child.on("exit", (code, signal) => resolve({ code, signal }));
      child.on("error", (err) => resolve({ code: null, signal: null, error: err.message }));
    });
    return { pid: child.pid, exited };
  };
}

const timer = (ms) => {
  let id;
  const promise = new Promise((resolve) => {
    id = setTimeout(() => resolve("timer"), Math.max(0, ms));
  });
  return { promise, cancel: () => clearTimeout(id) };
};

// Kills a worker's tree and waits (bounded) for it to go; never hangs the supervisor.
async function stopWorker(worker, killTree, log, waitMs = 30_000) {
  const killed = await killTree(worker.pid);
  const wait = timer(waitMs);
  const gone = await Promise.race([worker.exited.then(() => true), wait.promise.then(() => false)]);
  wait.cancel();
  if (!killed || !gone) log("KILL_INCOMPLETE", `worker pid ${worker.pid}: tree kill ${killed ? "sent" : "refused"}, exited=${gone}`);
}

export async function supervise({
  spawnWorker,
  killTree,
  windowEnd,
  log,
  now = () => new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  restartDelayMs = DEFAULT_RESTART_MS,
  graceMs = DEFAULT_GRACE_MS,
  chaos = { enabled: false },
  // Resolves when chaos should strike this worker; defaults to a random 45-90 minute timer.
  chaosTrigger = (_worker) => timer(chaosDelayMs(chaos.minMs, chaos.maxMs, chaos.random)),
  onChaosKill = () => {},
}) {
  const summary = { starts: 0, chaosKills: 0, crashes: 0 };
  log("SUPERVISOR_START", `window ends ${windowEnd.toISOString()}; chaos ${chaos.enabled ? `on (${Math.round(chaos.minMs / 60_000)}-${Math.round(chaos.maxMs / 60_000)} min)` : "off"}; restart delay ${Math.round(restartDelayMs / 1000)}s`);
  for (;;) {
    const worker = spawnWorker();
    summary.starts += 1;
    log("WORKER_START", `pid ${worker.pid} (start ${summary.starts})`);
    const startedAt = now().getTime();

    const overtime = timer(windowEnd.getTime() + graceMs - now().getTime());
    const strike = chaos.enabled ? chaosTrigger(worker) : { promise: new Promise(() => {}), cancel() {} };
    const winner = await Promise.race([
      worker.exited.then((r) => ({ kind: "exit", ...r })),
      strike.promise.then(() => ({ kind: "chaos" })),
      overtime.promise.then(() => ({ kind: "overtime" })),
    ]);
    strike.cancel();
    overtime.cancel();

    if (winner.kind === "chaos" || winner.kind === "overtime") {
      const afterS = Math.round((now().getTime() - startedAt) / 1000);
      if (winner.kind === "chaos") {
        summary.chaosKills += 1;
        log("CHAOS_KILL", `killing worker pid ${worker.pid} and its whole process tree after ${afterS}s`);
        onChaosKill({ at: now().toISOString(), pid: worker.pid, afterSeconds: afterS });
      } else {
        log("WORKER_OVERTIME", `worker pid ${worker.pid} still running ${Math.round(graceMs / 60_000)} min after the window closed; killing it`);
      }
      await stopWorker(worker, killTree, log);
      if (winner.kind === "overtime") break;
    } else if (winner.code === EXIT.NIGHT_DONE) {
      log("WORKER_DONE", `worker pid ${worker.pid} finished the night`);
      break;
    } else if (winner.code === EXIT.ALREADY_RUNNING) {
      log("WORKER_ALREADY_RUNNING", "another worker holds runs/state/worker.lock; trying again shortly");
    } else {
      summary.crashes += 1;
      log("WORKER_EXITED", `worker pid ${worker.pid} exited with ${winner.code ?? winner.signal ?? winner.error}; restarting`);
    }
    if (now() >= windowEnd) {
      // Past the window a fresh worker only records the end counts and exits.
      log("SUPERVISOR_WRAP_UP", "window closed; one last start to wrap up the night");
      await sleep(Math.min(restartDelayMs, 5_000));
      const last = spawnWorker();
      summary.starts += 1;
      log("WORKER_START", `pid ${last.pid} (wrap-up)`);
      const lastTimer = timer(graceMs);
      const end = await Promise.race([last.exited.then((r) => ({ kind: "exit", ...r })), lastTimer.promise.then(() => ({ kind: "overtime" }))]);
      lastTimer.cancel();
      if (end.kind === "overtime") await stopWorker(last, killTree, log);
      break;
    }
    await sleep(restartDelayMs);
  }
  log("SUPERVISOR_END", `starts=${summary.starts} chaos_kills=${summary.chaosKills} crashes=${summary.crashes}`);
  return summary;
}
