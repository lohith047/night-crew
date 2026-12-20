// The Discord announcement: one rich embed linking to the night's dashboard. Discord's limits are
// enforced here (title 256, description 4096, field value 1024, footer 2048, 6000 characters in all).
import { money } from "./format.mjs";

export const LIMITS = Object.freeze({ title: 256, description: 4096, fieldName: 256, fieldValue: 1024, footer: 2048, total: 6000 });
export const COLORS = Object.freeze({ green: 0x22c55e, amber: 0xf59e0b, red: 0xef4444, grey: 0x64748b });

export function clip(text, max) {
  const s = String(text ?? "");
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function firstSentence(text) {
  const m = /^[\s\S]*?[.!?](\s|$)/.exec(String(text ?? "").trim());
  return (m ? m[0] : String(text ?? "")).trim();
}

// red: the night ended early or crashed out; amber: failures (or nothing merged but people needed);
// green: something merged and nothing failed.
export function embedColor(d) {
  if (d.endedEarly) return COLORS.red;
  if (d.failures.length) return COLORS.amber;
  if (d.numbers.prs.merged > 0) return COLORS.green;
  if (d.needsCount > 0) return COLORS.amber;
  return COLORS.grey;
}

const mdText = (s) => String(s).replace(/[[\]]/g, "");

export function absolute(url, pageUrl) {
  if (!url) return pageUrl;
  return url.startsWith("#") ? `${pageUrl}${url}` : url;
}

export function embedLength(e) {
  return [e.title, e.description, e.footer?.text, ...(e.fields ?? []).flatMap((f) => [f.name, f.value])].reduce((n, s) => n + String(s ?? "").length, 0);
}

export function buildDiscordEmbed(d, { narrative, pageUrl, footerNote } = {}) {
  const n = d.numbers;
  const morning = d.actions.length
    ? d.actions.map((a) => `• [${mdText(a.text)}](${absolute(a.url, pageUrl)})`).join("\n")
    : "• Nothing needs you this morning.";
  const fields = [
    ["Issues", `${n.baseline?.total ?? "?"} → ${n.endCounts?.total ?? "?"}`],
    ["Merged", String(n.prs.merged)],
    ["Verified fixed", String(n.verifiedFixed)],
    ["Chaos tests survived", String(d.chaosTests)],
    ["Needs you", String(d.needsCount)],
    ["Cost", money(n.tokens.costUsd)],
  ].map(([name, value]) => ({ name: clip(name, LIMITS.fieldName), value: clip(value, LIMITS.fieldValue), inline: true }));
  const embed = {
    title: clip(d.headline, LIMITS.title),
    url: pageUrl,
    color: embedColor(d),
    description: "",
    fields,
    footer: { text: clip(`Night Crew · Omega + Tirion + SonarQube · ${d.shift}${footerNote ? ` · ${footerNote}` : ""}`, LIMITS.footer) },
  };
  const head = firstSentence(narrative);
  const tail = `\n\n**Your 5-minute morning**\n${morning}`;
  embed.description = clip(`${head}${tail}`, LIMITS.description);
  const over = embedLength(embed) - LIMITS.total;
  if (over > 0) embed.description = clip(embed.description, Math.max(0, embed.description.length - over));
  return embed;
}

export function discordPayload(embed) {
  return { embeds: [embed], allowed_mentions: { parse: [] } };
}
