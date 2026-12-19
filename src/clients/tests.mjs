// Runs the target repo's own test suite (npm test) in the clone, for checks outside a commit hook
// (after a patrol rebase, where no hook runs).
export function createTestRunner({ dir, exec, platform = process.platform, timeoutMs = 15 * 60_000 }) {
  if (typeof exec !== "function") throw new Error("tests: exec is required");
  // npm is a .cmd script on Windows, which spawn() cannot start without a shell.
  const [cmd, args] = platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", "npm test"]] : ["npm", ["test"]];
  async function run() {
    const res = await exec(cmd, args, { cwd: dir, timeoutMs });
    const ok = res.code === 0 && !res.timedOut;
    return { ok, code: res.code, tail: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().slice(-600) };
  }
  return { run };
}
