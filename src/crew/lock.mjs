// runs/state/worker.lock: one worker at a time. The lock holds the worker PID, the PIDs of the child
// processes it started (git, Tirion, npm test) and the start time. A lock whose worker PID is dead is
// stale: its leftover process tree is killed, a stale .git/index.lock in the clone is removed, and the
// new worker takes over and resumes from saved state.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../state/store.mjs";
import { isAlive as defaultIsAlive, killTree as defaultKillTree, listProcesses as defaultList, treeOf } from "./processes.mjs";

// Slack for clock and process start ordering when matching a PID to the lock's start time.
const START_SLACK_MS = 5_000;

export function createWorkerLock({
  file,
  cloneDir,
  pid = process.pid,
  now = () => new Date(),
  log = () => {},
  isAlive = defaultIsAlive,
  listProcesses = defaultList,
  killTree = defaultKillTree,
}) {
  let mine = null;

  function read() {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }

  // Alive and not a reused PID: a process started after the lock was written is someone else.
  async function holderAlive(lock) {
    if (!lock?.pid || !isAlive(lock.pid)) return false;
    const procs = await listProcesses();
    const self = procs.find((p) => p.pid === lock.pid);
    // No listing (or no start time): trust the alive check rather than steal a live worker's lock.
    if (!self || self.createdAt === null) return true;
    return self.createdAt <= Date.parse(lock.startedAt) + START_SLACK_MS;
  }

  async function cleanupStale(lock) {
    const killed = [];
    if (lock) {
      const procs = await listProcesses();
      const roots = [lock.pid, ...(lock.children ?? [])];
      const notBefore = Date.parse(lock.startedAt) - START_SLACK_MS;
      // Without a process listing (it can be refused), fall back to the recorded children that still run.
      const tree = procs.length
        ? treeOf(roots, procs, Number.isFinite(notBefore) ? notBefore : 0)
        : (lock.children ?? []).filter((c) => isAlive(c));
      // Recorded children first (taskkill /T takes their trees), then anything that survived.
      for (const target of [...(lock.children ?? []).filter((c) => tree.includes(c)), ...tree]) {
        if (killed.includes(target)) continue;
        if (await killTree(target)) killed.push(target);
      }
    }
    log("STALE_LOCK", `worker pid ${lock?.pid ?? "?"} (since ${lock?.startedAt ?? "?"}) is gone; killed leftover pids [${killed.join(", ")}]`);
    const indexLock = cloneDir ? join(cloneDir, ".git", "index.lock") : null;
    if (indexLock && existsSync(indexLock)) {
      rmSync(indexLock, { force: true });
      log("STALE_GIT_LOCK", "removed work/.git/index.lock left by the killed worker");
    }
    return killed;
  }

  // { acquired: true, stale } or { acquired: false, holder }.
  async function acquire() {
    mkdirSync(dirname(file), { recursive: true });
    let stale = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const lock = { pid, startedAt: now().toISOString(), children: [] };
      try {
        writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`, { flag: "wx" });
        mine = lock;
        return { acquired: true, stale };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      const existing = read();
      if (existing && existing.pid !== pid && (await holderAlive(existing))) return { acquired: false, holder: existing };
      stale = existing;
      await cleanupStale(existing);
      rmSync(file, { force: true });
    }
    throw new Error(`could not take ${file}`);
  }

  function save() {
    if (mine) writeJsonAtomic(file, mine);
  }

  return {
    file,
    acquire,
    addChild(child) {
      if (!mine || mine.children.includes(child)) return;
      mine.children.push(child);
      save();
    },
    removeChild(child) {
      if (!mine) return;
      mine.children = mine.children.filter((c) => c !== child);
      save();
    },
    release() {
      if (mine && read()?.pid === pid) rmSync(file, { force: true });
      mine = null;
    },
    read,
  };
}
