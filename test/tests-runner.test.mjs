import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestRunner } from "../src/clients/tests.mjs";
import { fakeExec } from "./helpers/fakes.mjs";

test("runs npm test through cmd.exe on Windows and npm elsewhere", async () => {
  const win = fakeExec(() => ({ code: 0, stdout: "ok" }));
  assert.deepEqual(await createTestRunner({ dir: "/c", exec: win, platform: "win32" }).run(), { ok: true, code: 0, tail: "ok" });
  assert.deepEqual([win.calls[0].cmd, win.calls[0].args, win.calls[0].opts.cwd], ["cmd.exe", ["/d", "/s", "/c", "npm test"], "/c"]);
  const nix = fakeExec(() => ({ code: 1, stderr: "1 failing" }));
  const res = await createTestRunner({ dir: "/c", exec: nix, platform: "linux" }).run();
  assert.deepEqual([nix.calls[0].cmd, res.ok, res.tail], ["npm", false, "1 failing"]);
  const slow = await createTestRunner({ dir: "/c", exec: fakeExec(() => ({ code: null, timedOut: true })) }).run();
  assert.equal(slow.ok, false);
  assert.throws(() => createTestRunner({ dir: "/c" }), /exec is required/);
});
