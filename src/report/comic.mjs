// The comic strip: four inline SVG panels drawn from the night's saved state. Numbers in the bubbles
// come from the report data; the captions are templates here. The only model-written text is an
// optional punchline without numbers, shown under the strip (sanitised before it gets here).
import { esc, istHourMinute, istTime, plural } from "./format.mjs";

const SIZE = 200;
const HEIGHT = 250;
// The art sits below the tallest bubble (five lines end at y=147, its tail at y=161).
const ART_DY = 40;
export const MAX_BUBBLE_LINES = 5;
// Text may run from x=18 to x=180 inside the 184-wide bubble.
export const BUBBLE_TEXT_WIDTH = 162;
// viewBox units. The narrowest a panel is ever drawn is ~190px (four across at 860px), so 18 units is
// ≥17px and the 16-unit labels ≥15px; on a phone panels are one per row and far larger.
const FONT = 18;
const LINE = 21;
const COLORS = { robot: "#8fd3ff", tirion: "#c9b2ff", human: "#f4a261", ink: "#16213e", bubble: "#ffffff", bolt: "#ffd23f", bad: "#e63946", wrench: "#d9dde3" };
const PANEL_BG = ["#1d2b4f", "#2c3e63", "#3b2f55", "#f7c46c"];
const TITLE_INK = ["#ffffff", "#ffffff", "#ffffff", "#16213e"];

// A deliberately generous width estimate (em per character) for system-ui at FONT, in viewBox units.
export function textWidth(text, font = FONT) {
  let em = 0;
  for (const ch of String(text)) {
    if (" il.,:;'!|ftjI()’".includes(ch)) em += 0.32;
    else if ("mwMW@".includes(ch)) em += 0.92;
    else if (/[A-Z]/.test(ch)) em += 0.7;
    else em += 0.6;
  }
  return em * font;
}

export function wrap(text, maxWidth = BUBBLE_TEXT_WIDTH) {
  const lines = [];
  let line = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (!line) line = word;
    else if (textWidth(`${line} ${word}`) <= maxWidth) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function bubble(text, tailX = 60) {
  const lines = wrap(text);
  const y = 30;
  const h = lines.length * LINE + 12;
  const spans = lines.map((l, i) => `<tspan x="18" dy="${i === 0 ? 0 : LINE}">${esc(l)}</tspan>`).join("");
  return [
    `<rect x="8" y="${y}" width="184" height="${h}" rx="12" fill="${COLORS.bubble}" stroke="${COLORS.ink}" stroke-width="2"/>`,
    `<path d="M${tailX} ${y + h - 1} l14 0 l-10 14 z" fill="${COLORS.bubble}" stroke="${COLORS.ink}" stroke-width="2" stroke-linejoin="round"/>`,
    `<rect x="${tailX + 1}" y="${y + h - 4}" width="12" height="5" fill="${COLORS.bubble}"/>`,
    `<text x="18" y="${y + 20}" font-size="${FONT}" fill="${COLORS.ink}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">${spans}</text>`,
  ].join("");
}

// A friendly robot, about 40x60 units, at (x, y).
function robot(x, y, color, { s = 1, label, mood = "smile" } = {}) {
  const mouth = mood === "worried" ? "M15 25 q5 -4 10 0" : "M15 23 q5 4 10 0";
  return `<g transform="translate(${x} ${y}) scale(${s})">
<line x1="20" y1="2" x2="20" y2="9" stroke="${COLORS.ink}" stroke-width="2"/><circle cx="20" cy="2" r="3" fill="${COLORS.bolt}"/>
<rect x="6" y="9" width="28" height="21" rx="5" fill="${color}" stroke="${COLORS.ink}" stroke-width="2"/>
<circle cx="14" cy="18" r="3" fill="${COLORS.ink}"/><circle cx="26" cy="18" r="3" fill="${COLORS.ink}"/>
<path d="${mouth}" fill="none" stroke="${COLORS.ink}" stroke-width="2" stroke-linecap="round"/>
<rect x="5" y="32" width="30" height="22" rx="6" fill="${color}" stroke="${COLORS.ink}" stroke-width="2"/>
<rect x="9" y="54" width="7" height="6" fill="${COLORS.ink}"/><rect x="24" y="54" width="7" height="6" fill="${COLORS.ink}"/>
</g>${label ? `<text x="${x + 20 * s}" y="${y + 60 * s + 17}" font-size="16" font-weight="700" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif">${esc(label)}</text>` : ""}`;
}

function human(x, y) {
  return `<g transform="translate(${x} ${y})"><circle cx="18" cy="10" r="9" fill="#ffd7b5" stroke="${COLORS.ink}" stroke-width="2"/>
<rect x="5" y="21" width="26" height="36" rx="12" fill="${COLORS.human}" stroke="${COLORS.ink}" stroke-width="2"/></g>`;
}

const wrench = (x, y, angle = 0) =>
  `<g transform="translate(${x} ${y}) rotate(${angle})"><rect x="0" y="-3" width="22" height="6" rx="2" fill="${COLORS.wrench}" stroke="${COLORS.ink}" stroke-width="1.5"/><circle cx="25" cy="0" r="6" fill="${COLORS.wrench}" stroke="${COLORS.ink}" stroke-width="1.5"/><rect x="25" y="-2" width="7" height="4" fill="${PANEL_BG[1]}"/></g>`;

const mug = (x, y) =>
  `<g transform="translate(${x} ${y})"><rect x="0" y="0" width="14" height="16" rx="2" fill="#ffffff" stroke="${COLORS.ink}" stroke-width="2"/><path d="M14 4 q7 4 0 9" fill="none" stroke="${COLORS.ink}" stroke-width="2"/><path d="M4 -3 q2 -4 0 -7 M9 -3 q2 -4 0 -7" fill="none" stroke="#ffffff" stroke-width="1.5"/></g>`;

function clock(cx, cy, r, iso) {
  const { hour, minute } = iso ? istHourMinute(iso) : { hour: 23, minute: 0 };
  const hand = (deg, len) => {
    const a = ((deg - 90) * Math.PI) / 180;
    return `<line x1="${cx}" y1="${cy}" x2="${(cx + len * Math.cos(a)).toFixed(1)}" y2="${(cy + len * Math.sin(a)).toFixed(1)}" stroke="${COLORS.ink}" stroke-width="2.5" stroke-linecap="round"/>`;
  };
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#fdf6e3" stroke="${COLORS.ink}" stroke-width="2"/>${hand(((hour % 12) + minute / 60) * 30, r * 0.5)}${hand(minute * 6, r * 0.8)}<circle cx="${cx}" cy="${cy}" r="2" fill="${COLORS.ink}"/>`;
}

const hourglass = (x, y) =>
  `<g transform="translate(${x} ${y})"><rect x="-2" y="0" width="22" height="3" fill="${COLORS.ink}"/><rect x="-2" y="27" width="22" height="3" fill="${COLORS.ink}"/><path d="M1 3 L17 3 L9 15 L17 27 L1 27 L9 15 Z" fill="#fdf6e3" stroke="${COLORS.ink}" stroke-width="1.5"/><path d="M5 24 L13 24 L9 18 Z" fill="${COLORS.bolt}"/></g>`;

// The bubble is drawn in panel coordinates; the art is moved down by ART_DY so they never overlap.
function panel(i, title, alt, speech, art) {
  const id = `comic-p${i}`;
  return `<svg class="panel" viewBox="0 0 ${SIZE} ${HEIGHT}" role="img" aria-labelledby="${id}-t" data-panel="${i}"><title id="${id}-t">${esc(alt)}</title>
<rect width="${SIZE}" height="${HEIGHT}" rx="10" fill="${PANEL_BG[i - 1]}"/>
<text x="10" y="21" font-size="${FONT}" font-weight="700" fill="${TITLE_INK[i - 1]}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">${esc(title)}</text>
<g transform="translate(0 ${ART_DY})">${art}</g>
${speech}</svg>`;
}

// The four panels' words, from the report data. Exported for tests and the alt text.
export function comicScript(d) {
  const n = d.numbers;
  const fixed = d.fixed.length;
  const merged = n.prs.merged;
  const ready = n.prs.ready;
  const failures = d.failures.length;
  const paused = d.pauses.length > 0;
  let work;
  if (merged > 0) work = ready > 0 ? `Fixed ${fixed}: ${merged} merged, ${ready} ready.` : `Fixed ${fixed}, merged ${merged}.`;
  else if (fixed > 0) work = `Fixed ${fixed}. All waiting for your review.`;
  else work = "Nothing landed tonight.";
  // Five bubble lines at most: a pause is told in words only when nothing went wrong (the art shows both).
  if (failures) work += ` ${failures} went wrong.`;
  else if (paused) work += " Waited out a plan limit.";
  const kills = d.chaosTests;
  const back = d.chaos.filter((c) => c.resumedAt).length;
  let chaos;
  if (kills > 0) chaos = `Unplugged ${plural(kills, "time")}. Came back ${plural(back, "time")}.`;
  else if (d.crashes > 0) chaos = `Fell over ${plural(d.crashes, "time")}. Got back up.`;
  else chaos = "Not a single hiccup.";
  const after = n.endCounts?.total ?? "?";
  const handover = failures
    ? `${after} left, ${d.needsCount} need you, ${failures} went wrong. Your shift.`
    : `${after} left, ${d.needsCount} need you. Your shift.`;
  return {
    clockIn: `${n.baseline?.total ?? "?"} issues on the board. Coffee's hot.`,
    work,
    chaos,
    handover,
    variants: { nothingLanded: fixed === 0, failures: failures > 0, paused, quiet: kills === 0 && d.crashes === 0 },
  };
}

export function renderComic(d, { punchline } = {}) {
  const s = comicScript(d);
  const v = s.variants;
  const start = istTime(d.startedAt);

  const stars = [[150, 120], [175, 150], [128, 160], [182, 118]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.8" fill="#ffffff"/>`).join("");
  const p1 = panel(1, "Clock-in", `Clock-in at ${start} IST. ${s.clockIn}`, bubble(s.clockIn, 40), `${stars}
<circle cx="168" cy="140" r="15" fill="#fef3c7"/><circle cx="176" cy="134" r="13" fill="${PANEL_BG[0]}"/>
${clock(115, 158, 24, d.startedAt)}${robot(18, 128, COLORS.robot)}${mug(64, 170)}`);

  const workArt = v.nothingLanded
    ? `${robot(30, 128, COLORS.robot, { mood: "worried" })}${wrench(90, 188, 0)}${robot(130, 128, COLORS.tirion, { label: "Tirion", mood: "worried" })}`
    : `${robot(22, 128, COLORS.robot)}${wrench(72, 162, -15)}${robot(130, 128, COLORS.tirion, { label: "Tirion" })}`;
  const badBadge = v.failures ? `<circle cx="172" cy="128" r="10" fill="${COLORS.bad}" stroke="#ffffff" stroke-width="2"/><text x="172" y="134" font-size="16" font-weight="800" text-anchor="middle" fill="#ffffff">!</text>` : "";
  const pauseBadge = v.paused ? hourglass(96, 128) : "";
  const p2 = panel(2, "The work", `The work: the crew robot hands a wrench to Tirion. ${s.work}`, bubble(s.work, 50), `${workArt}${badBadge}${pauseBadge}`);

  const chaosArt = v.quiet
    ? `${[[30, 135], [160, 128], [100, 122], [178, 170]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2" fill="#ffffff"/>`).join("")}${robot(80, 128, COLORS.robot)}<text x="132" y="140" font-size="16" fill="#ffffff">z z</text>`
    : `<polygon points="150,118 166,118 158,138 170,138 146,176 154,148 142,148" fill="${COLORS.bolt}" stroke="${COLORS.ink}" stroke-width="1.5"/>
${robot(20, 128, COLORS.robot, { mood: "worried" })}
<path d="M62 175 q18 -14 34 0" fill="none" stroke="${COLORS.ink}" stroke-width="3"/><rect x="94" y="168" width="12" height="10" rx="2" fill="${COLORS.wrench}" stroke="${COLORS.ink}" stroke-width="1.5"/>
<rect x="118" y="165" width="14" height="16" rx="3" fill="#ffffff" stroke="${COLORS.ink}" stroke-width="1.5"/><circle cx="123" cy="173" r="1.5" fill="${COLORS.ink}"/><circle cx="128" cy="173" r="1.5" fill="${COLORS.ink}"/>`;
  const p3 = panel(3, "The chaos", `The chaos: ${s.chaos}`, bubble(s.chaos, 40), chaosArt);

  const p4 = panel(4, "Handover", `Handover at sunrise: the robot passes a coffee mug to a human. ${s.handover}`, bubble(s.handover, 120), `
<path d="M120 210 A30 30 0 0 1 180 210 Z" fill="#ff9f1c"/>${[0, 30, 60, 90, 120, 150, 180].map((a) => {
    const r = (a * Math.PI) / 180;
    return `<line x1="${(150 - 34 * Math.cos(r)).toFixed(1)}" y1="${(210 - 34 * Math.sin(r)).toFixed(1)}" x2="${(150 - 42 * Math.cos(r)).toFixed(1)}" y2="${(210 - 42 * Math.sin(r)).toFixed(1)}" stroke="#ff9f1c" stroke-width="2"/>`;
  }).join("")}
${robot(16, 128, COLORS.robot)}${mug(62, 160)}${human(92, 132)}`);

  const caption = punchline ? `<p class="punchline">“${esc(punchline)}”</p>` : "";
  return `<div class="comic" role="group" aria-label="Comic strip of the night in four panels">${[p1, p2, p3, p4].join("\n")}</div>${caption}`;
}
