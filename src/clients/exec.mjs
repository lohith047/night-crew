// Runs a program without a shell and collects its output. Every client takes an `exec`
// with this signature, so tests can pass a fake instead.
import { spawn } from "node:child_process";

// onSpawn(pid) / onExit(pid) let the worker lock record every child it starts, so a later worker can
// kill what a killed one left running.
export function runCommand(command, args = [], { cwd, env, timeoutMs, input, onSpawn, onExit } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) onExit?.(child.pid);
      resolve({ stdout, stderr, timedOut, ...result });
    };
    const child = spawn(command, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      shell: false,
      windowsHide: true,
    });
    if (child.pid) onSpawn?.(child.pid);
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, timeoutMs)
      : undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => finish({ code: null, error: err.message }));
    child.on("close", (code, signal) => finish({ code, signal }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}
