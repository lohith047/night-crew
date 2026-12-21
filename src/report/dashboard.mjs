// The dashboard: the morning report as one self-contained HTML page (inline CSS and SVG, no scripts,
// no external assets). Every number comes from the report data built from saved state and the log.
import { renderComic } from "./comic.mjs";
import { esc, istTime, money, nightDate, plural } from "./format.mjs";

const TYPES = [
  ["BUG", "Bugs", "#f4a261"],
  ["VULNERABILITY", "Vulnerabilities", "#e63946"],
  ["CODE_SMELL", "Code smells", "#4cc9f0"],
];
const link = (text, url) => (url ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text));
const signed = (n) => (n > 0 ? `+${n}` : String(n));

const CSS = `
:root{color-scheme:light dark;--fg:#172033;--bg:#f3f5fa;--card:#ffffff;--muted:#5b6475;--line:#e3e7ef;--accent:#4f46e5;--good:#16a34a;--warn:#d97706;--bad:#dc2626;--soft:#eef0ff}
@media (prefers-color-scheme:dark){:root{--fg:#e6e9f2;--bg:#0d1120;--card:#161b2e;--muted:#9aa3b8;--line:#262d47;--accent:#8b8cf8;--good:#4ade80;--warn:#fbbf24;--bad:#f87171;--soft:#1e2340}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:980px;margin:0 auto;padding:20px 14px 40px}
a{color:var(--accent);text-underline-offset:2px}code{font:0.85em/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-word}
header .eyebrow{margin:0;font-weight:700;letter-spacing:.02em}header .shift{margin:2px 0 0;color:var(--muted);font-size:.95rem}
h1{font-size:clamp(1.45rem,4.6vw,2.2rem);line-height:1.2;margin:18px 0 10px}h2{font-size:1.1rem;margin:0 0 12px}
section{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin:14px 0}
#headline{background:transparent;border:0;padding:0}
.voice{margin:0;font-size:1.05rem;border-left:4px solid var(--accent);padding:4px 0 4px 14px;color:var(--fg)}
#morning{background:var(--soft);border-color:transparent}#morning ol{margin:0;padding-left:22px}#morning li{margin:8px 0}
.detail{display:block;color:var(--muted);font-size:.9rem}.muted{color:var(--muted)}
#numbers{background:transparent;border:0;padding:0}
.cards{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
@media (min-width:720px){.cards{grid-template-columns:repeat(5,1fr)}}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 12px}
.card .num{font-size:1.75rem;font-weight:800;line-height:1.1;font-variant-numeric:tabular-nums}.card .lbl{color:var(--muted);font-size:.88rem}
.card.wide{grid-column:1/-1}@media (min-width:720px){.card.wide{grid-column:auto}}
.bars .row{display:grid;grid-template-columns:64px 1fr 40px;align-items:center;gap:10px;margin:8px 0}
.bar{display:flex;height:22px;border-radius:11px;overflow:hidden;background:var(--line)}.seg{display:block;height:100%}
.legend{display:grid;gap:4px;margin-top:10px;font-size:.92rem}.legend i{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:6px;vertical-align:-1px}
.ok{color:var(--good)}.warnc{color:var(--warn)}
#wrong.has{border-color:var(--bad)}#wrong ul{margin:0;padding-left:20px}#wrong li{margin:8px 0}
.table-wrap{overflow-x:auto;margin:0 -4px}table{width:100%;border-collapse:collapse;font-size:.93rem;min-width:520px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}
details{border:1px solid var(--line);border-radius:12px;margin:8px 0;padding:0 12px}details[open]{padding-bottom:8px}
summary{cursor:pointer;padding:10px 0;font-weight:600}summary .count{color:var(--muted);font-weight:500}
details ul{margin:0;padding-left:18px}details li{margin:8px 0}
.comic{display:grid;grid-template-columns:1fr;gap:10px;max-width:420px;margin:0 auto}
@media (min-width:600px){.comic{grid-template-columns:repeat(2,1fr);max-width:none}}@media (min-width:860px){.comic{grid-template-columns:repeat(4,1fr)}}
.panel{width:100%;height:auto;display:block;border-radius:10px}.punchline{text-align:center;font-style:italic;margin:12px 0 0;color:var(--muted)}
.timeline{list-style:none;margin:0;padding:0 0 0 14px;border-left:2px solid var(--line)}
.timeline li{position:relative;margin:0 0 10px;padding-left:12px}.timeline li:before{content:"";position:absolute;left:-21px;top:7px;width:10px;height:10px;border-radius:50%;background:var(--muted)}
.timeline time{font-variant-numeric:tabular-nums;font-weight:700;margin-right:8px}
.k-merge:before,.k-verify:before{background:var(--good)!important}.k-chaos:before,.k-crash:before{background:var(--bad)!important}.k-pause:before,.k-incident:before{background:var(--warn)!important}.k-start:before,.k-end:before{background:var(--accent)!important}
footer{color:var(--muted);font-size:.9rem;margin-top:22px}footer ul{list-style:none;padding:0;display:flex;flex-wrap:wrap;gap:8px 16px;margin:0 0 8px}
`;

function cards(d) {
  const n = d.numbers;
  const card = (num, lbl, cls = "") => `<div class="card ${cls}"><div class="num">${esc(num)}</div><div class="lbl">${esc(lbl)}</div></div>`;
  return [
    card(`${n.baseline?.total ?? "?"} → ${n.endCounts?.total ?? "?"}`, "open issues, before → after", "wide"),
    card(n.prs.merged, "PRs merged"),
    card(n.verifiedFixed, "verified fixed by SonarCloud"),
    card(d.chaosTests + d.crashes, d.crashes ? "chaos tests + crashes survived" : "deliberate chaos tests survived"),
    card(money(n.tokens.costUsd), "Haiku cost"),
  ].join("");
}

function bars(d) {
  const { baseline, endCounts } = d.numbers;
  const max = Math.max(baseline?.total ?? 0, endCounts?.total ?? 0, 1);
  const row = (label, c) => {
    if (!c) return `<div class="row"><span>${label}</span><span class="muted">not recorded</span><span></span></div>`;
    const segs = TYPES.map(([k, name, color]) => (c.byType[k] ? `<span class="seg" style="width:${((c.byType[k] / max) * 100).toFixed(2)}%;background:${color}" title="${name} ${c.byType[k]}"></span>` : "")).join("");
    return `<div class="row"><span>${label}</span><div class="bar">${segs}</div><b>${c.total}</b></div>`;
  };
  const legend = TYPES.map(([k, name, color]) => {
    const b = baseline?.byType?.[k] ?? 0;
    const a = endCounts?.byType?.[k] ?? 0;
    const delta = a - b;
    return `<span><i style="background:${color}"></i>${name}: ${b} → ${a}${delta ? ` <span class="${delta < 0 ? "ok" : "warnc"}">(${signed(delta)})</span>` : ""}</span>`;
  }).join("");
  return `<div class="bars">${row("Before", baseline)}${row("After", endCounts)}</div><div class="legend">${legend}</div>`;
}

function morning(d) {
  if (!d.actions.length) return `<p>Nothing needs you this morning. Enjoy the coffee.</p>`;
  return `<ol>${d.actions.map((a) => `<li>${link(a.text, a.url)}${a.detail ? `<span class="detail">${esc(a.detail)}</span>` : ""}</li>`).join("")}</ol>`;
}

function wrong(d) {
  if (!d.failures.length) return `<p>Nothing failed tonight.</p>`;
  return `<ul>${d.failures.map((f) => `<li>${link(f.what, f.url)}<span class="detail">${esc(f.why)}</span></li>`).join("")}</ul>`;
}

// Outages the crew rode out on its own: shown for honesty, never counted as failures.
function incidents(d) {
  if (!d.incidents?.length) return "";
  return `<section id="incidents"><h2>Incidents (recovered)</h2><ul>${d.incidents.map((i) => `<li>${esc(i.text)}</li>`).join("")}</ul></section>`;
}

function fixed(d) {
  if (!d.fixed.length) return `<p>No fixes landed tonight.</p>`;
  const rows = d.fixed
    .map((f) => {
      const verified = f.verified === "fixed" ? '<span class="ok">✓ verified</span>' : f.verified === "still_open" ? '<span class="warnc">✗ still open</span>' : '<span class="muted">not yet</span>';
      return `<tr><td>${link(f.pr ? `#${f.pr}` : "–", f.url)}</td><td>${esc(f.tier)}</td><td><code>${esc(f.rule)}</code></td><td><code>${esc(f.where)}</code></td><td>${esc(f.status)}</td><td>${verified}</td></tr>`;
    })
    .join("");
  return `<div class="table-wrap"><table><thead><tr><th>PR</th><th>Tier</th><th>Rule</th><th>File:line</th><th>State</th><th>Verified fixed</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function needs(d) {
  if (!d.needsGroups.length) return `<p>Nothing is waiting for you.</p>`;
  return d.needsGroups
    .map((g) => {
      const items = g.items
        .map((it) => {
          const head = [it.rule ? `<code>${esc(it.rule)}</code>` : `<code>${esc(it.key)}</code>`, it.where ? `<code>${esc(it.where)}</code>` : ""].filter(Boolean).join(" · ");
          const links = [it.prUrl ? `<a href="${esc(it.prUrl)}">PR</a>` : "", it.sonarUrl ? `<a href="${esc(it.sonarUrl)}">SonarCloud ↗</a>` : ""].filter(Boolean).join(" · ");
          return `<li>${head}${links ? ` — ${links}` : ""}${it.message ? `<span class="detail">${esc(it.message)}</span>` : ""}</li>`;
        })
        .join("");
      return `<details id="needs-${esc(g.id)}"><summary>${esc(g.label)} <span class="count">(${g.items.length})</span></summary><ul>${items}</ul></details>`;
    })
    .join("");
}

function timeline(d) {
  if (!d.timelineItems.length) return `<p class="muted">Nothing was logged during the shift.</p>`;
  return `<ol class="timeline">${d.timelineItems.map((e) => `<li class="k-${e.kind}"><time datetime="${esc(e.at)}">${istTime(e.at)}</time>${esc(e.text)}${e.url && e.linkText ? ` · <a href="${esc(e.url)}">${esc(e.linkText)}</a>` : ""}</li>`).join("")}</ol>`;
}

function compared(d) {
  const c = d.compared;
  if (!c?.rows.length) return "";
  const rows = c.rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(r.tonight)}</td><td>${esc(r.lastNight)}</td><td>${esc(signed(r.delta))}</td></tr>`).join("");
  return `<section id="compared"><h2>Compared with last night</h2><p class="muted">Against the night of ${esc(nightDate(c.previousNight))}, from Omega memory.</p><div class="table-wrap"><table><thead><tr><th></th><th>Tonight</th><th>Last night</th><th>Change</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function footer(d, links) {
  const items = [
    ["Run log", links.runLog],
    links.trace ? ["Omega trace", links.trace] : null,
    ["SonarCloud: target", links.sonarTarget],
    ["SonarCloud: Night Crew", links.sonarCrew],
    ["Night Crew repo", links.repo],
    links.index ? ["All nights", links.index] : null,
  ].filter(Boolean);
  return `<footer id="footer"><ul>${items.map(([t, u]) => `<li>${link(t, u)}</li>`).join("")}</ul>
<p>Log timestamps are UTC; this page shows IST. Every number on this page comes from Night Crew's saved state and run log; the model only wrote the words.</p></footer>`;
}

// "Night of 20 Dec 2026", or "Test run · 19 Dec 2026" for a labelled night.
export const nightTitle = (nightId, label) => (label ? `${label} · ${nightDate(nightId)}` : `Night of ${nightDate(nightId)}`);

// links: { runLog, trace, sonarTarget, sonarCrew, repo, index }
export function renderDashboard(d, { narrative, punchline, links }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="nc-night" content="${esc(d.nightId)}"><meta name="nc-headline" content="${esc(d.headline)}">${d.runLabel ? `<meta name="nc-label" content="${esc(d.runLabel)}">` : ""}
<title>Night Crew · ${esc(nightTitle(d.nightId, d.runLabel))}</title>
<style>${CSS}</style></head><body><main>
<header id="header"><p class="eyebrow">Night Crew · ${esc(nightTitle(d.nightId, d.runLabel))}</p><p class="shift">${esc(d.shift)} · ${esc(d.repo)}</p></header>
<section id="headline"><h1>${esc(d.headline)}</h1><p class="voice">${esc(narrative)}</p></section>
<section id="morning"><h2>Your 5-minute morning</h2>${morning(d)}</section>
<section id="numbers" aria-label="The night in numbers"><div class="cards">${cards(d)}</div></section>
<section id="issues"><h2>Open issues on master</h2>${bars(d)}</section>
<section id="wrong" class="${d.failures.length ? "has" : ""}"><h2>What went wrong${d.failures.length ? ` (${d.failures.length})` : ""}</h2>${wrong(d)}</section>
${incidents(d)}
<section id="fixed"><h2>Fixed tonight (${d.fixed.length})</h2>${fixed(d)}</section>
<section id="needs"><h2>Needs you (${d.needsCount})</h2>${needs(d)}</section>
<section id="comic"><h2>The night, in four panels</h2>${renderComic(d, { punchline })}</section>
<section id="timeline"><h2>The night, in IST</h2>${timeline(d)}</section>
${compared(d)}
${footer(d, links)}
</main></body></html>
`;
}

// docs/index.html: every night, newest first. nights: [{ nightId, headline, href }]
export function renderIndex(nights) {
  const sorted = [...nights].sort((a, b) => b.nightId.localeCompare(a.nightId));
  const items = sorted.map((n) => `<li><a href="${esc(n.href)}"><b>${esc(nightTitle(n.nightId, n.label))}</b></a><span class="detail">${esc(n.headline)}</span></li>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Night Crew · every night</title><style>${CSS}#nights ul{list-style:none;margin:0;padding:0}#nights li{padding:12px 0;border-bottom:1px solid var(--line)}</style></head><body><main>
<header id="header"><p class="eyebrow">Night Crew</p><p class="shift">An Omega agent team that pays down SonarQube tech debt overnight.</p></header>
<section id="nights"><h2>Every night (${plural(sorted.length, "night")})</h2>${sorted.length ? `<ul>${items}</ul>` : "<p>No nights yet.</p>"}</section>
</main></body></html>
`;
}
