// Chaos mode: kill the worker with SIGKILL at a chosen instant, start again, and check it resumes
// from its checkpoint without redoing finished work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTask } from "../src/crew/workflow.mjs";
import { chaosCtx } from "./helpers/chaos.mjs";
import { logLines } from "./helpers/crew.mjs";

const child = fileURLToPath(new URL("./helpers/chaos-child.mjs", import.meta.url));

async function killAt(mode) {
  const root = mkdtempSync(join(tmpdir(), "nc-chaos-"));
  const marker = join(root, "hanging");
  const proc = spawn(process.execPath, [child, root, mode, marker], { stdio: "ignore" });
  const exited = new Promise((r) => proc.on("exit", r));
  const deadline = Date.now() + 60_000;
  while (!existsSync(marker)) {
    if (Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error(`child never reached ${mode}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  proc.kill("SIGKILL");
  await exited;
  return root;
}

test("killed during the Tirion run: resume resets the clone and reruns only the fix", async () => {
  const root = await killAt("during-tirion");
  const ctx = chaosCtx(root);
  const before = ctx.store.load().tasks[0];
  assert.equal(before.stepName, "branch_ready");
  assert.ok(before.fix.startedAt && !before.fix.fixedAt);
  assert.ok(before.checkpoint, "a checkpoint was saved before the kill");

  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "ready");
  assert.equal(ctx.clients.tirion.runs, 2, "the interrupted Tirion run is the only one repeated");
  const names = ctx.store.load().tasks[0].history.map((h) => h.name);
  assert.equal(names.filter((n) => n === "branch_ready").length, 1, "branch step not redone");
  const log = logLines(ctx).join("\n");
  assert.match(log, /event=RESUMED msg="from checkpoint superstep 0; next: fix_1/);
  assert.match(log, /event=RESUMED msg="interrupted Tirion run: reset --hard \+ clean -fd/);
});

test("killed right after the Tirion step: resume commits without rerunning Tirion", async () => {
  const root = await killAt("after-tirion");
  const ctx = chaosCtx(root);
  const before = ctx.store.load().tasks[0];
  assert.equal(before.stepName, "fixed");
  assert.equal(ctx.clients.tirion.runs, 1);

  const result = await runTask(ctx, "AZ1");
  assert.equal(result.status, "ready");
  assert.equal(ctx.clients.tirion.runs, 1, "Tirion is not run again");
  const task = ctx.store.load().tasks[0];
  assert.equal(task.history.filter((h) => h.name === "fixed").length, 1);
  assert.equal(task.history.at(-1).name, "finished");
  assert.equal(ctx.clients.github.prs.length, 1);
  assert.match(logLines(ctx).join("\n"), /event=RESUMED/);
});
