// The morning report, in exactly three pieces: the dashboard page (which is the report, written to
// runs/reports/ and docs/ for GitHub Pages), a comic strip inside it, and one Discord embed announcing
// it. Every number comes from saved state or the run log; the Reporter agent only writes words.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FALLBACK_NARRATIVE, writeNarrative, writePunchline } from "../agents/reporter.mjs";
import { renderDashboard, renderIndex } from "../report/dashboard.mjs";
import { buildDiscordEmbed, discordPayload } from "../report/embed.mjs";
import { istTime, plural, shiftText, slug, withSlash } from "../report/format.mjs";
import { issueLabel, topicInfo, topicOf } from "../report/rules.mjs";
import { traceFileFor } from "../omega/tracing.mjs";
import { syncOutcomes } from "./memory.mjs";
import { nightNumbers } from "./metrics.mjs";

export const DEFAULT_DASHBOARD_BASE_URL = "https://lohith047.github.io/night-crew/";
export const CREW_REPO = "lohith047/night-crew";
export const CREW_SONAR_KEY = "lohith047_night-crew";
export const REPOST_NOTE = "(re-post: new format)";
export const repostNote = (reason) => (typeof reason === "string" && reason ? `(re-post: ${reason})` : REPOST_NOTE);

const LINE = /^(\S+) \[([\w-]+)\](?: task=(\S+))?(?: step=(\d+))?(?: attempt=(\d+))? event=(\w+)(?: msg="(.*)")?$/;
const ERROR_EVENTS = new Set(["WORKFLOW_FAILED", "MERGE_FAILED", "PATROL_ERROR", "SCOUT_FAILED", "KILL_INCOMPLETE", "END_COUNTS_FAILED", "GATE_TIMEOUT", "HEARTBEAT_FAILED"]);
const EARLY_END_MS = 10 * 60_000;
// Patrol or Scout work that succeeded: a PATROL_ERROR followed by one of these has recovered.
const RECOVERY_EVENTS = new Set(["SCOUT_DONE", "MERGED", "VERIFIED_FIXED", "VERIFY_FAILED", "PATROL_TESTS_PASSED", "PATROL_REBASE_PUSHED", "PATROL_REBASE_DONE"]);
const NETWORK_WORDS = ["unable to access", "could not resolve", "failed to connect", "timed out", "network", "econnreset", "enotfound"];

// Groups PATROL_ERRORs into incidents. An incident is recovered when patrol or Scout succeeds after its
// last error; recovered incidents are not failures. Returns { recovered, unrecovered } (unrecovered as
// the raw error events).
export function patrolIncidents(events) {
  const recovered = [];
  let open = null;
  for (const e of events) {
    if (e.event === "PATROL_ERROR") {
      open ??= { errors: [] };
      open.errors.push(e);
    } else if (open && RECOVERY_EVENTS.has(e.event)) {
      recovered.push({ ...open, recoveredAt: e.at });
      open = null;
    }
  }
  return { recovered: recovered.map(describeIncident), unrecovered: open ? open.errors : [] };
}

function describeIncident({ errors, recoveredAt }) {
  const first = errors[0].at;
  const last = errors.at(-1).at;
  const network = errors.some((e) => NETWORK_WORDS.some((w) => e.msg.toLowerCase().includes(w)));
  const when = istTime(first) === istTime(last) ? `at ${istTime(first)} IST` : `${istTime(first)}–${istTime(last)} IST`;
  const what = network ? "Network down" : "Patrol errors";
  const detail = network ? `git could not reach GitHub; ${plural(errors.length, "patrol error")}` : plural(errors.length, "patrol error");
  return {
    from: first,
    to: last,
    recoveredAt,
    errors: errors.length,
    network,
    text: `${what} ${when} (${detail}); crew kept running; patrol succeeded again at ${istTime(recoveredAt)} IST.`,
  };
}

export function parseLog(text) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = LINE.exec(line.trim());
    if (!m) continue;
    events.push({ at: m[1], agent: m[2], task: m[3] ?? null, event: m[6], msg: (m[7] ?? "").replaceAll(String.raw`\"`, '"') });
  }
  return events;
}

// "window ends …" belongs to the header, not to every row. Plain string code, no regex.
export function tidy(msg) {
  const isWindow = (s) => {
    const l = s.toLowerCase();
    return l.startsWith("window ends") || l.startsWith("window end ") || l.startsWith("window_end") || l.startsWith("window_ends");
  };
  return String(msg ?? "")
    .split(";")
    .map((clause) => clause.trim())
    .filter((clause) => clause && !isWindow(clause))
    .map((clause) => clause.split(" ").filter((w) => !isWindow(w)).join(" ").trim())
    .filter(Boolean)
    .join("; ");
}

// key=value words of a log message, e.g. { merged: "7", open_prs: "0" }.
function keyValues(msg) {
  const kv = {};
  for (const word of String(msg ?? "").split(/[\s;]/)) {
    const i = word.indexOf("=");
    if (i > 0) kv[word.slice(0, i)] = word.slice(i + 1);
  }
  return kv;
}

export function heartbeatText(msg) {
  const kv = keyValues(msg);
  const parts = [];
  if (kv.queue !== undefined) parts.push(`${kv.queue} queued`);
  if (kv.blocked && kv.blocked !== "0") parts.push(`${kv.blocked} waiting on a busy file`);
  if (kv.open_prs !== undefined) parts.push(`${kv.open_prs} open PRs`);
  if (kv.merges !== undefined) parts.push(`${kv.merges} merged`);
  if (kv.verified_fixed !== undefined) parts.push(`${kv.verified_fixed} verified fixed`);
  return parts.join(", ") || "all quiet";
}

export function nightEndText(msg) {
  const kv = keyValues(msg);
  const arrow = String(msg ?? "").split(";")[0].replace("->", "→").trim();
  const parts = [arrow.startsWith("open issues") ? arrow : null, kv.merged !== undefined ? `${kv.merged} merged` : null, kv.verified_fixed !== undefined ? `${kv.verified_fixed} verified fixed` : null].filter(Boolean);
  return parts.length ? `Shift ended: ${parts.join(", ")}.` : "Shift ended.";
}

const PHASE_WORDS = { scouting: "reading the issue list", fixing: "fixing", patrolling: "patrolling", reporting: "writing the report" };

// Plain English for a RESUMED line; never internal names (superstep, fix_1, phase).
export function resumeText(msg, name, { afterChaos = false } = {}) {
  const m = String(msg ?? "");
  const why = afterChaos ? " after the chaos test" : "";
  if (!name) {
    const phase = Object.keys(PHASE_WORDS).find((p) => m.includes(`phase ${p}`));
    return `Worker restarted${why} and went back to ${phase ? PHASE_WORDS[phase] : "work"} where it left off.`;
  }
  if (m.startsWith("from checkpoint")) return `Resumed ${name} from its checkpoint${why}; finished steps were not redone.`;
  if (m.startsWith("interrupted Tirion run")) return `Resumed ${name}${why}: the half-finished Tirion run was reset and started again.`;
  if (m.startsWith("commit already made")) return `Resumed ${name}${why}: its commit had already landed, so it was recorded, not redone.`;
  if (m.startsWith("patrol rebase")) return `Resumed the rebase of ${name}${why} where it stopped.`;
  return `Resumed ${name}${why}.`;
}

const AFTER_CHAOS_MS = 10 * 60_000;
const sonarIssueUrl = (project, key) => `https://sonarcloud.io/project/issues?id=${encodeURIComponent(project)}&open=${encodeURIComponent(key)}`;

// Rows never show raw issue keys: a task is "app.js:42 · parseInt → Number.parseInt", with its PR link.
function timelineItems(events, chaos, { byId, prUrl, scrub, incidents = [] }) {
  const items = incidents.map((i) => ({ at: i.from, kind: "incident", text: `Recovered incident: ${i.text}` }));
  const row = (e, kind, text, t) => items.push({ at: e.at, kind, text, url: t ? prUrl(t) : null, linkText: t?.pr?.number ? `PR #${t.pr.number}` : null });
  const label = (e) => {
    const t = e.task ? byId.get(e.task) : null;
    return { t, name: t ? issueLabel(t.issue) : e.task ? scrub(e.task) : "a task" };
  };
  const chaosResumes = new Set(chaos.map((c) => c.resumeIndex).filter((i) => i !== null));
  let heartbeats = 0;
  let lastBeat = null;
  let lastChaosAt = -Infinity;
  events.forEach((e, i) => {
    if (e.event === "CHAOS_KILL" || e.event === "WORKER_EXITED") lastChaosAt = Date.parse(e.at);
    const afterChaos = Date.parse(e.at) - lastChaosAt <= AFTER_CHAOS_MS;
    const msg = scrub(tidy(e.msg));
    const { t, name } = label(e);
    switch (e.event) {
      case "NIGHT_START":
        items.push({ at: e.at, kind: "start", text: "Shift started." });
        break;
      case "NIGHT_REOPENED":
        items.push({ at: e.at, kind: "start", text: "Shift reopened for a later window." });
        break;
      case "TASK_START":
        row(e, "task", `Started ${name}${t ? ` (${t.tier})` : ""}`, t);
        break;
      case "MERGED":
        row(e, "merge", `Merged: ${name}`, t);
        break;
      case "TASK_READY":
        row(e, "task", `Ready for review: ${name}`, t);
        break;
      case "TASK_STOPPED":
        row(e, "crash", `Stopped: ${name} — ${msg.replace(/^needs_human_review:\s*/, "needs a human: ")}`, t);
        break;
      case "VERIFIED_FIXED":
        row(e, "verify", `Verified fixed by SonarCloud: ${name}`, t);
        break;
      case "CHAOS_KILL": {
        const c = chaos.find((x) => x.killedAt === e.at);
        const back = c?.resumedAt ? `back at ${istTime(c.resumedAt)} IST, ${Math.max(0, Math.round((Date.parse(c.resumedAt) - Date.parse(e.at)) / 1000))}s later` : "no resume logged";
        items.push({ at: e.at, kind: "chaos", text: `Deliberate chaos test: the supervisor pulled the plug on the worker; ${back}.` });
        break;
      }
      case "RESUMED":
        if (chaosResumes.has(i)) break;
        if (e.task) row(e, "resume", resumeText(e.msg, name, { afterChaos }), t);
        else row(e, "resume", resumeText(e.msg, null, { afterChaos }), null);
        break;
      case "USAGE_LIMIT":
        items.push({ at: e.at, kind: "pause", text: `Claude plan pause: ${msg.replaceAll("five_hour", "five-hour")}` });
        break;
      case "USAGE_LIMIT_OVER":
        items.push({ at: e.at, kind: "pause", text: `Claude plan limit reset; Tirion work resumed.` });
        break;
      case "WORKER_EXITED":
        items.push({ at: e.at, kind: "crash", text: `The worker crashed and was restarted: ${msg}` });
        break;
      case "HEARTBEAT":
        heartbeats += 1;
        lastBeat = e;
        break;
      case "NIGHT_END":
        items.push({ at: e.at, kind: "end", text: nightEndText(e.msg) });
        break;
      default:
        break;
    }
  });
  if (heartbeats && lastBeat) {
    items.push({ at: lastBeat.at, kind: "info", text: `${plural(heartbeats, "heartbeat")} logged through the night (about every 10 minutes); the last one: ${heartbeatText(lastBeat.msg)}.` });
  }
  return items.sort((a, b) => a.at.localeCompare(b.at));
}

const TIER_TYPE = { T3: "VULNERABILITY", T2: "BUG", T1: "CODE_SMELL" };
const QUALITY = { VULNERABILITY: 0, SECURITY_HOTSPOT: 0, BUG: 1, CODE_SMELL: 2 };
const SEVERITY_WEIGHT = { BLOCKER: 8, CRITICAL: 5, MAJOR: 3, MINOR: 1, INFO: 0.5 };
const KINDS = [["security issue", "security issues"], ["bug", "bugs"], ["code smell", "code smells"]];
const humanEvent = (event) => event.toLowerCase().replace(/_/g, " ");

// One action per topic (URL validation, CI workflows, …) across the Needs-you groups, ranked by impact:
// security, then reliability, then the rest; within that by severity, then size.
function topicActions(groups) {
  const topics = new Map();
  for (const g of groups) {
    if (g.id === "ready-prs" || g.id === "stopped-fixes") continue;
    for (const it of g.items) {
      const topic = topicOf(it);
      if (!topics.has(topic)) topics.set(topic, { topic, items: [], anchor: g.id });
      topics.get(topic).items.push(it);
    }
  }
  return [...topics.values()].map(({ topic, items, anchor }) => {
    const info = topicInfo(topic, items[0]);
    const quality = Math.min(...items.map((i) => QUALITY[i.type] ?? 2));
    const score = items.reduce((n, i) => n + (SEVERITY_WEIGHT[i.severity] ?? 1), 0);
    const n = items.length;
    const [one, many] = info.special ? ["warning", "warnings"] : KINDS[quality];
    const verb = info.special || quality === 2 ? "Look at" : "Review";
    const files = [...new Set(items.map((i) => i.file).filter(Boolean))];
    const detail = files.length ? `in ${files.slice(0, 2).join(", ")}${files.length > 2 ? ` and ${plural(files.length - 2, "more file")}` : ""}` : null;
    return { text: `${verb} ${n} ${info.label} ${n === 1 ? one : many}${info.hint ? ` (${info.hint})` : ""}`, detail, url: `#needs-${anchor}`, rank: [quality, info.special ? 2 : 1, -score, -n] };
  });
}

const byRank = (a, b) => {
  for (let i = 0; i < a.rank.length; i += 1) if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i];
  return 0;
};

function needsGroups(state, { prUrl, where }) {
  const project = state.target.sonarProject;
  const taken = new Set();
  const groups = [];
  const add = (id, label, items) => items.length && groups.push({ id: slug(id, taken), label, items });
  const taskItem = (t, message) => ({ key: t.issue.key, rule: t.issue.rule, file: t.issue.file, where: where(t), message, type: TIER_TYPE[t.tier] ?? null, severity: null, prUrl: prUrl(t), sonarUrl: sonarIssueUrl(project, t.issue.key) });
  add("ready-prs", "PRs ready for your review", state.tasks.filter((t) => t.status === "ready").map((t) => taskItem(t, `${t.tier} fix, quality gate green`)));
  add("stopped-fixes", "Fixes that stopped for a human", state.tasks.filter((t) => t.status === "needs_human_review").map((t) => taskItem(t, t.reason ?? "needs a human")));
  add("deferred", "Deferred to the next night", state.tasks.filter((t) => t.status === "deferred").map((t) => taskItem(t, t.reason ?? "deferred")));
  const byReason = new Map();
  for (const s of state.scout?.skipped ?? []) {
    if (!s.reason.startsWith("needs_human_review")) continue;
    const reason = s.reason.replace(/^needs_human_review:\s*/, "").replace(/\.\s*$/, "");
    if (!byReason.has(reason)) byReason.set(reason, []);
    byReason.get(reason).push({ key: s.issueKey, rule: s.rule ?? null, file: s.file ?? null, where: s.file ? `${s.file}${s.line ? `:${s.line}` : ""}` : null, message: s.message ?? null, type: s.type ?? null, severity: s.severity ?? null, prUrl: null, sonarUrl: sonarIssueUrl(project, s.issueKey) });
  }
  [...byReason.entries()].sort((a, b) => b[1].length - a[1].length).forEach(([reason, items]) => add(reason, reason.charAt(0).toUpperCase() + reason.slice(1), items));
  return groups;
}

export function reportData(state, { logText = "", chaosKills = [] } = {}) {
  const numbers = nightNumbers(state, { chaosKills });
  const startMs = Date.parse(state.startedAt);
  const endMs = state.endedAt ? Date.parse(state.endedAt) : Infinity;
  const events = parseLog(logText).filter((e) => Date.parse(e.at) >= startMs && Date.parse(e.at) <= endMs);
  const repo = state.target.repo;
  const prUrl = (t) => t.pr?.url ?? (t.pr?.number ? `https://github.com/${repo}/pull/${t.pr.number}` : null);
  const where = (t) => `${t.issue.file}${t.issue.line ? `:${t.issue.line}` : ""}`;

  const fixed = state.tasks
    .filter((t) => t.status === "merged" || t.status === "ready")
    .map((t) => ({ id: t.id, tier: t.tier, rule: t.issue.rule, where: where(t), message: t.issue.message, pr: t.pr?.number ?? null, url: prUrl(t), status: t.status, verified: t.verify?.status ?? null }));

  // Issue keys never reach a person: they become "file:line · rule description".
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  const keyLabels = new Map();
  for (const s of state.scout?.skipped ?? []) keyLabels.set(s.issueKey, s.file ? issueLabel(s) : "an issue");
  for (const t of state.tasks) keyLabels.set(t.id, issueLabel(t.issue));
  const keys = [...keyLabels.keys()].filter((k) => k.length >= 6).sort((a, b) => b.length - a.length);
  const scrub = (text) => keys.reduce((s, k) => s.replaceAll(k, keyLabels.get(k)), String(text ?? ""));
  const label = (t) => issueLabel(t.issue);

  // A recovered network or patrol outage is an incident, never a failure.
  const { recovered: incidents, unrecovered } = patrolIncidents(events);
  const unrecoveredSet = new Set(unrecovered);
  const failedTasks = state.tasks.filter((t) => t.status === "failed" || t.status === "needs_human_review");
  const failures = [
    ...failedTasks.map((t) => ({ what: label(t), action: `Check the stopped fix: ${label(t)}`, why: scrub(t.reason ?? t.status), url: prUrl(t) })),
    ...state.tasks.filter((t) => t.verify?.status === "still_open").map((t) => ({ what: `${label(t)}: merged but still open on master`, action: `Check PR #${t.pr?.number}: ${label(t)} is still open on master`, why: "SonarCloud still reports the issue after re-analysis", url: prUrl(t) })),
    ...events.filter((e) => ERROR_EVENTS.has(e.event) && (e.event !== "PATROL_ERROR" || unrecoveredSet.has(e))).map((e) => {
      const what = `${humanEvent(e.event)} at ${istTime(e.at)} IST${e.task && byId.has(e.task) ? ` (${label(byId.get(e.task))})` : ""}`;
      return { what: what.charAt(0).toUpperCase() + what.slice(1), action: `Check the ${what}`, why: scrub(tidy(e.msg)), url: null };
    }),
  ];

  const groups = needsGroups(state, { prUrl, where });
  const needsCount = groups.reduce((n, g) => n + g.items.length, 0);

  const chaos = events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.event === "CHAOS_KILL")
    .map(({ e: kill, i: killIndex }) => {
      const j = events.findIndex((e, k) => k > killIndex && e.event === "RESUMED" && !e.task);
      const resumed = j === -1 ? null : events[j];
      return { killedAt: kill.at, killed: kill.msg, resumedAt: resumed?.at ?? null, resumed: resumed ? tidy(resumed.msg) : null, resumeIndex: j === -1 ? null : j };
    });
  const crashes = events.filter((e) => e.event === "WORKER_EXITED").length;
  const chaosTests = Math.max(numbers.chaosKills, chaos.length);

  // Your 5-minute morning: anything that really broke, then (a) PRs ready for review, (b) the deferred
  // fixes they unblock, (c) the needs-you groups by impact (security, reliability, the rest). Recovered
  // incidents never. Plain, verb-first, no keys or raw reasons.
  const ready = state.tasks.filter((t) => t.status === "ready").sort((a, b) => (a.pr?.number ?? 0) - (b.pr?.number ?? 0));
  const readyActions = ready.map((t) => ({ text: `Review PR #${t.pr?.number}: ${label(t)}`, detail: `${t.tier} fix, quality gate green`, url: prUrl(t) }));
  const blockedBy = new Map();
  for (const t of state.tasks.filter((x) => x.status === "deferred")) {
    const m = /waiting for PR #(\d+)/.exec(t.reason ?? "");
    if (!m) continue;
    if (!blockedBy.has(m[1])) blockedBy.set(m[1], []);
    blockedBy.get(m[1]).push(t);
  }
  const unblockActions = [...blockedBy.entries()].map(([pr, tasks]) => {
    const files = [...new Set(tasks.map((t) => t.issue.file))].join(", ");
    return { text: `Merge or close PR #${pr} to unblock ${plural(tasks.length, "deferred fix", "deferred fixes")} on ${files}`, detail: "they wait under the one-open-PR-per-file rule and run on the next night", url: "#needs-deferred" };
  });
  const groupActions = topicActions(groups).sort(byRank).map(({ text, detail, url }) => ({ text, detail, url }));
  const actions = [...failures.map((f) => ({ text: f.action, detail: f.why, url: f.url ?? "#wrong" })), ...readyActions, ...unblockActions, ...groupActions].slice(0, 3);

  const before = numbers.baseline?.total;
  const after = numbers.endCounts?.total;
  const parts = [`${before ?? "?"} → ${after ?? "?"} issues`, `${numbers.prs.merged} merged`];
  if (chaosTests) parts.push(`${plural(chaosTests, "chaos test")} survived`);
  if (crashes) parts.push(`${plural(crashes, "crash", "crashes")} recovered`);
  const endedEarly = !state.endedAt || (state.windowEnd ? Date.parse(state.endedAt) < Date.parse(state.windowEnd) - EARLY_END_MS : false);

  return {
    nightId: state.nightId,
    repo,
    sonarProject: state.target.sonarProject,
    headline: parts.join(" · "),
    numbers,
    fixed,
    failures,
    failedFixes: failedTasks.length,
    incidents,
    needsGroups: groups,
    needsCount,
    // kept for the comparison with earlier nights (memory stores crashesSurvived)
    needsYou: groups.flatMap((g) => g.items),
    chaos,
    chaosTests,
    crashes,
    crashesSurvived: chaosTests + crashes,
    pauses: state.claudePauses ?? [],
    actions,
    timelineItems: timelineItems(events, chaos, { byId, prUrl, scrub, incidents }),
    startedAt: state.startedAt,
    endedAt: state.endedAt ?? null,
    endedEarly,
    shift: shiftText(state.startedAt, state.endedAt ?? null),
    runLabel: state.runLabel ?? null,
  };
}

// The numbers a night leaves in memory for the next night's comparison.
export function summaryNumbers(d) {
  return {
    before: d.numbers.baseline?.total ?? null,
    after: d.numbers.endCounts?.total ?? null,
    merged: d.numbers.prs.merged,
    verifiedFixed: d.numbers.verifiedFixed,
    needsYou: d.needsCount,
    failures: d.failures.length,
    crashesSurvived: d.crashesSurvived,
    costUsd: Number(d.numbers.tokens.costUsd.toFixed(4)),
  };
}

const COMPARED = [
  ["after", "Open issues at the end"],
  ["merged", "Merged"],
  ["verifiedFixed", "Verified fixed"],
  ["failures", "Things that went wrong"],
  ["needsYou", "Waiting for a human"],
  ["crashesSurvived", "Chaos tests and crashes survived"],
  ["costUsd", "Haiku cost (USD)"],
];

// "Compared with last night": both sides come from memory and state, never from a model.
export function compareNights(current, previous) {
  if (!previous) return { previousNight: null, rows: [] };
  const rows = COMPARED.filter(([k]) => current[k] !== null && current[k] !== undefined && previous[k] !== null && previous[k] !== undefined).map(([k, label]) => {
    const delta = Number((current[k] - previous[k]).toFixed(4));
    return { key: k, label, tonight: current[k], lastNight: previous[k], delta };
  });
  return { previousNight: previous.night, rows };
}

export function dashboardUrls(ctx, nightId) {
  const base = withSlash(ctx.config?.dashboard?.baseUrl ?? DEFAULT_DASHBOARD_BASE_URL);
  return { base, page: `${base}nights/${nightId}.html`, index: base };
}

export function reportLinks(ctx, d) {
  const crew = `https://github.com/${CREW_REPO}`;
  const traceFile = ctx.traceFile ?? traceFileFor(ctx.paths.runsDir, d.nightId);
  return {
    runLog: `${crew}/blob/main/runs/night-shift-${d.nightId}.log`,
    trace: existsSync(traceFile) ? `${crew}/blob/main/runs/traces/${d.nightId}.jsonl` : null,
    sonarTarget: `https://sonarcloud.io/project/overview?id=${encodeURIComponent(d.sonarProject)}`,
    sonarCrew: `https://sonarcloud.io/project/overview?id=${CREW_SONAR_KEY}`,
    repo: crew,
    index: dashboardUrls(ctx, d.nightId).index,
  };
}

// Older nights recorded skipped issues by key only: fill in rule, file, line and message from SonarCloud
// once, and keep them in state.
export async function enrichSkipped(ctx) {
  const state = ctx.store.load();
  const bare = (state.scout?.skipped ?? []).filter((s) => s.reason.startsWith("needs_human_review") && !s.type);
  if (!bare.length || !ctx.clients?.sonar) return 0;
  const found = new Map();
  try {
    for (const i of await ctx.clients.sonar.listOpenIssues()) found.set(i.key, i);
    for (const s of bare) {
      if (!found.has(s.issueKey) && ctx.clients.sonar.issue) {
        const i = await ctx.clients.sonar.issue(s.issueKey);
        if (i) found.set(i.key, i);
      }
    }
  } catch (err) {
    ctx.logger.log({ agent: "reporter", event: "REPORT_ENRICH_FAILED", msg: String(err.message).slice(0, 200) });
    return 0;
  }
  let n = 0;
  ctx.store.update((s) => {
    for (const item of s.scout.skipped) {
      const i = found.get(item.issueKey);
      if (!i?.rule || item.type) continue;
      const colon = (i.component ?? "").indexOf(":");
      Object.assign(item, { rule: i.rule, file: colon === -1 ? null : i.component.slice(colon + 1), line: i.line ?? null, message: i.message ?? null, type: i.type ?? null, severity: i.severity ?? null });
      n += 1;
    }
  });
  return n;
}

function writeDocs(docsDir, nightId, html) {
  mkdirSync(join(docsDir, "nights"), { recursive: true });
  const page = join(docsDir, "nights", `${nightId}.html`);
  writeFileSync(page, html);
  const nights = readdirSync(join(docsDir, "nights"))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.html$/.test(f))
    .map((f) => {
      const text = readFileSync(join(docsDir, "nights", f), "utf8");
      const headline = /<meta name="nc-headline" content="([^"]*)">/.exec(text)?.[1] ?? "";
      const label = /<meta name="nc-label" content="([^"]*)">/.exec(text)?.[1] ?? null;
      const decoded = headline.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      return { nightId: f.slice(0, 10), headline: decoded, label, href: `nights/${f}` };
    });
  const index = join(docsDir, "index.html");
  writeFileSync(index, renderIndex(nights));
  return { page, index };
}

// Writes the dashboard and posts the Discord embed once per night. Safe to repeat: the narrative and
// punchline are kept in state (model calls happen once per night) and every post is recorded.
// `repost: true` posts one extra embed marked "(re-post: new format)", once per night.
// `freshNarrative: true` ignores the cached narrative once and writes a new one.
// `label` (e.g. "Test run") marks the night on its dashboard and in the index; it changes no numbers.
export async function generateReport(ctx, { voice = writeNarrative, punchlineVoice = writePunchline, repost = false, freshNarrative = false, label } = {}) {
  const log = (event, msg) => ctx.logger.log({ agent: "reporter", event, msg });
  if (!ctx.store.load()) throw new Error(`no saved state for night ${ctx.nightId}`);
  if (label !== undefined) {
    ctx.store.update((s) => {
      s.runLabel = label || null;
    });
  }
  // The report is the end of the night: anything memory has not recorded yet is recorded now.
  await syncOutcomes(ctx);
  await enrichSkipped(ctx);
  const state = ctx.store.load();
  const logText = existsSync(ctx.logger.file) ? readFileSync(ctx.logger.file, "utf8") : "";
  const data = reportData(state, { logText, chaosKills: ctx.chaosKills?.() ?? [] });
  const previous = await ctx.memory?.previousNightSummary(state.nightId).catch(() => null);
  data.compared = compareNights(summaryNumbers(data), previous ?? null);

  let narrative = freshNarrative ? null : state.report?.narrative;
  if (!narrative) {
    try {
      narrative = await voice(ctx, data);
    } catch (err) {
      log("REPORT_VOICE_FAILED", String(err.message).slice(0, 200));
      narrative = FALLBACK_NARRATIVE;
    }
    ctx.store.update((s) => {
      s.report = { ...s.report, narrative };
    });
  }
  let punchline = state.report?.punchline;
  if (punchline === undefined) {
    try {
      punchline = (await punchlineVoice(ctx, data)) ?? "";
    } catch (err) {
      log("REPORT_PUNCHLINE_FAILED", String(err.message).slice(0, 200));
      punchline = "";
    }
    ctx.store.update((s) => {
      s.report = { ...s.report, punchline };
    });
  }

  const urls = dashboardUrls(ctx, state.nightId);
  const html = renderDashboard(data, { narrative, punchline: punchline || null, links: reportLinks(ctx, data) });
  const dir = join(ctx.paths.runsDir, "reports");
  mkdirSync(dir, { recursive: true });
  const files = { html: join(dir, `morning-${state.nightId}.html`) };
  writeFileSync(files.html, html);
  const docs = writeDocs(ctx.paths.docsDir ?? join(ctx.paths.runsDir, "..", "docs"), state.nightId, html);
  files.docsPage = docs.page;
  files.docsIndex = docs.index;

  const post = async (footerNote) => {
    if (!ctx.clients.discord) return { sent: false, reason: "disabled" };
    return ctx.clients.discord.send(discordPayload(buildDiscordEmbed(data, { narrative, pageUrl: urls.page, footerNote })));
  };
  let discord;
  const current = ctx.store.load().report ?? {};
  if (repost) {
    if (current.repostedAt) discord = { sent: false, reason: "already re-posted" };
    else {
      discord = await post(repostNote(repost));
      if (discord.sent) {
        ctx.store.update((s) => {
          s.report = { ...s.report, repostedAt: ctx.now().toISOString() };
        });
        log("REPORT_REPOSTED", "dashboard announcement re-posted to Discord in the new format");
      }
    }
  } else if (current.discordPostedAt) {
    discord = { sent: false, reason: "already posted" };
  } else {
    discord = await post();
    if (discord.sent) {
      ctx.store.update((s) => {
        s.report = { ...s.report, discordPostedAt: ctx.now().toISOString() };
      });
      log("REPORT_POSTED", "dashboard announcement posted to Discord");
    }
  }
  if (!discord.sent && !["disabled", "already posted", "already re-posted"].includes(discord.reason)) log("REPORT_POST_FAILED", `Discord: ${discord.reason}`);

  ctx.store.update((s) => {
    s.report = { ...s.report, generatedAt: ctx.now().toISOString(), files: { html: `runs/reports/morning-${state.nightId}.html`, docs: `docs/nights/${state.nightId}.html` }, url: urls.page };
    if (s.phase === "reporting") s.phase = "done";
  });
  // A finished night leaves its numbers in memory for tomorrow's comparison (once per night).
  if (state.endedAt && ctx.memory) {
    try {
      await ctx.memory.recordNightSummary(state.nightId, summaryNumbers(data));
    } catch (err) {
      log("MEMORY_WRITE_FAILED", String(err.message).slice(0, 200));
    }
  }
  log("REPORT_WRITTEN", `${data.headline}; ${urls.page}`);
  return { data, narrative, punchline: punchline || null, files, discord, url: urls.page };
}
