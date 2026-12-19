// Memory across nights, on Omega's memory API (@future-agi/omega-memory).
//
// FileMemoryStore cannot write on Windows without symlink rights (every write takes a symlink lock and
// fails with EPERM otherwise), so the records live in an InMemoryMemoryStore and are saved as an Omega
// portable memory bundle (sealed, hash-chained, verified on load) at runs/memory/night-crew-memory.json.
// The file is committed: it holds rules, files, outcomes and redacted reasons, never secrets.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { InMemoryMemoryStore, exportPortableMemoryBundleFromStore, importPortableMemoryBundle, parsePortableMemoryBundle, serializePortableMemoryBundle } from "@future-agi/omega-memory";
import { redact, secretsFromEnv } from "../redact.mjs";

export const MEMORY_TAG = "night-crew";
const OUTCOME_STATUSES = new Set(["ready", "merged", "needs_human_review", "failed", "deferred"]);
// Outcomes that mean "don't try this blindly again".
const BAD = new Set(["needs_human_review", "failed"]);

export async function openCrewMemory(file, { secrets = secretsFromEnv(), log = () => {} } = {}) {
  const store = new InMemoryMemoryStore();
  if (existsSync(file)) {
    const { bundle, verification } = parsePortableMemoryBundle(readFileSync(file, "utf8"));
    const res = verification.ok ? await importPortableMemoryBundle(bundle, store, { preserveIds: true }) : { refused: true, verification };
    if (res.refused) {
      // Fail closed: a bundle that does not verify is set aside, never half-loaded.
      const aside = `${file}.refused-${Date.now()}`;
      renameSync(file, aside);
      log("MEMORY_REFUSED", `memory bundle failed verification (${res.verification.violations.map((v) => v.code).join(", ")}); set aside as ${aside}`);
    }
  }

  async function save() {
    const text = serializePortableMemoryBundle(await exportPortableMemoryBundleFromStore(store, { exporterId: "night-crew" }));
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    try {
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  const all = async () => (await store.list("global")).filter((r) => r.tags.includes(MEMORY_TAG));
  const outcomes = async () => (await all()).filter((r) => r.metadata?.type === "outcome").sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  // One record per (night, task, status): safe to call again after a restart.
  async function recordOutcome(night, task) {
    if (!OUTCOME_STATUSES.has(task.status)) return null;
    const status = task.status === "merged" && task.verify?.status === "still_open" ? "merged_still_open" : task.status;
    const key = `${night}|${task.id}|${status}`;
    if ((await outcomes()).some((r) => r.metadata.key === key)) return null;
    const reason = task.reason ? redact(task.reason, secrets).slice(0, 300) : null;
    const record = await store.put({
      scope: "global",
      kind: "episodic",
      content: `${night}: ${task.issue.rule} in ${task.issue.file} (${task.tier}) ${status}${reason ? `: ${reason}` : ""}`,
      tags: [MEMORY_TAG, "outcome", task.issue.rule, status],
      importance: BAD.has(status) || status === "merged_still_open" ? 0.8 : 0.5,
      metadata: {
        type: "outcome",
        key,
        night,
        issueKey: task.issue.key,
        rule: task.issue.rule,
        file: task.issue.file,
        tier: task.tier,
        status,
        reason,
        pr: task.pr?.number ?? null,
        summary: task.fix?.summary ? redact(task.fix.summary, secrets).slice(0, 200) : null,
      },
    });
    await save();
    return record;
  }

  // Latest bad outcome of this issue on an earlier night, or null.
  async function priorFailure(issueKey, currentNight) {
    const bad = (await outcomes()).filter((r) => r.metadata.issueKey === issueKey && r.metadata.night !== currentNight && (BAD.has(r.metadata.status) || r.metadata.status === "merged_still_open"));
    return bad.at(-1)?.metadata ?? null;
  }

  // One short line of what earlier nights learned about a rule, or null.
  async function lessonFor(rule) {
    const seen = (await outcomes()).filter((r) => r.metadata.rule === rule);
    if (!seen.length) return null;
    const merged = seen.filter((r) => r.metadata.status === "merged");
    const bad = seen.filter((r) => BAD.has(r.metadata.status) || r.metadata.status === "merged_still_open").at(-1);
    const parts = [];
    if (merged.length) parts.push(`${merged.length} earlier fix(es) for this rule merged with a green gate${merged.at(-1).metadata.summary ? ` (last: ${merged.at(-1).metadata.summary})` : ""}`);
    if (bad) parts.push(`one on ${bad.metadata.night} in ${bad.metadata.file} ended ${bad.metadata.status}${bad.metadata.reason ? `: ${bad.metadata.reason}` : ""}`);
    return parts.length ? `Lessons from earlier nights: ${parts.join("; ")}.`.slice(0, 400) : null;
  }

  // The numbers of one finished night, kept for "compared with last night".
  async function recordNightSummary(night, numbers) {
    const key = `${night}|summary`;
    if ((await all()).some((r) => r.metadata?.key === key)) return null;
    const record = await store.put({
      scope: "global",
      kind: "semantic",
      content: `${night}: open issues ${numbers.before ?? "?"} -> ${numbers.after ?? "?"}, ${numbers.merged} merged, ${numbers.verifiedFixed} verified fixed, ${numbers.needsYou} need a human`,
      tags: [MEMORY_TAG, "night-summary"],
      importance: 0.6,
      metadata: { type: "night-summary", key, night, ...numbers },
    });
    await save();
    return record;
  }

  async function previousNightSummary(night) {
    const earlier = (await all()).filter((r) => r.metadata?.type === "night-summary" && r.metadata.night < night).sort((a, b) => a.metadata.night.localeCompare(b.metadata.night));
    return earlier.at(-1)?.metadata ?? null;
  }

  return { store, file, save, all, outcomes, recordOutcome, priorFailure, lessonFor, recordNightSummary, previousNightSummary };
}

// Records every finished task of the night that memory does not have yet. Called after each task, each
// patrol pass and at the end of the night, so a worker killed between a task and its record catches up.
export async function syncOutcomes(ctx) {
  if (!ctx.memory) return 0;
  let n = 0;
  for (const task of ctx.store.load().tasks) {
    try {
      if (await ctx.memory.recordOutcome(ctx.nightId, task)) n += 1;
    } catch (err) {
      ctx.logger.log({ agent: "crew", event: "MEMORY_WRITE_FAILED", msg: String(err.message).slice(0, 200) });
      return n;
    }
  }
  if (n) ctx.logger.log({ agent: "crew", event: "MEMORY_SAVED", msg: `${n} outcome(s) remembered for later nights` });
  return n;
}
