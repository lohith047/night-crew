// Auto-merge and patrol. Every action reads the task's saved state first and records what it did in
// the same atomic save, so a worker killed at any instant repeats at most the one action in flight,
// and that action is safe to repeat (GitHub and git are checked before they are changed).
import { giveUpWith } from "../agents/verifier.mjs";
import { runScout } from "../agents/scout.mjs";
import { parseSonarDate } from "../clients/sonar.mjs";
import { bump, createTaskHandle } from "./task-handle.mjs";
import { nightNumbers } from "./metrics.mjs";

export const SCOUT_EVERY_MS = 30 * 60_000;
export const HEARTBEAT_EVERY_MS = 10 * 60_000;
export const GATE_WAIT_MS = 25 * 60_000;
const MAX_MERGE_ATTEMPTS = 3;

const baseOf = (ctx) => ctx.config.github.baseBranch;

async function masterHead(ctx) {
  await ctx.clients.git.fetch(baseOf(ctx));
  return ctx.clients.git.headSha(`origin/${baseOf(ctx)}`);
}

// The commit the fork's tests passed on. Tasks from before testedSha existed passed the pre-commit hook
// (lint-staged + npm test) on the commit they recorded.
export function testedShaOf(task) {
  if (task.testedSha) return task.testedSha;
  const hookPassed = task.history.some((h) => h.name === "tests_passed" && (h.attempt ?? 1) === task.attempt);
  return hookPassed ? task.fix?.commitSha ?? null : null;
}

// Why a task may not be merged now, or null when it may. Only T1, only a green gate and passing tests
// on the exact head commit, only on top of the current base branch.
export function mergeBlocker(ctx, task, masterSha) {
  if (task.status !== "ready") return `status ${task.status}`;
  if (task.tier !== "T1") return `tier ${task.tier} never auto-merges`;
  if (!ctx.config.autoMergeTiers?.includes("T1")) return "auto-merge is off";
  if (!task.pr?.number || !task.commitSha) return "no PR";
  if (task.gate?.status !== "OK" || task.gate.commitSha !== task.commitSha) return "gate not green for the head commit";
  if (testedShaOf(task) !== task.commitSha) return "tests have not passed on the head commit";
  if (task.refresh) return "rebase in progress";
  if (masterSha && task.baseSha !== masterSha) return "branch is behind the base branch";
  if ((task.mergeAttempts ?? 0) >= MAX_MERGE_ATTEMPTS) return `merge failed ${MAX_MERGE_ATTEMPTS} times`;
  return null;
}

function recordMerged(ctx, handle, how) {
  const task = handle.get();
  handle.update((t, s) => {
    t.status = "merged";
    t.reason = `squash-merged PR #${t.pr.number}`;
    t.merge = { prNumber: t.pr.number, mergedAt: handle.at(), headSha: t.commitSha };
    if (s.openPrByFile[t.issue.file] === t.pr.number) delete s.openPrByFile[t.issue.file];
    bump(s, "merges");
  });
  handle.log("crew", "MERGED", `PR #${task.pr.number} squash-merged into ${baseOf(ctx)} (${how}); ${task.issue.file} unlocked`);
}

// Merges one ready T1 task if every condition holds. Returns true when it merged.
export async function autoMerge(ctx, handle, masterSha) {
  const task = handle.get();
  if (mergeBlocker(ctx, task, masterSha ?? (await masterHead(ctx)))) return false;
  const { github } = ctx.clients;
  const pr = await github.viewPr(task.pr.number);
  if (pr.state === "MERGED") {
    recordMerged(ctx, handle, "found already merged after a restart");
  } else if (pr.state !== "OPEN" || pr.isDraft) {
    return false;
  } else if (pr.headRefOid !== task.commitSha) {
    handle.log("crew", "MERGE_SKIPPED", `PR #${task.pr.number} head ${pr.headRefOid.slice(0, 12)} is not the gated commit`);
    return false;
  } else {
    try {
      await github.merge(task.pr.number, { headSha: task.commitSha });
    } catch (err) {
      handle.update((t) => {
        t.mergeAttempts = (t.mergeAttempts ?? 0) + 1;
      });
      handle.log("crew", "MERGE_FAILED", String(err.message).slice(0, 300));
      return false;
    }
    recordMerged(ctx, handle, "gate green, tests passed");
  }
  await ctx.clients.git.fetch(baseOf(ctx));
  return true;
}

// (a) After a merge, wait for SonarCloud to re-analyse the base branch, then check the issue is closed.
export async function verifyMerged(ctx, handle) {
  const task = handle.get();
  if (task.status !== "merged" || task.verify?.status) return false;
  const { sonar } = ctx.clients;
  const analysis = await sonar.branchAnalysis(baseOf(ctx));
  if (!analysis || parseSonarDate(analysis.analysisDate) <= Date.parse(task.merge.mergedAt)) return false;
  const issue = await sonar.issue(task.issue.key);
  const closed = Boolean(issue) && (issue.status === "CLOSED" || issue.resolution === "FIXED" || issue.issueStatus === "FIXED");
  handle.update((t, s) => {
    t.verify = { status: closed ? "fixed" : "still_open", checkedAt: handle.at(), analysisDate: analysis.analysisDate };
    bump(s, closed ? "verifiedFixed" : "verifyFailed");
  });
  if (closed) handle.log("crew", "VERIFIED_FIXED", `verified fixed: ${task.issue.key} is ${issue.status} on ${baseOf(ctx)} after the analysis of ${analysis.analysisDate}`);
  else handle.log("crew", "VERIFY_FAILED", `${task.issue.key} is still ${issue?.status ?? "missing"} on ${baseOf(ctx)} after the analysis of ${analysis.analysisDate}`);
  return true;
}

async function stopRefresh(ctx, handle, reason) {
  await ctx.clients.git.resetHard("HEAD");
  handle.update((t) => {
    t.refresh = null;
  });
  await giveUpWith(ctx, handle, reason);
  return true;
}

// (b) A ready PR whose branch is behind the base branch: rebase, re-run the fork's tests, update the
// PR (lease-protected), then wait for the new gate. Stages are saved, so a kill resumes mid-way.
export async function refreshStale(ctx, handle, masterSha) {
  const { git, tests, sonar } = ctx.clients;
  const base = baseOf(ctx);
  let task = handle.get();
  if (task.status !== "ready" || !task.pr?.number) return false;
  if (!task.refresh) {
    if (task.baseSha === masterSha) return false;
    if (await git.isAncestor(`origin/${base}`, task.commitSha)) {
      handle.update((t) => {
        t.baseSha = masterSha;
      });
      return false;
    }
    handle.update((t) => {
      t.refresh = { stage: "rebasing", fromSha: t.commitSha, toBase: masterSha, startedAt: handle.at() };
    });
    handle.log("crew", "PATROL_REBASE", `PR #${task.pr.number} is behind ${base}; rebasing onto ${masterSha.slice(0, 12)}`);
    task = handle.get();
  } else if (task.refresh.stage !== "pushed") {
    // Those stages finish within one call, so finding one here means a worker died mid-rebase.
    handle.log("crew", "RESUMED", `patrol rebase of PR #${task.pr.number} at stage ${task.refresh.stage}`);
    handle.update((_t, s) => bump(s, "taskResumes"));
  }

  if (task.refresh.stage === "rebasing") {
    await git.resetHard("HEAD");
    await git.checkoutBranch(task.branch, `origin/${base}`);
    await git.resetHard(task.refresh.fromSha);
    const res = await git.rebase(`origin/${base}`);
    if (!res.ok) return stopRefresh(ctx, handle, `conflicts with ${base} after tonight's merges; rebase stopped`);
    const newSha = await git.headSha();
    handle.update((t) => {
      t.refresh = { ...t.refresh, stage: "rebased", newSha };
    });
    task = handle.get();
  }

  if (task.refresh.stage === "rebased") {
    if ((await git.currentBranch()) !== task.branch) await git.checkoutBranch(task.branch, `origin/${base}`);
    if ((await git.headSha()) !== task.refresh.newSha) await git.resetHard(task.refresh.newSha);
    const result = await tests.run();
    if (!result.ok) return stopRefresh(ctx, handle, `the fork's tests fail after rebasing onto ${base} (exit ${result.code})`);
    handle.update((t) => {
      t.refresh = { ...t.refresh, stage: "tested" };
    });
    handle.log("crew", "PATROL_TESTS_PASSED", `npm test passed on ${task.refresh.newSha.slice(0, 12)}`);
    task = handle.get();
  }

  if (task.refresh.stage === "tested") {
    const remote = await git.remoteBranchSha(task.branch);
    if (remote !== task.refresh.newSha) {
      try {
        await git.pushRebased(task.branch, task.refresh.fromSha);
      } catch (err) {
        return stopRefresh(ctx, handle, `could not update the PR branch: ${String(err.message).slice(0, 200)}`);
      }
    }
    handle.update((t, s) => {
      t.commitSha = t.refresh.newSha;
      t.testedSha = t.refresh.newSha;
      t.baseSha = t.refresh.toBase;
      t.gate = null;
      t.refresh = { ...t.refresh, stage: "pushed", pushedAt: handle.at() };
      bump(s, "rebases");
    });
    handle.log("crew", "PATROL_REBASE_PUSHED", `PR #${task.pr.number} now at ${task.refresh.newSha.slice(0, 12)}; waiting for its gate`);
    task = handle.get();
  }

  // stage "pushed": check without blocking; the next patrol pass looks again.
  const analysis = await sonar.pullRequestAnalysis(task.pr.number, { expectedSha: task.commitSha });
  if (!analysis.analyzed) {
    if (ctx.now().getTime() - Date.parse(task.refresh.pushedAt) > GATE_WAIT_MS) {
      handle.update((t) => {
        t.refresh = null;
      });
      handle.finish("crew", "needs_human_review", "SonarCloud did not analyse the rebased PR in time");
      return true;
    }
    return false;
  }
  const gate = await sonar.qualityGate({ pullRequest: task.pr.number });
  handle.update((t, s) => {
    t.gate = { status: gate.status, commitSha: t.commitSha, analysisDate: analysis.analysisDate, conditions: gate.conditions, failing: gate.failing };
    t.refresh = null;
    bump(s, gate.passed ? "gatePass" : "gateFail");
  });
  handle.log("crew", "PATROL_REBASE_DONE", `PR #${task.pr.number} gate ${gate.status} after the rebase`);
  if (!gate.passed) await giveUpWith(ctx, handle, `quality gate ${gate.status} after rebasing onto ${base}`);
  return true;
}

function dueAt(last, everyMs, nowMs) {
  return !last || nowMs - Date.parse(last) >= everyMs;
}

// (c) Re-run Scout every 30 minutes; returns the number of newly queued tasks.
export async function scoutIfDue(ctx, opts) {
  const state = ctx.store.load();
  if (!dueAt(state.patrol?.lastScoutAt, SCOUT_EVERY_MS, ctx.now().getTime())) return 0;
  ctx.store.update((s) => {
    s.patrol = { ...s.patrol, lastScoutAt: ctx.now().toISOString() };
  });
  try {
    const before = ctx.store.load().tasks.length;
    await runScout(ctx, opts);
    return ctx.store.load().tasks.length - before;
  } catch (err) {
    ctx.logger.log({ agent: "scout", event: "SCOUT_FAILED", msg: String(err.message).slice(0, 300) });
    return 0;
  }
}

// (d) A heartbeat every 10 minutes.
export function heartbeatIfDue(ctx) {
  const state = ctx.store.load();
  if (!dueAt(state.patrol?.lastHeartbeatAt, HEARTBEAT_EVERY_MS, ctx.now().getTime())) return false;
  ctx.store.update((s) => {
    s.patrol = { ...s.patrol, lastHeartbeatAt: ctx.now().toISOString() };
  });
  const n = nightNumbers(state);
  ctx.logger.log({
    agent: "crew",
    event: "HEARTBEAT",
    msg: `queue=${n.queue} blocked=${n.blocked} open_prs=${n.prs.open} merges=${n.prs.merged} verified_fixed=${n.verifiedFixed} haiku_tokens_in=${n.tokens.input} out=${n.tokens.output} cost_usd=${n.tokens.costUsd.toFixed(4)}`,
  });
  return true;
}

// One patrol pass. Each action is isolated: one failing (say, a network error) is logged and the
// others still run. Returns true when something changed.
export async function patrolOnce(ctx, opts = {}) {
  let acted = false;
  const guard = async (what, fn) => {
    try {
      if (await fn()) acted = true;
    } catch (err) {
      ctx.logger.log({ agent: "crew", event: "PATROL_ERROR", msg: `${what}: ${String(err.message).slice(0, 300)}` });
    }
  };
  let masterSha = null;
  await guard("fetch", async () => {
    masterSha = await masterHead(ctx);
    return false;
  });
  if (!masterSha) return acted;
  const handles = () => ctx.store.load().tasks.map((t) => createTaskHandle(ctx, t.id));
  for (const h of handles()) {
    await guard(`merge ${h.id}`, async () => {
      const merged = await autoMerge(ctx, h, masterSha);
      if (merged) masterSha = await ctx.clients.git.headSha(`origin/${baseOf(ctx)}`);
      return merged;
    });
  }
  for (const h of handles()) await guard(`verify ${h.id}`, () => verifyMerged(ctx, h));
  for (const h of handles()) await guard(`refresh ${h.id}`, () => refreshStale(ctx, h, masterSha));
  await guard("scout", async () => (await scoutIfDue(ctx, opts)) > 0);
  await guard("heartbeat", async () => {
    heartbeatIfDue(ctx);
    return false;
  });
  return acted;
}
