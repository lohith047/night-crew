import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerLock } from "../src/crew/lock.mjs";
import { isAlive, killTree, listProcesses, parseProcessList, treeOf } from "../src/crew/processes.mjs";

const T0 = "2026-12-19T02:00:00.000Z";
const ms = (iso) => Date.parse(iso);

function setup({ procs = [], alive = new Set(), held } = {}) {
  const root = mkdtempSync(join(tmpdir(), "nc-lock-"));
  const file = join(root, "runs", "state", "worker.lock");
  const cloneDir = join(root, "work", "hackathon-starter");
  mkdirSync(join(cloneDir, ".git"), { recursive: true });
  if (held) {
    mkdirSync(join(root, "runs", "state"), { recursive: true });
    writeFileSync(file, JSON.stringify(held));
  }
  const logs = [];
  const killed = [];
  const lock = createWorkerLock({
    file,
    cloneDir,
    pid: 500,
    now: () => new Date("2026-12-19T03:00:00.000Z"),
    log: (event, msg) => logs.push(`${event} ${msg}`),
    isAlive: (pid) => alive.has(pid),
    listProcesses: async () => procs,
    killTree: async (pid) => {
      killed.push(pid);
      return true;
    },
  });
  return { root, file, cloneDir, lock, logs, killed };
}

test("takes a free lock, records children, releases", async () => {
  const { file, lock } = setup();
  assert.deepEqual(await lock.acquire(), { acquired: true, stale: null });
  lock.addChild(11);
  lock.addChild(11);
  lock.addChild(12);
  lock.removeChild(11);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.pid, 500);
  assert.deepEqual(saved.children, [12]);
  assert.equal(saved.startedAt, "2026-12-19T03:00:00.000Z");
  lock.release();
  assert.equal(existsSync(file), false);
});

test("a live holder means already running", async () => {
  const held = { pid: 42, startedAt: T0, children: [] };
  const { lock, file } = setup({ held, alive: new Set([42]), procs: [{ pid: 42, ppid: 1, createdAt: ms(T0) - 1000 }] });
  const res = await lock.acquire();
  assert.equal(res.acquired, false);
  assert.equal(res.holder.pid, 42);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, 42, "the lock is untouched");
});

test("a reused PID (process newer than the lock) is not the holder", async () => {
  const held = { pid: 42, startedAt: T0, children: [] };
  const { lock } = setup({ held, alive: new Set([42]), procs: [{ pid: 42, ppid: 1, createdAt: ms(T0) + 3600_000 }] });
  assert.equal((await lock.acquire()).acquired, true);
});

test("a stale lock: kill the leftover tree, remove index.lock, take over", async () => {
  const held = { pid: 42, startedAt: T0, children: [77, 88] };
  const procs = [
    { pid: 77, ppid: 42, createdAt: ms(T0) + 10_000 }, // tirion.exe, orphaned
    { pid: 78, ppid: 77, createdAt: ms(T0) + 11_000 }, // its child
    { pid: 90, ppid: 88, createdAt: ms(T0) + 20_000 }, // npm test under a dead git.exe (88)
    { pid: 91, ppid: 90, createdAt: ms(T0) + 21_000 },
    { pid: 42, ppid: 1, createdAt: ms(T0) - 86_400_000 }, // an old unrelated process reusing a PID
  ];
  const { lock, cloneDir, logs, killed, file } = setup({ held, procs });
  writeFileSync(join(cloneDir, ".git", "index.lock"), "");
  const res = await lock.acquire();
  assert.equal(res.acquired, true);
  assert.equal(res.stale.pid, 42);
  assert.deepEqual(killed, [77, 78, 90, 91]);
  assert.ok(!killed.includes(42), "never touches an older process that reused the PID");
  assert.equal(existsSync(join(cloneDir, ".git", "index.lock")), false);
  assert.match(logs.join("\n"), /STALE_LOCK worker pid 42 .*killed leftover pids \[77, 78, 90, 91\]/);
  assert.match(logs.join("\n"), /STALE_GIT_LOCK/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, 500);
});

test("without a process listing, the recorded children that still run are killed", async () => {
  const held = { pid: 42, startedAt: T0, children: [77, 88] };
  const { lock, killed } = setup({ held, procs: [], alive: new Set([77]) });
  assert.equal((await lock.acquire()).acquired, true);
  assert.deepEqual(killed, [77]);
});

test("a corrupt lock file counts as stale", async () => {
  const { lock, file } = setup();
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "{not json");
  assert.equal((await lock.acquire()).acquired, true);
});

test("treeOf and parseProcessList", () => {
  const procs = parseProcessList("4 0 2026-12-19T02:00:00.0000000Z\r\n10 4 2026-12-19T02:01:00.0000000Z\nbad line\n11 10 2026-12-19T02:02:00.0000000Z\n", "win32", 0);
  assert.deepEqual(procs.map((p) => p.pid), [4, 10, 11]);
  assert.equal(procs[1].createdAt, ms("2026-12-19T02:01:00Z"));
  assert.deepEqual(treeOf([10], procs, ms(T0)).sort(), [10, 11]);
  assert.deepEqual(treeOf([4], procs, ms("2026-12-19T02:01:30Z")), [], "older processes are skipped");
  const linux = parseProcessList("  7   1   30\n", "linux", 100_000);
  assert.deepEqual(linux, [{ pid: 7, ppid: 1, createdAt: 70_000 }]);
});

test("isAlive, listProcesses and killTree against real processes", async () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(2_147_000_000), false);
  const procs = await listProcesses();
  // Some sandboxes refuse the process listing (Windows CIM); then it is empty, never wrong.
  if (procs.length) assert.ok(procs.some((p) => p.pid === process.pid), "the test process is listed");
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: process.platform !== "win32", stdio: "ignore" });
  const exited = new Promise((r) => child.on("exit", r));
  assert.equal(await killTree(child.pid), true);
  await exited;
  assert.equal(await listProcesses({ exec: async () => ({ code: 1 }) }).then((p) => p.length), 0);
  assert.equal(await killTree(123, { platform: "win32", exec: async () => ({ code: 128 }) }), false);
});
