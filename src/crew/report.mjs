// The morning report: Markdown, a self-contained HTML page and a short Discord message. Every number
// comes from saved state or the run log; the Reporter agent only writes the narrative paragraph.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FALLBACK_NARRATIVE, writeNarrative } from "../agents/reporter.mjs";
import { syncOutcomes } from "./memory.mjs";
import { nightNumbers } from "./metrics.mjs";

const LINE = /^(\S+) \[([\w-]+)\](?: task=(\S+))?(?: step=(\d+))?(?: attempt=(\d+))? event=(\w+)(?: msg="(.*)")?$/;
const ERROR_EVENTS = new Set(["WORKFLOW_FAILED", "MERGE_FAILED", "PATROL_ERROR", "SCOUT_FAILED", "KILL_INCOMPLETE", "END_COUNTS_FAILED", "GATE_TIMEOUT", "VERIFY_FAILED", "HEARTBEAT_FAILED"]);
const TIMELINE_EVENTS = new Set(["NIGHT_START", "NIGHT_REOPENED", "TASK_START", "MERGED", "TASK_READY", "TASK_STOPPED", "VERIFIED_FIXED", "CHAOS_KILL", "RESUMED", "USAGE_LIMIT", "USAGE_LIMIT_OVER", "WORKER_EXITED", "NIGHT_END"]);

export function parseLog(text) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = LINE.exec(line.trim());
    if (!m) continue;
    events.push({ at: m[1], agent: m[2], task: m[3] ?? null, event: m[6], msg: (m[7] ?? "").replaceAll(String.raw`\"`, '"') });
  }
  return events;
}

const hhmm = (iso) => (iso ? new Date(iso).toISOString().slice(11, 16) : "-");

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
    ...events.filter((e) => ERROR_EVENTS.has(e.event) && e.event !== "VERIFY_FAILED").map((e) => ({ what: `${e.event} at ${hhmm(e.at)}${e.task ? ` (${e.task})` : ""}`, why: e.msg, url: null })),
  ];

  const needsYou = [
    ...state.tasks.filter((t) => t.status === "ready").map((t) => ({ what: `PR #${t.pr?.number} ${t.issue.rule} ${where(t)}`, why: `${t.tier} fix with a green gate, waiting for review`, url: prUrl(t) })),
    ...state.tasks.filter((t) => t.status === "needs_human_review").map((t) => ({ what: `${t.id} ${t.issue.rule} ${where(t)}`, why: t.reason ?? "needs a human", url: prUrl(t) })),
    ...state.tasks.filter((t) => t.status === "deferred").map((t) => ({ what: `${t.id} ${t.issue.rule} ${where(t)}`, why: `deferred: ${t.reason ?? ""}`, url: null })),
    ...(state.scout?.skipped ?? []).filter((s) => s.reason.startsWith("needs_human_review")).map((s) => ({ what: s.issueKey, why: s.reason.replace(/^needs_human_review:\s*/, ""), url: null })),
  ];

  const chaos = events
    .filter((e) => e.event === "CHAOS_KILL")
    .map((kill) => {
      const resumed = events.find((e) => e.event === "RESUMED" && !e.task && Date.parse(e.at) >= Date.parse(kill.at));
      return { killedAt: kill.at, killed: kill.msg, resumedAt: resumed?.at ?? null, resumed: resumed?.msg ?? null };
    });
  const crashes = events.filter((e) => e.event === "WORKER_EXITED").length;
  const timeline = events.filter((e) => TIMELINE_EVENTS.has(e.event));

  const before = numbers.baseline?.total;
  const after = numbers.endCounts?.total;
  const survived = numbers.chaosKills + crashes;
  const headline = `${before ?? "?"} → ${after ?? "?"} issues, ${numbers.prs.merged} merged, ${survived} crash${survived === 1 ? "" : "es"} survived`;

  return { nightId: state.nightId, repo, headline, numbers, fixed, failures, needsYou, chaos, crashesSurvived: survived, pauses: state.claudePauses ?? [], timeline, startedAt: state.startedAt, endedAt: state.endedAt ?? null };
}

// The numbers a night leaves in memory for the next night's comparison.
export function summaryNumbers(d) {
  return {
    before: d.numbers.baseline?.total ?? null,
    after: d.numbers.endCounts?.total ?? null,
    merged: d.numbers.prs.merged,
    verifiedFixed: d.numbers.verifiedFixed,
    needsYou: d.needsYou.length,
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
  ["crashesSurvived", "Crashes survived"],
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

const signed = (n) => (n > 0 ? `+${n}` : String(n));

const md = (s) => String(s ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
const money = (n) => `$${n.toFixed(4)}`;

export function renderMarkdown(d, narrative) {
  const n = d.numbers;
  const counts = (c) => (c ? `${c.total} (${Object.entries(c.byType).map(([k, v]) => `${k} ${v}`).join(", ")})` : "not recorded");
  const out = [`# Night Crew morning report — ${d.nightId}`, "", `## ${d.headline}`, "", `> ${narrative}`, ""];
  out.push(`Target: \`${d.repo}\` · Shift: ${d.startedAt} → ${d.endedAt ?? "(still running)"}`, "");
  out.push("## What went wrong", "");
  if (d.failures.length) {
    out.push("| What | Why |", "|---|---|", ...d.failures.map((f) => `| ${f.url ? `[${md(f.what)}](${f.url})` : md(f.what)} | ${md(f.why)} |`));
  } else out.push("Nothing failed tonight.");
  out.push("", "## Fixed", "");
  if (d.fixed.length) {
    out.push("| PR | Tier | Rule | Where | Status | Verified fixed on master |", "|---|---|---|---|---|---|");
    for (const f of d.fixed) out.push(`| ${f.url ? `[#${f.pr}](${f.url})` : "-"} | ${f.tier} | \`${f.rule}\` | \`${md(f.where)}\` | ${f.status} | ${f.verified === "fixed" ? "yes" : f.verified === "still_open" ? "no, still open" : "not yet"} |`);
  } else out.push("No fixes landed tonight.");
  out.push("", `## Needs you (${d.needsYou.length})`, "");
  if (d.needsYou.length) out.push("| Item | Reason |", "|---|---|", ...d.needsYou.map((x) => `| ${x.url ? `[${md(x.what)}](${x.url})` : md(x.what)} | ${md(x.why)} |`));
  else out.push("Nothing is waiting for you.");
  out.push("", "## The numbers", "");
  out.push(
    `- Open issues on master: ${counts(n.baseline)} → ${counts(n.endCounts)}`,
    `- Verified fixed by SonarCloud after merge: ${n.verifiedFixed}` + (n.verifyFailed ? ` (still open: ${n.verifyFailed})` : ""),
    `- PRs opened ${n.prs.opened}, ready for review ${n.prs.ready}, merged ${n.prs.merged}`,
    `- Quality gate pass ${n.gate.pass}, fail ${n.gate.fail}; retries ${n.retries}; rebases ${n.rebases}`,
    `- Tirion runs ${n.tirionRuns}; crashes survived ${d.crashesSurvived} (chaos kills ${n.chaosKills}); resumes: worker ${n.resumes.worker}, task ${n.resumes.task}`,
    `- Haiku (Omega agents): ${n.tokens.calls} calls, ${n.tokens.input} input + ${n.tokens.output} output tokens, about ${money(n.tokens.costUsd)}`
  );
  out.push("", "## Compared with last night", "");
  if (d.compared?.rows.length) {
    out.push(`Against ${d.compared.previousNight}:`, "", "| | Tonight | Last night | Change |", "|---|---|---|---|", ...d.compared.rows.map((r) => `| ${r.label} | ${r.tonight} | ${r.lastNight} | ${signed(r.delta)} |`));
  } else out.push("First night on record; nothing to compare with yet.");
  out.push("", "## Chaos and resumes", "");
  if (d.chaos.length) out.push("| Killed (UTC) | Resumed (UTC) | Resume |", "|---|---|---|", ...d.chaos.map((c) => `| ${hhmm(c.killedAt)} | ${hhmm(c.resumedAt)} | ${md(c.resumed ?? "no resume logged")} |`));
  else out.push("No chaos kills tonight.");
  out.push("", "## Claude plan pauses", "");
  if (d.pauses.length) out.push(...d.pauses.map((p) => `- ${hhmm(p.at)} UTC: ${p.kind} limit, resets ${p.resetsAt}; ${p.deferred ? "after the window, remaining tasks deferred" : `paused until ${hhmm(p.until)} UTC`}`));
  else out.push("No Claude plan limits hit.");
  out.push("", "## Timeline (UTC)", "", ...d.timeline.map((e) => `- ${hhmm(e.at)} \`${e.event}\`${e.task ? ` ${e.task}` : ""} — ${md(e.msg)}`), "");
  return out.join("\n");
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const link = (text, url) => (url ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text));
const TYPE_COLORS = { VULNERABILITY: "#d9534f", BUG: "#f0ad4e", CODE_SMELL: "#5bc0de" };

function bar(label, counts, max) {
  if (!counts) return `<div class="bar-row"><span class="bar-label">${esc(label)}</span><span class="muted">not recorded</span></div>`;
  const segs = Object.entries(counts.byType)
    .map(([type, v]) => `<span class="seg" style="width:${((v / max) * 100).toFixed(2)}%;background:${TYPE_COLORS[type] ?? "#999"}" title="${esc(type)} ${v}"></span>`)
    .join("");
  return `<div class="bar-row"><span class="bar-label">${esc(label)} <b>${counts.total}</b></span><div class="bar">${segs}</div></div>`;
}

export function renderHtml(d, narrative) {
  const n = d.numbers;
  const max = Math.max(n.baseline?.total ?? 0, n.endCounts?.total ?? 0, 1);
  const stat = (value, label) => `<div class="stat"><div class="num">${esc(value)}</div><div class="lbl">${esc(label)}</div></div>`;
  const types = [...new Set([...Object.keys(n.baseline?.byType ?? {}), ...Object.keys(n.endCounts?.byType ?? {})])];
  const legend = types.map((t) => `<span><i style="background:${TYPE_COLORS[t] ?? "#999"}"></i>${esc(t)} ${n.baseline?.byType?.[t] ?? 0} → ${n.endCounts?.byType?.[t] ?? 0}</span>`).join("");
  const list = (items, empty) => (items.length ? `<ul>${items.map((x) => `<li>${link(x.what, x.url)}<div class="muted">${esc(x.why)}</div></li>`).join("")}</ul>` : `<p class="muted">${esc(empty)}</p>`);
  const fixedRows = d.fixed
    .map((f) => `<tr><td>${link(f.pr ? `#${f.pr}` : "-", f.url)}</td><td>${esc(f.tier)}</td><td><code>${esc(f.rule)}</code><div class="muted">${esc(f.where)}</div></td><td>${f.verified === "fixed" ? "✔ verified" : f.verified === "still_open" ? "✖ still open" : esc(f.status)}</td></tr>`)
    .join("");
  const timeline = d.timeline.map((e) => `<li class="ev ev-${esc(e.event.toLowerCase())}"><time>${hhmm(e.at)}</time><b>${esc(e.event)}</b> ${e.task ? `<code>${esc(e.task)}</code> ` : ""}<span>${esc(e.msg)}</span></li>`).join("");
  const chaos = d.chaos.map((c) => `<li><time>${hhmm(c.killedAt)}</time> killed → <time>${hhmm(c.resumedAt)}</time> resumed<div class="muted">${esc(c.resumed ?? "no resume logged")}</div></li>`).join("");
  const pauses = d.pauses.map((p) => `<li><time>${hhmm(p.at)}</time> ${esc(p.kind)} limit, resets ${esc(p.resetsAt)}${p.deferred ? " (after the window: deferred)" : ""}</li>`).join("");
  const needsLimit = 12;
  const needsShown = d.needsYou.slice(0, needsLimit);
  const needsMore = d.needsYou.slice(needsLimit);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Night Crew — ${esc(d.nightId)}</title>
<style>
:root{color-scheme:light dark;--fg:#1d2330;--bg:#f6f7fb;--card:#fff;--muted:#6b7280;--line:#e5e7eb;--accent:#4f46e5}
@media (prefers-color-scheme:dark){:root{--fg:#e5e7eb;--bg:#0f1220;--card:#181c2e;--muted:#9ca3af;--line:#2a2f45;--accent:#818cf8}}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:760px;margin:0 auto;padding:16px}h1{font-size:1rem;color:var(--muted);margin:8px 0 0;font-weight:600}
h2{font-size:1.1rem;margin:0 0 10px}.headline{font-size:1.6rem;line-height:1.25;margin:4px 0 12px;font-weight:700}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:12px 0}
.voice{font-style:italic;border-left:4px solid var(--accent)}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;text-align:center}.num{font-size:1.8rem;font-weight:800}.lbl{color:var(--muted);font-size:.85rem}
.bar-row{margin:8px 0}.bar-label{display:block;font-size:.9rem}.bar{display:flex;height:18px;border-radius:9px;overflow:hidden;background:var(--line)}.seg{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:12px;font-size:.85rem;color:var(--muted)}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px}
table{width:100%;border-collapse:collapse;font-size:.92rem}td,th{text-align:left;padding:6px 4px;border-bottom:1px solid var(--line);vertical-align:top}
ul{padding-left:18px;margin:0}li{margin:6px 0}.muted{color:var(--muted);font-size:.88rem}code{font-size:.85em;word-break:break-all}
.timeline{list-style:none;padding:0;border-left:2px solid var(--line)}.ev{padding-left:12px;position:relative}.ev:before{content:"";position:absolute;left:-6px;top:8px;width:10px;height:10px;border-radius:50%;background:var(--muted)}
.ev-merged:before,.ev-verified_fixed:before{background:#22c55e}.ev-chaos_kill:before{background:#ef4444}.ev-resumed:before{background:var(--accent)}.ev-usage_limit:before{background:#f59e0b}
time{font-variant-numeric:tabular-nums;color:var(--muted);margin-right:6px}a{color:var(--accent)}.bad{border-color:#ef4444}
</style></head><body><main>
<h1>Night Crew · ${esc(d.nightId)} · ${esc(d.repo)}</h1>
<div class="headline">${esc(d.headline)}</div>
<div class="card voice">${esc(narrative)}</div>
<div class="stats">${stat(`${n.baseline?.total ?? "?"}→${n.endCounts?.total ?? "?"}`, "open issues")}${stat(n.prs.merged, "merged")}${stat(n.verifiedFixed, "verified fixed")}${stat(d.crashesSurvived, "crashes survived")}${stat(d.needsYou.length, "need you")}${stat(money(n.tokens.costUsd), "Haiku cost")}</div>
<div class="card ${d.failures.length ? "bad" : ""}"><h2>What went wrong (${d.failures.length})</h2>${list(d.failures, "Nothing failed tonight.")}</div>
<div class="card"><h2>Open issues on master</h2>${bar("Before", n.baseline, max)}${bar("After", n.endCounts, max)}<div class="legend">${legend}</div></div>
<div class="card"><h2>Fixed (${d.fixed.length})</h2>${d.fixed.length ? `<table><tr><th>PR</th><th>Tier</th><th>Rule</th><th>Status</th></tr>${fixedRows}</table>` : '<p class="muted">No fixes landed tonight.</p>'}</div>
<div class="card"><h2>Needs you (${d.needsYou.length})</h2>${list(needsShown, "Nothing is waiting for you.")}${needsMore.length ? `<details><summary>${needsMore.length} more</summary>${list(needsMore, "")}</details>` : ""}</div>
<div class="card"><h2>Compared with last night</h2>${d.compared?.rows.length ? `<p class="muted">Against ${esc(d.compared.previousNight)}</p><table><tr><th></th><th>Tonight</th><th>Last night</th><th>Change</th></tr>${d.compared.rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(r.tonight)}</td><td>${esc(r.lastNight)}</td><td>${esc(signed(r.delta))}</td></tr>`).join("")}</table>` : '<p class="muted">First night on record; nothing to compare with yet.</p>'}</div>
<div class="card"><h2>Chaos and resumes</h2>${chaos ? `<ul>${chaos}</ul>` : '<p class="muted">No chaos kills tonight.</p>'}<h2 style="margin-top:14px">Claude plan pauses</h2>${pauses ? `<ul>${pauses}</ul>` : '<p class="muted">No Claude plan limits hit.</p>'}</div>
<div class="card"><h2>The night (UTC)</h2><ul class="timeline">${timeline}</ul></div>
<p class="muted">Shift ${esc(d.startedAt)} → ${esc(d.endedAt ?? "running")} · PRs opened ${n.prs.opened}, ready ${n.prs.ready}, merged ${n.prs.merged} · gate pass ${n.gate.pass} / fail ${n.gate.fail} · retries ${n.retries} · Tirion runs ${n.tirionRuns} · Haiku ${n.tokens.calls} calls, ${n.tokens.input} in / ${n.tokens.output} out tokens. Numbers come from Night Crew's saved state, never from a model.</p>
</main></body></html>
`;
}

export function renderDiscord(d) {
  const n = d.numbers;
  const bullets = [
    `• ${n.prs.merged} merged, ${n.verifiedFixed} verified fixed by SonarCloud`,
    `• ${d.failures.length ? `${d.failures.length} thing(s) went wrong — see the report` : "nothing failed"}`,
    `• ${d.crashesSurvived} crash(es) survived, ${n.resumes.worker} clean resume(s)`,
    ...(d.pauses.length ? [`• ${d.pauses.length} Claude plan pause(s)`] : []),
    `• Haiku cost ≈ ${money(n.tokens.costUsd)}`,
  ];
  return [`**Night Crew ${d.nightId}: ${d.headline}**`, ...bullets, `Needs review: **${d.needsYou.length}** · report: runs/reports/morning-${d.nightId}.html`].join("\n");
}

// Writes the report files and posts to Discord once per night. Safe to repeat: the narrative is kept in
// state (one model call per night) and the Discord post is recorded.
export async function generateReport(ctx, { voice = writeNarrative } = {}) {
  const log = (event, msg) => ctx.logger.log({ agent: "reporter", event, msg });
  if (!ctx.store.load()) throw new Error(`no saved state for night ${ctx.nightId}`);
  // The report is the end of the night: anything memory has not recorded yet is recorded now.
  await syncOutcomes(ctx);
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

  const dir = join(ctx.paths.runsDir, "reports");
  mkdirSync(dir, { recursive: true });
  const files = { md: join(dir, `morning-${state.nightId}.md`), html: join(dir, `morning-${state.nightId}.html`) };
  writeFileSync(files.md, renderMarkdown(data, narrative));
  writeFileSync(files.html, renderHtml(data, narrative));

  let discord = { sent: false, reason: "already posted" };
  if (!ctx.store.load().report?.discordPostedAt) {
    discord = ctx.clients.discord ? await ctx.clients.discord.send(renderDiscord(data)) : { sent: false, reason: "disabled" };
    if (discord.sent) {
      ctx.store.update((s) => {
        s.report = { ...s.report, discordPostedAt: ctx.now().toISOString() };
      });
      log("REPORT_POSTED", "morning report posted to Discord");
    } else if (discord.reason !== "disabled") {
      log("REPORT_POST_FAILED", `Discord: ${discord.reason}`);
    }
  }
  ctx.store.update((s) => {
    s.report = { ...s.report, generatedAt: ctx.now().toISOString(), files: { md: `runs/reports/morning-${state.nightId}.md`, html: `runs/reports/morning-${state.nightId}.html` } };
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
  log("REPORT_WRITTEN", `${data.headline}; runs/reports/morning-${state.nightId}.md and .html`);
  return { data, narrative, files, discord };
}
