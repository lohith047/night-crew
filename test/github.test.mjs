import { test } from "node:test";
import assert from "node:assert/strict";
import { createGithubClient, GithubError } from "../src/clients/github.mjs";
import { fakeExec } from "./helpers/fakes.mjs";

const repo = "lohith047/hackathon-starter";
const forkInfo = { full_name: repo, fork: true, parent: { full_name: "sahat/hackathon-starter" }, default_branch: "master", permissions: { push: true } };

function client(handler) {
  const exec = fakeExec(handler);
  return { gh: createGithubClient({ repo, token: "secret-token-value", exec }), exec };
}

test("refuses the upstream repo and malformed repos at construction", () => {
  const exec = fakeExec();
  assert.throws(() => createGithubClient({ repo: "sahat/hackathon-starter", exec }), /refusing to target upstream/);
  assert.throws(() => createGithubClient({ repo: "SAHAT/Hackathon-Starter", exec }), /upstream/);
  assert.throws(() => createGithubClient({ repo: "nope", exec }), /owner\/name/);
  assert.throws(() => createGithubClient({ repo }), /exec is required/);
});

test("assertTarget accepts the fork and returns its default branch", async () => {
  const { gh, exec } = client(() => ({ stdout: JSON.stringify(forkInfo) }));
  assert.deepEqual(await gh.assertTarget({ baseBranch: "master" }), { defaultBranch: "master" });
  assert.deepEqual(exec.calls[0].args, ["api", `repos/${repo}`]);
  assert.equal(exec.calls[0].opts.env.GH_TOKEN, "secret-token-value");
});

test("assertTarget rejects non-forks, wrong parents, no push and branch mismatch", async () => {
  const cases = [
    [{ ...forkInfo, fork: false }, /not a fork/],
    [{ ...forkInfo, parent: { full_name: "someone/else" } }, /not a fork/],
    [{ ...forkInfo, full_name: "other/repo" }, /resolves to/],
    [{ ...forkInfo, permissions: { push: false } }, /cannot push/],
  ];
  for (const [info, re] of cases) {
    const { gh } = client(() => ({ stdout: JSON.stringify(info) }));
    await assert.rejects(gh.assertTarget(), re);
  }
  const { gh } = client(() => ({ stdout: JSON.stringify(forkInfo) }));
  await assert.rejects(gh.assertTarget({ baseBranch: "main" }), /differs from default branch master/);
});

test("every pr command carries --repo <fork>", async () => {
  const { gh, exec } = client((_cmd, args) => {
    if (args[1] === "list") return { stdout: "[]" };
    if (args[1] === "create") return { stdout: `https://github.com/${repo}/pull/57\n` };
    return { stdout: "" };
  });
  await gh.createDraftPr({ branch: "night-crew/AZx1", base: "master", title: "t", body: "b" });
  await gh.markReady(57);
  await gh.comment(57, "hello");
  await gh.merge(57, { headSha: "a".repeat(40) });
  await gh.viewPr(57).catch(() => {});
  assert.throws(() => gh.merge(57, { headSha: "short" }), /full head sha/);
  await gh.close(57, "bye");
  await gh.close(58);
  await gh.listOpenPrs();
  for (const { cmd, args } of exec.calls) {
    assert.equal(cmd, "gh");
    assert.equal(args[0], "pr");
    const i = args.indexOf("--repo");
    assert.ok(i > 0 && args[i + 1] === repo, `missing --repo in ${args.join(" ")}`);
  }
  const mergeArgs = exec.calls.find((c) => c.args[1] === "merge").args;
  assert.ok(mergeArgs.includes("--squash"));
  assert.equal(mergeArgs[mergeArgs.indexOf("--match-head-commit") + 1], "a".repeat(40));
  assert.ok(exec.calls.find((c) => c.args[1] === "view").args.includes("number,state,isDraft,headRefOid,mergeable,baseRefName,url"));
});

test("createDraftPr is safe to repeat: an open PR for the branch is reused", async () => {
  const existing = [{ number: 57, url: "u", isDraft: true, state: "OPEN", headRefName: "night-crew/AZx1" }];
  const { gh, exec } = client(() => ({ stdout: JSON.stringify(existing) }));
  const pr = await gh.createDraftPr({ branch: "night-crew/AZx1", base: "master", title: "t", body: "b" });
  assert.equal(pr.number, 57);
  assert.equal(pr.created, false);
  assert.equal(exec.calls.filter((c) => c.args[1] === "create").length, 0);
});

test("createDraftPr parses the new PR and fails loudly on odd output", async () => {
  const ok = client((_c, args) => (args[1] === "list" ? { stdout: "" } : { stdout: `https://github.com/${repo}/pull/12` }));
  const pr = await ok.gh.createDraftPr({ branch: "b", base: "master", title: "t", body: "b" });
  assert.deepEqual([pr.number, pr.created, pr.isDraft], [12, true, true]);
  const odd = client((_c, args) => (args[1] === "list" ? { stdout: "[]" } : { stdout: "something else" }));
  await assert.rejects(odd.gh.createDraftPr({ branch: "b", base: "master", title: "t", body: "b" }), /could not read PR number/);
});

test("findPrForBranch prefers an open PR, else the latest, else null", async () => {
  const list = [{ number: 1, state: "CLOSED" }, { number: 2, state: "OPEN" }];
  assert.equal((await client(() => ({ stdout: JSON.stringify(list) })).gh.findPrForBranch("b")).number, 2);
  assert.equal((await client(() => ({ stdout: JSON.stringify([list[0]]) })).gh.findPrForBranch("b")).number, 1);
  assert.equal(await client(() => ({ stdout: "[]" })).gh.findPrForBranch("b"), null);
});

test("callers cannot override --repo or call api outside the fork", async () => {
  const { gh } = client();
  await assert.rejects(gh.api("repos/sahat/hackathon-starter"), /must start with repos\/lohith047/);
});

test("gh failures throw GithubError with the token redacted", async () => {
  const { gh } = client(() => ({ code: 1, stderr: "HTTP 401 using secret-token-value" }));
  await assert.rejects(gh.markReady(5), (err) => err instanceof GithubError && err.code === 1 && !err.message.includes("secret-token-value") && /REDACTED/.test(err.message));
});
