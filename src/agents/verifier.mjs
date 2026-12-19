// Verifier: an Omega agent with the gh and Sonar tools. Pushes, opens a draft PR on the fork, waits
// for SonarCloud's PR analysis and gate. Green: ready. Red on attempt 1: hand off to Fixer with the
// exact failing conditions. Red on attempt 2: needs_human_review, reason commented on the PR.
import { agent, tool } from "@future-agi/omega-core";
import { bump, isTerminal } from "../crew/task-handle.mjs";
import { formatFailingConditions } from "./fixer.mjs";

const RULES = [
  "Call push_branch, open_draft_pr and wait_for_gate, once each, in that order.",
  "If any tool returns stop: true, stop calling tools.",
  "If wait_for_gate returns status OK, call mark_ready.",
];

export const VERIFIER_INSTRUCTIONS = [
  "You are Verifier. You get a committed fix reviewed by SonarCloud.",
  ...RULES,
  "If it returns status ERROR, hand off to the fixer agent: reason = one line, payload = { conditions: the failing conditions exactly as returned }.",
  "Finish with one short line.",
].join("\n");

export const FINAL_VERIFIER_INSTRUCTIONS = [
  "You are Verifier, checking the Fixer's second and last attempt.",
  ...RULES,
  "If it returns status ERROR or PENDING, call give_up with a one-line reason naming the failing conditions.",
  "Finish with one short line.",
].join("\n");

export function createVerifierTools(ctx, handle, { pollMs = 30_000, gateTimeoutMs = 25 * 60_000 } = {}) {
  const { git, github, sonar } = ctx.clients;
  const base = ctx.config.github.baseBranch;
  const stop = (reason) => ({ stop: true, reason });

  const pushBranch = tool({
    name: "push_branch",
    description: "Push the task branch to the fork (never forced). Skips when the fork already has the commit.",
    inputSchema: {},
    execute: async () => {
      const task = handle.get();
      if (isTerminal(task)) return stop(`task already ${task.status}`);
      if (!task.commitSha) return stop("nothing committed; the Fixer did not finish");
      const remote = await git.remoteBranchSha(task.branch);
      if (remote === task.commitSha) {
        if (task.stepName === "committed") handle.step("verifier", "pushed", "fork already had the commit");
        return { pushed: false, alreadyThere: true };
      }
      if ((await git.headSha()) !== task.commitSha) await git.checkoutBranch(task.branch, `origin/${base}`);
      await git.push(task.branch);
      handle.step("verifier", "pushed", `${task.branch} @ ${task.commitSha.slice(0, 12)}`);
      return { pushed: true };
    },
  });

  const openDraftPr = tool({
    name: "open_draft_pr",
    description: "Open a draft PR against the base branch on the fork, or reuse the one already open.",
    inputSchema: {},
    execute: async () => {
      const task = handle.get();
      if (isTerminal(task)) return stop(`task already ${task.status}`);
      if (!["pushed", "pr_opened", "analysis_done", "gate_checked"].includes(task.stepName)) return stop("branch not pushed yet");
      const { issue } = task;
      const pr = await github.createDraftPr({
        branch: task.branch,
        base,
        title: `[Night Crew] ${issue.rule}: ${issue.message}`.slice(0, 120),
        body: [
          `Automated fix by Night Crew for SonarQube issue \`${issue.key}\` (tier ${task.tier}).`,
          "",
          `- Rule: \`${issue.rule}\``,
          `- File: \`${issue.file}\`${issue.line ? ` line ${issue.line}` : ""}`,
          `- Message: ${issue.message}`,
          "",
          "Opened as a draft; Night Crew marks it ready only when the SonarCloud quality gate is green.",
        ].join("\n"),
      });
      if (task.stepName === "pushed") {
        handle.step("verifier", "pr_opened", pr.url, { pr: { number: pr.number, url: pr.url, draft: pr.isDraft !== false } });
        handle.update((_t, state) => {
          state.openPrByFile[issue.file] = pr.number;
        });
      }
      return { number: pr.number, url: pr.url, created: pr.created };
    },
  });

  const waitForGate = tool({
    name: "wait_for_gate",
    description: "Wait for SonarCloud to analyse the PR's latest commit, then return the quality gate.",
    inputSchema: {},
    execute: async () => {
      const task = handle.get();
      if (isTerminal(task)) return stop(`task already ${task.status}`);
      if (!task.pr?.number) return stop("no PR yet");
      if (task.gate?.commitSha === task.commitSha && task.gate.status !== "PENDING") {
        return { cached: true, status: task.gate.status, failing: task.gate.failing };
      }
      const deadline = ctx.now().getTime() + gateTimeoutMs;
      let analysis;
      for (;;) {
        analysis = await sonar.pullRequestAnalysis(task.pr.number, { expectedSha: task.commitSha });
        if (analysis.analyzed || ctx.now().getTime() >= deadline) break;
        await ctx.sleep(pollMs);
      }
      if (!analysis.analyzed) {
        const minutes = Math.round(gateTimeoutMs / 60_000);
        handle.update((t) => {
          t.gate = { status: "PENDING", commitSha: t.commitSha, conditions: [], failing: [] };
        });
        handle.log("verifier", "GATE_TIMEOUT", `no analysis of ${task.commitSha.slice(0, 12)} within ${minutes} min`);
        // No gate means nothing to retry against: stop here rather than let the model hand off.
        handle.finish("verifier", "needs_human_review", `SonarCloud did not analyse the PR within ${minutes} min`);
        return stop("no quality gate result in time");
      }
      if (task.stepName === "pr_opened" || task.stepName === "committed" || task.stepName === "pushed") {
        handle.step("verifier", "analysis_done", `analysed ${analysis.analysisDate}`);
      }
      const gate = await sonar.qualityGate({ pullRequest: task.pr.number });
      handle.step("verifier", "gate_checked", `gate ${gate.status}${gate.failing.length ? ` failing: ${gate.failing.map((c) => c.metric).join(", ")}` : ""}`, (t, s) => {
        t.gate = { status: gate.status, commitSha: task.commitSha, analysisDate: analysis.analysisDate, conditions: gate.conditions, failing: gate.failing };
        t.retryInstructions = gate.passed ? task.retryInstructions ?? null : formatFailingConditions({ failing: gate.failing });
        bump(s, gate.passed ? "gatePass" : "gateFail");
      });
      return { status: gate.status, failing: gate.failing };
    },
  });

  const markReady = tool({
    name: "mark_ready",
    description: "Mark the draft PR ready for review. Refused unless the gate is green for the latest commit.",
    inputSchema: {},
    execute: async () => {
      const task = handle.get();
      if (task.status === "ready") return { ready: true, cached: true };
      if (isTerminal(task)) return stop(`task already ${task.status}`);
      if (task.gate?.status !== "OK" || task.gate.commitSha !== task.commitSha) return { refused: true, reason: "quality gate is not green for the latest commit" };
      const pr = await github.findPrForBranch(task.branch, { state: "open" });
      if (pr?.isDraft) await github.markReady(task.pr.number);
      handle.update((t) => {
        t.pr = { ...t.pr, draft: false };
      });
      handle.finish("verifier", "ready", `gate green; PR #${task.pr.number} ready for review`);
      return { ready: true };
    },
  });

  const giveUp = tool({
    name: "give_up",
    description: "Stop after the second red gate: comment the reason on the PR and mark the task for human review.",
    inputSchema: { reason: "string" },
    execute: async ({ reason }) => {
      const task = handle.get();
      if (isTerminal(task)) return stop(`task already ${task.status}`);
      if (task.gate?.status === "OK") return { refused: true, reason: "gate is green; call mark_ready" };
      return giveUpWith(ctx, handle, reason);
    },
  });

  return { pushBranch, openDraftPr, waitForGate, markReady, giveUp };
}

// Comments on the PR once (tracked in state), then marks the task for human review.
export async function giveUpWith(ctx, handle, reason) {
  const task = handle.get();
  const conditions = formatFailingConditions(task.gate);
  const full = `${reason}${conditions ? `\n\nFailing quality gate conditions:\n${conditions}` : ""}`;
  if (task.pr?.number && !task.commentPosted) {
    await ctx.clients.github.comment(task.pr.number, `Night Crew stopped on this PR and needs a human.\n\n${full}`);
    handle.update((t) => {
      t.commentPosted = true;
    });
  }
  handle.finish("verifier", "needs_human_review", reason);
  return { stop: true, reason };
}

export function verifierAgents(ctx, tools) {
  const shared = [tools.pushBranch, tools.openDraftPr, tools.waitForGate, tools.markReady];
  const first = agent({
    id: "verifier",
    name: "Verifier",
    instructions: VERIFIER_INSTRUCTIONS,
    model: ctx.modelIds.verifier,
    tools: shared,
    handoffs: ["fixer"],
  });
  const final = agent({
    id: "verifier-final",
    name: "Verifier (final attempt)",
    instructions: FINAL_VERIFIER_INSTRUCTIONS,
    model: ctx.modelIds.verifier,
    tools: [...shared, tools.giveUp],
  });
  return { first, final };
}
