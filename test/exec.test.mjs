import { test } from "node:test";
import assert from "node:assert/strict";
import { runCommand } from "../src/clients/exec.mjs";

const node = process.execPath;

test("collects stdout, stderr and the exit code without a shell", async () => {
  const res = await runCommand(node, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"]);
  assert.deepEqual([res.code, res.stdout, res.stderr, res.timedOut], [3, "out", "err", false]);
});

test("passes env, cwd and stdin", async () => {
  const res = await runCommand(
    node,
    ["-e", "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(process.env.NC_X, d, process.cwd().length>0))"],
    { env: { NC_X: "yes" }, input: "piped", cwd: process.cwd() }
  );
  assert.equal(res.stdout.trim(), "yes piped true");
});

test("kills on timeout", async () => {
  const res = await runCommand(node, ["-e", "setTimeout(()=>{}, 10000)"], { timeoutMs: 200 });
  assert.equal(res.timedOut, true);
  assert.notEqual(res.code, 0);
});

test("reports a missing program instead of throwing", async () => {
  const res = await runCommand("night-crew-no-such-program", []);
  assert.equal(res.code, null);
  assert.ok(res.error);
});
