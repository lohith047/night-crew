import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createGitClient, GitError } from "../src/clients/git.mjs";
import { fakeExec } from "./helpers/fakes.mjs";

const workRoot = resolve("/tmp/nc/work");
const cloneDir = resolve(workRoot, "hackathon-starter");

function client(handler) {
  const exec = fakeExec(handler);
  return { git: createGitClient({ cloneDir, workRoot, exec, token: "tok-abcdef" }), exec };
}

const gitArgs = (call) => call.args.slice(call.args.indexOf("-C") + 2);

test("refuses a clone outside work/", () => {
  const exec = fakeExec();
  assert.throws(() => createGitClient({ cloneDir: resolve("/tmp/nc"), workRoot, exec }), /must be inside/);
  assert.throws(() => createGitClient({ cloneDir: workRoot, workRoot, exec }), /must be inside/);
  assert.throws(() => createGitClient({ cloneDir, workRoot }), /exec is required/);
});

test("every command is scoped to the clone with -C", async () => {
  const { git, exec } = client(() => ({ stdout: "abc\n" }));
  await git.headSha();
  await git.currentBranch();
  await git.fetch("master");
  await git.lastCommitMessage();
  for (const call of exec.calls) {
    assert.equal(call.cmd, "git");
    const i = call.args.indexOf("-C");
    assert.equal(call.args[i + 1], cloneDir);
  }
});

test("network commands use gh as the credential helper and pass GH_TOKEN via env", async () => {
  const { git, exec } = client(() => ({ stdout: "" }));
  await git.push("night-crew/AZx1");
  const call = exec.calls[0];
  assert.ok(call.args.includes("credential.helper=!gh auth git-credential"));
  assert.equal(call.opts.env.GH_TOKEN, "tok-abcdef");
  assert.deepEqual(gitArgs(call), ["push", "origin", "night-crew/AZx1:refs/heads/night-crew/AZx1"]);
});

test("checkoutBranch is safe to repeat", async () => {
  let exists = false;
  const { git, exec } = client((_c, args) => (gitArgs({ args })[0] === "rev-parse" ? { code: exists ? 0 : 1 } : {}));
  assert.deepEqual(await git.checkoutBranch("night-crew/AZx1", "origin/master"), { created: true });
  assert.deepEqual(gitArgs(exec.calls.at(-1)), ["checkout", "-b", "night-crew/AZx1", "origin/master"]);
  exists = true;
  assert.deepEqual(await git.checkoutBranch("night-crew/AZx1", "origin/master"), { created: false });
  assert.deepEqual(gitArgs(exec.calls.at(-1)), ["checkout", "night-crew/AZx1"]);
});

test("rejects branch names that could be read as flags", async () => {
  const { git } = client();
  await assert.rejects(git.checkoutBranch("--force", "x"), /invalid branch name/);
  await assert.rejects(git.push("a b"), /invalid branch name/);
});

test("remoteBranchSha parses ls-remote", async () => {
  const sha = "45829bbb98dfd3468163cecfcac7712d79a447a5";
  assert.equal(await client(() => ({ stdout: `${sha}\trefs/heads/x\n` })).git.remoteBranchSha("x"), sha);
  assert.equal(await client(() => ({ stdout: "" })).git.remoteBranchSha("x"), null);
});

test("resetHard resets then cleans, only in the clone", async () => {
  const { git, exec } = client();
  await git.resetHard("abc123");
  assert.deepEqual(exec.calls.map(gitArgs), [["reset", "--hard", "abc123"], ["clean", "-fd"]]);
});

test("changedFiles parses porcelain output including renames and CRLF", async () => {
  const { git } = client(() => ({ stdout: " M app.js\r\n?? new file.js\nR  old.js -> controllers/api.js\n" }));
  assert.deepEqual(await git.changedFiles(), ["app.js", "new file.js", "controllers/api.js"]);
});

test("diffNames lists files changed against a base", async () => {
  const { git, exec } = client(() => ({ stdout: "app.js\n" }));
  assert.deepEqual(await git.diffNames("origin/master"), ["app.js"]);
  assert.deepEqual(gitArgs(exec.calls[0]), ["diff", "--name-only", "origin/master...HEAD"]);
});

test("commit adds the files, runs hooks (no --no-verify) and returns the sha", async () => {
  const { git, exec } = client((_c, args) => (gitArgs({ args })[0] === "rev-parse" ? { stdout: "deadbeef\n" } : {}));
  assert.equal(await git.commit({ message: "fix: x", files: ["app.js"] }), "deadbeef");
  assert.deepEqual(exec.calls.map(gitArgs).slice(0, 2), [["add", "--", "app.js"], ["commit", "-m", "fix: x"]]);
  assert.ok(exec.calls.every((c) => !c.args.includes("--no-verify")));
  await assert.rejects(git.commit({ message: "m", files: [] }), /at least one file/);
});

test("a failing hook surfaces as GitError", async () => {
  const { git } = client((_c, args) => (gitArgs({ args })[0] === "commit" ? { code: 1, stderr: "husky - pre-commit failed" } : {}));
  await assert.rejects(git.commit({ message: "m", files: ["a.js"] }), (err) => err instanceof GitError && /pre-commit failed/.test(err.message));
});

test("rebase aborts on conflict; isAncestor reads merge-base", async () => {
  const ok = client();
  assert.deepEqual(await ok.git.rebase("origin/master"), { ok: true });
  const bad = client((_c, args) => (gitArgs({ args })[0] === "rebase" && gitArgs({ args })[1] !== "--abort" ? { code: 1, stdout: "CONFLICT (content)" } : {}));
  const res = await bad.git.rebase("origin/master");
  assert.equal(res.ok, false);
  assert.match(res.detail, /CONFLICT/);
  assert.deepEqual(gitArgs(bad.exec.calls.at(-1)), ["rebase", "--abort"]);
  assert.equal(await client(() => ({ code: 0 })).git.isAncestor("origin/master", "abc"), true);
  assert.equal(await client(() => ({ code: 1 })).git.isAncestor("origin/master", "abc"), false);
});

test("pushRebased leases night-crew branches only; other force pushes stay forbidden", async () => {
  const { git, exec } = client();
  await git.pushRebased("night-crew/AZ1", "abcdef1234567");
  assert.deepEqual(gitArgs(exec.calls[0]), ["push", "--force-with-lease=refs/heads/night-crew/AZ1:abcdef1234567", "origin", "night-crew/AZ1:refs/heads/night-crew/AZ1"]);
  await assert.rejects(git.pushRebased("master", "abcdef1234567"), /refusing to rewrite master/);
  await assert.rejects(git.pushRebased("night-crew/AZ1", ""), /expected remote sha/);
  await assert.rejects(git.commit({ message: "--force", files: ["--force-with-lease=x"] }), /not allowed/);
});

test("branchExists reports both outcomes", async () => {
  assert.equal(await client(() => ({ code: 0 })).git.branchExists("b"), true);
  assert.equal(await client(() => ({ code: 1 })).git.branchExists("b"), false);
});
