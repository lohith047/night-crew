// Process helpers for the lock and the supervisor: list processes, walk a process tree, kill a tree.
// On Windows a killed parent leaves its children running (the live proof left tirion.exe and the
// pre-commit hook's npm test behind), and Windows does not re-parent orphans, so a tree can still be
// found by walking ParentProcessId from the recorded PIDs.
import { runCommand } from "../clients/exec.mjs";

const PS_LIST =
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('o') }";

// [{ pid, ppid, createdAt (ms) }]; [] when the listing fails.
export async function listProcesses({ exec = runCommand, platform = process.platform, now = () => Date.now() } = {}) {
  const res =
    platform === "win32"
      ? await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_LIST], { timeoutMs: 60_000 })
      : await exec("ps", ["-eo", "pid=,ppid=,etimes="], { timeoutMs: 30_000 });
  if (res.code !== 0) return [];
  return parseProcessList(res.stdout, platform, now());
}

export function parseProcessList(text, platform, nowMs) {
  const procs = [];
  for (const line of String(text).split(/\r?\n/)) {
    const [pid, ppid, third] = line.trim().split(/\s+/);
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(ppid ?? "")) continue;
    const createdAt = platform === "win32" ? Date.parse(third) : nowMs - Number(third) * 1000;
    procs.push({ pid: Number(pid), ppid: Number(ppid), createdAt: Number.isFinite(createdAt) ? createdAt : null });
  }
  return procs;
}

// The roots that still exist plus all their descendants, skipping processes created before `notBefore`
// (a PID reused by an unrelated, older process is never touched).
export function treeOf(roots, procs, notBefore = 0) {
  const byParent = new Map();
  for (const p of procs) {
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid).push(p);
  }
  const young = (p) => p.createdAt === null || p.createdAt >= notBefore;
  const found = new Set();
  const queue = [...roots];
  while (queue.length) {
    const pid = queue.shift();
    const self = procs.find((p) => p.pid === pid);
    if (self && young(self)) found.add(pid);
    for (const child of byParent.get(pid) ?? []) {
      if (!found.has(child.pid) && young(child)) queue.push(child.pid);
    }
  }
  return [...found];
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// taskkill /T /F on Windows; a process-group SIGKILL elsewhere (the supervisor starts workers detached).
export async function killTree(pid, { exec = runCommand, platform = process.platform } = {}) {
  if (platform === "win32") {
    const res = await exec("taskkill.exe", ["/T", "/F", "/PID", String(pid)], { timeoutMs: 30_000 });
    if (res.code === 0) return true;
    // taskkill can be refused (a restricted job, say); at least end the process itself. Its children
    // are recorded in the worker lock, so the next worker kills them.
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
      return true;
    } catch {
      /* try the next form */
    }
  }
  return false;
}
