// Shared formatting for the morning report: IST times, durations, HTML escaping, money.
// Log timestamps stay UTC; everything a person reads is shown in IST (Asia/Kolkata).
const TZ = "Asia/Kolkata";
const TIME = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const PARTS = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "numeric", minute: "numeric", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });

export const istTime = (iso) => (iso ? TIME.format(new Date(iso)) : "–");

export function istHourMinute(iso) {
  const parts = Object.fromEntries(PARTS.formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return { hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

// "19 Dec 2026" for a night id (the local date the shift started on).
export const nightDate = (nightId) => DAY.format(new Date(`${nightId}T12:00:00Z`));

export function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

// "23:00 → 05:30 IST, 6h 30m"
export function shiftText(startedAt, endedAt) {
  if (!endedAt) return `${istTime(startedAt)} IST → still running`;
  return `${istTime(startedAt)} → ${istTime(endedAt)} IST, ${duration(Date.parse(endedAt) - Date.parse(startedAt))}`;
}

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const money = (n) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function slug(text, taken = new Set()) {
  const base = String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "group";
  let id = base;
  for (let i = 2; taken.has(id); i += 1) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

export function withSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}
