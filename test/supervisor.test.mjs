import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "../src/crew/processes.mjs";
import { EXIT, chaosDelayMs, createWorkerSpawner, supervise } from "../src/crew/supervisor.mjs";
import { createLogger } from "../src/state/log.mjs";
import { snapshotFile } from "./helpers/chaos.mjs";

// A scripted worker: each start takes the next exit (or hangs until killed).
function fakeWorkers(exits) {
  const started = [];
  const killed = [];
  let n = 0;
  const spawnWorker = () => {
    const pid = 1000 + n;
    const plan = exits[Math.min(n, exits.length - 1)];
    n += 1;
    let finish;
    const exited = new Promise((r) => {
      finish = r;
    });
    if (plan !== "hang") setTimeout(() => finish({ code: plan, signal: null }), 5);
    started.push({ pid, finish });
    return { pid, exited };
  };
  const kill = async (pid) => {
    killed.push(pid);
    started.find((w) => w.pid === pid).finish({ code: null, signal: "SIGKILL" });
    return true;
  };
  return { spawnWorker, kill, started, killed };
}

function collect() {
  const lines = [];
  return { lines, log: (event, msg) => lines.push(`${event} ${msg}`) };
}

test("chaosDelayMs stays inside the interval", () => {
  assert.equal(chaosDelayMs(45 * 60_000, 90 * 60_000, () => 0), 45 * 60_000);
  assert.equal(chaosDelayMs(45 * 60_000, 90 * 60_000, () => 1), 90 * 60_000);
  assert.equal(chaosDelayMs(5 * 60_000, 10 * 60_000, () => 0.5), 7.5 * 60_000);
});

test("restarts a crashed worker and an already-running refusal, stops when the night is done", async () => {
  const w = fakeWorkers([1, EXIT.ALREADY_RUNNING, EXIT.NIGHT_DONE]);
  const { lines, log } = collect();
  const sleeps = [];
  const summary = await supervise({
    spawnWorker: w.spawnWorker,
    killTree: w.kill,
    windowEnd: new Date(Date.now() + 60_000),
    log,
    sleep: async (ms) => sleeps.push(ms),
  });
  assert.deepEqual(summary, { starts: 3, chaosKills: 0, crashes: 1 });
  assert.ok(sleeps.every((ms) => ms <= 30_000), "restart within 30 s");
  const text = lines.join("\n");
  assert.match(text, /WORKER_EXITED worker pid 1000 exited with 1; restarting/);
  assert.match(text, /WORKER_ALREADY_RUNNING/);
  assert.match(text, /WORKER_DONE worker pid 1002 finished the night/);
  assert.match(text, /SUPERVISOR_START .*chaos off/);
});

test("chaos kills the worker tree, records it and restarts", async () => {
  const w = fakeWorkers(["hang", EXIT.NIGHT_DONE]);
  const { lines, log } = collect();
  const recorded = [];
  let triggers = 0;
  const summary = await supervise({
    spawnWorker: w.spawnWorker,
    killTree: w.kill,
    windowEnd: new Date(Date.now() + 60_000),
    log,
    sleep: async () => {},
    chaos: { enabled: true, minMs: 5 * 60_000, maxMs: 10 * 60_000 },
    chaosTrigger: () => {
      triggers += 1;
      return triggers === 1 ? { promise: Promise.resolve(), cancel() {} } : { promise: new Promise(() => {}), cancel() {} };
    },
    onChaosKill: (entry) => recorded.push(entry),
  });
  assert.equal(summary.chaosKills, 1);
  assert.deepEqual(w.killed, [1000]);
  assert.equal(recorded[0].pid, 1000);
  assert.match(lines.join("\n"), /CHAOS_KILL killing worker pid 1000 and its whole process tree/);
  assert.match(lines.join("\n"), /chaos on \(5-10 min\)/);
});

test("the default chaos trigger fires on a random timer", async () => {
  const w = fakeWorkers(["hang", EXIT.NIGHT_DONE]);
  const { lines, log } = collect();
  await supervise({
    spawnWorker: w.spawnWorker,
    killTree: w.kill,
    windowEnd: new Date(Date.now() + 60_000),
    log,
    sleep: async () => {},
    chaos: { enabled: true, minMs: 10, maxMs: 20, random: () => 0.5 },
  });
  assert.match(lines.join("\n"), /CHAOS_KILL/);
});

test("after the window, one wrap-up start; an overrunning worker is killed", async () => {
  const w = fakeWorkers([1, "hang"]);
  const { lines, log } = collect();
  const summary = await supervise({
    spawnWorker: w.spawnWorker,
    killTree: w.kill,
    windowEnd: new Date(Date.now() - 1),
    graceMs: 30,
    log,
    sleep: async () => {},
  });
  assert.equal(summary.starts, 2);
  assert.deepEqual(w.killed, [1001]);
  assert.match(lines.join("\n"), /SUPERVISOR_WRAP_UP/);

  const o = fakeWorkers(["hang"]);
  const out = collect();
  await supervise({ spawnWorker: o.spawnWorker, killTree: o.kill, windowEnd: new Date(Date.now() + 10), graceMs: 20, log: out.log, sleep: async () => {} });
  assert.match(out.lines.join("\n"), /WORKER_OVERTIME/);
});

test("chaos kills a real worker process mid-task; the next worker resumes without redoing work", async () => {
  const root = mkdtempSync(join(tmpdir(), "nc-supervise-"));
  const marker = join(root, "hanging");
  const logger = createLogger({ dir: join(root, "runs"), nightId: "2026-12-19", secrets: [] });
  const spawnWorker = createWorkerSpawner({
    args: [fileURLToPath(new URL("./helpers/supervised-worker.mjs", import.meta.url)), root, marker],
    cwd: process.cwd(),
    outFile: join(root, "worker-output.log"),
  });
  // Chaos strikes once the first worker is inside the Tirion run (the marker), never again.
  const chaosTrigger = () => {
    let id;
    const promise = new Promise((resolve) => {
      id = setInterval(() => {
        if (existsSync(marker)) {
          rmSync(marker);
          clearInterval(id);
          resolve();
        }
      }, 50);
    });
    return { promise, cancel: () => clearInterval(id) };
  };
  const summary = await supervise({
    spawnWorker,
    killTree: (pid) => killTree(pid),
    windowEnd: new Date(Date.now() + 120_000),
    graceMs: 30_000,
    restartDelayMs: 200,
    log: (event, msg) => logger.log({ agent: "supervisor", event, msg }),
    chaos: { enabled: true, minMs: 0, maxMs: 0 },
    chaosTrigger,
  });
  assert.equal(summary.chaosKills, 1);
  assert.equal(summary.starts, 2);

  const log = readFileSync(logger.file, "utf8");
  const kill = log.indexOf("event=CHAOS_KILL");
  assert.ok(kill > 0, log);
  const after = log.slice(kill);
  assert.match(after, /event=STALE_LOCK/);
  assert.match(after, /event=RESUMED msg="from checkpoint superstep 0; next: fix_1/);
  assert.match(after, /event=RESUMED msg="interrupted Tirion run: reset --hard/);
  assert.match(after, /event=WORKER_DONE/);

  const snap = JSON.parse(readFileSync(snapshotFile(root), "utf8"));
  assert.equal(snap.tirion.runs, 2, "only the interrupted Tirion run is repeated");
  assert.equal(snap.github.prs.length, 1);
  const state = JSON.parse(readFileSync(join(root, "runs", "state", "night-2026-12-19.json"), "utf8"));
  assert.equal(state.tasks[0].status, "ready");
  assert.equal(state.tasks[0].history.filter((h) => h.name === "branch_ready").length, 1, "branch step not redone");
  assert.equal(existsSync(join(root, "runs", "state", "worker.lock")), false, "released at the end");
});
