// The morning report, in exactly three pieces: the dashboard page (which is the report, written to
// runs/reports/ and docs/ for GitHub Pages), a comic strip inside it, and one Discord embed announcing
// it. Every number comes from saved state or the run log; the Reporter agent only writes words.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FALLBACK_NARRATIVE, writeNarrative, writePunchline } from "../agents/reporter.mjs";
import { renderDashboard, renderIndex } from "../report/dashboard.mjs";
import { buildDiscordEmbed, discordPayload } from "../report/embed.mjs";
import { istTime, plural, shiftText, slug, withSlash } from "../report/format.mjs";
import { traceFileFor } from "../omega/tracing.mjs";
import { syncOutcomes } from "./memory.mjs";
import { nightNumbers } from "./metrics.mjs";

export const DEFAULT_DASHBOARD_BASE_URL = "https://lohith047.github.io/night-crew/";
export const CREW_REPO = "lohith047/night-crew";
export const CREW_SONAR_KEY = "lohith047_night-crew";
export const REPOST_NOTE = "(re-post: new format)";

const LINE = /^(\S+) \[([\w-]+)\](?: task=(\S+))?(?: step=(\d+))?(?: attempt=(\d+))? event=(\w+)(?: msg="(.*)")?$/;
const ERROR_EVENTS = new Set(["WORKFLOW_FAILED", "MERGE_FAILED", "PATROL_ERROR", "SCOUT_FAILED", "KILL_INCOMPLETE", "END_COUNTS_FAILED", "GATE_TIMEOUT", "HEARTBEAT_FAILED"]);
const EARLY_END_MS = 10 * 60_000;

export function parseLog(text) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = LINE.exec(line.trim());
    if (!m) continue;
    events.push({ at: m[1], agent: m[2], task: m[3] ?? null, event: m[6], msg: (m[7] ?? "").replaceAll(String.raw`\"`, '"') });
  }
  return events;
}

// "window ends …" belongs to the header, not to every row.
const tidy = (msg) => String(msg ?? "").replace(/;?\s*window[ _]?ends?[ =:]?\s*\S+/gi, "").replace(/;?\s*window_end=\S+/gi, "").trim();
const sonarIssueUrl = (project, key) => `https://sonarcloud.io/project/issues?id=${encodeURIComponent(project)}&open=${encodeURIComponent(key)}`;

function timelineItems(events, chaos) {
  const items = [];
  const chaosResumes = new Set(chaos.map((c) => c.resumeIndex).filter((i) => i !== null));
  let heartbeats = 0;
  let lastBeat = null;
  events.forEach((e, i) => {
    const msg = tidy(e.msg);
    switch (e.event) {
      case "NIGHT_START":
        items.push({ at: e.at, kind: "start", text: "Shift started." });
        break;
      case "NIGHT_REOPENED":
        items.push({ at: e.at, kind: "start", text: "Shift reopened for a later window." });
        break;
      case "TASK_START":
        items.push({ at: e.at, kind: "task", text: `Started ${e.task}: ${msg}` });
        break;
      case "MERGED":
        items.push({ at: e.at, kind: "merge", text: `Merged: ${msg.split(";")[0]}` });
        break;
      case "TASK_READY":
        items.push({ at: e.at, kind: "task", text: `${e.task} ready for review: ${msg.replace(/^ready:\s*/, "")}` });
        break;
      case "TASK_STOPPED":
        items.push({ at: e.at, kind: "crash", text: `${e.task} stopped: ${msg}` });
        break;
      case "VERIFIED_FIXED":
        items.push({ at: e.at, kind: "verify", text: `Verified fixed by SonarCloud: ${msg.replace(/^verified fixed:\s*/, "")}` });
        break;
      case "CHAOS_KILL": {
        const c = chaos.find((x) => x.killedAt === e.at);
        const back = c?.resumedAt ? `back at ${istTime(c.resumedAt)} IST, ${Math.max(0, Math.round((Date.parse(c.resumedAt) - Date.parse(e.at)) / 1000))}s later` : "no resume logged";
        items.push({ at: e.at, kind: "chaos", text: `Deliberate chaos test: the supervisor pulled the plug on the worker; ${back}.` });
        break;
      }
      case "RESUMED":
        if (chaosResumes.has(i)) break;
        items.push({ at: e.at, kind: "resume", text: e.task ? `${e.task} picked up again: ${msg}` : `Worker resumed: ${msg}` });
        break;
      case "USAGE_LIMIT":
        items.push({ at: e.at, kind: "pause", text: `Claude plan pause: ${msg}` });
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
        items.push({ at: e.at, kind: "end", text: `Shift ended: ${msg}` });
        break;
      default:
        break;
    }
  });
  if (heartbeats && lastBeat) {
    items.push({ at: lastBeat.at, kind: "info", text: `${plural(heartbeats, "heartbeat")} logged through the night (about every 10 minutes); the last said ${tidy(lastBeat.msg)}.` });
  }
  return items.sort((a, b) => a.at.localeCompare(b.at));
}

function needsGroups(state, { prUrl, where }) {
  const project = state.target.sonarProject;
  const taken = new Set();
  const groups = [];
  const add = (id, label, items) => items.length && groups.push({ id: slug(id, taken), label, items });
  const taskItem = (t, message) => ({ key: t.issue.key, rule: t.issue.rule, where: where(t), message, prUrl: prUrl(t), sonarUrl: sonarIssueUrl(project, t.issue.key) });
  add("ready-prs", "PRs ready for your review", state.tasks.filter((t) => t.status === "ready").map((t) => taskItem(t, `${t.tier} fix, quality gate green`)));
  add("stopped-fixes", "Fixes that stopped for a human", state.tasks.filter((t) => t.status === "needs_human_review").map((t) => taskItem(t, t.reason ?? "needs a human")));
  add("deferred", "Deferred to the next night", state.tasks.filter((t) => t.status === "deferred").map((t) => taskItem(t, t.reason ?? "deferred")));
  const byReason = new Map();
  for (const s of state.scout?.skipped ?? []) {
    if (!s.reason.startsWith("needs_human_review")) continue;
    const reason = s.reason.replace(/^needs_human_review:\s*/, "").replace(/\.\s*$/, "");
    if (!byReason.has(reason)) byReason.set(reason, []);
    byReason.get(reason).push({ key: s.issueKey, rule: s.rule ?? null, where: s.file ? `${s.file}${s.line ? `:${s.line}` : ""}` : null, message: s.message ?? null, prUrl: null, sonarUrl: sonarIssueUrl(project, s.issueKey) });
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

  const failures = [
    ...state.tasks.filter((t) => t.status === "failed" || t.status === "needs_human_review").map((t) => ({ what: `${t.id} (${t.issue.rule}, ${where(t)})`, why: t.reason ?? t.status, url: prUrl(t) })),
    ...state.tasks.filter((t) => t.verify?.status === "still_open").map((t) => ({ what: `${t.id} merged but still open on master`, why: "SonarCloud still reports the issue after re-analysis", url: prUrl(t) })),
    ...events.filter((e) => ERROR_EVENTS.has(e.event)).map((e) => ({ what: `${e.event} at ${istTime(e.at)} IST${e.task ? ` (${e.task})` : ""}`, why: tidy(e.msg), url: null })),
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

  // Your 5-minute morning: failures first, then PRs to review, then the biggest decisions.
  const actions = [
    ...failures.map((f) => ({ text: `Check ${f.what}`, detail: f.why, url: f.url ?? "#wrong" })),
    ...state.tasks.filter((t) => t.status === "ready").map((t) => ({ text: `Review PR #${t.pr?.number}`, detail: `${t.tier} ${t.issue.rule} in ${where(t)}; gate green`, url: prUrl(t) })),
    ...groups.filter((g) => !["ready-prs", "stopped-fixes"].includes(g.id)).map((g) => ({ text: `Decide on: ${g.label} (${g.items.length})`, detail: g.items.length === 1 ? "one issue Scout would not fix unattended" : `${g.items.length} issues Scout would not fix unattended`, url: `#needs-${g.id}` })),
  ].slice(0, 3);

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
    timelineItems: timelineItems(events, chaos),
    startedAt: state.startedAt,
    endedAt: state.endedAt ?? null,
    endedEarly,
    shift: shiftText(state.startedAt, state.endedAt ?? null),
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
  const bare = (state.scout?.skipped ?? []).filter((s) => s.reason.startsWith("needs_human_review") && !s.rule);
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
      if (!i?.rule || item.rule) continue;
      const colon = (i.component ?? "").indexOf(":");
      Object.assign(item, { rule: i.rule, file: colon === -1 ? null : i.component.slice(colon + 1), line: i.line ?? null, message: i.message ?? null });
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
      const decoded = headline.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      return { nightId: f.slice(0, 10), headline: decoded, href: `nights/${f}` };
    });
  const index = join(docsDir, "index.html");
  writeFileSync(index, renderIndex(nights));
  return { page, index };
}

// Writes the dashboard and posts the Discord embed once per night. Safe to repeat: the narrative and
// punchline are kept in state (model calls happen once per night) and every post is recorded.
// `repost: true` posts one extra embed marked "(re-post: new format)", once per night.
export async function generateReport(ctx, { voice = writeNarrative, punchlineVoice = writePunchline, repost = false } = {}) {
  const log = (event, msg) => ctx.logger.log({ agent: "reporter", event, msg });
  if (!ctx.store.load()) throw new Error(`no saved state for night ${ctx.nightId}`);
  // The report is the end of the night: anything memory has not recorded yet is recorded now.
  await syncOutcomes(ctx);
  await enrichSkipped(ctx);
  const state = ctx.store.load();
  const logText = existsSync(ctx.logger.file) ? readFileSync(ctx.logger.file, "utf8") : "";
  const data = reportData(state, { logText, chaosKills: ctx.chaosKills?.() ?? [] });
  const previous = await ctx.memory?.previousNightSummary(state.nightId).catch(() => null);
  data.compared = compareNights(summaryNumbers(data), previous ?? null);

  let narrative = state.report?.narrative;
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
      discord = await post(REPOST_NOTE);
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
