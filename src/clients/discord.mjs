// Discord webhook. The URL is a secret: it never appears in errors or return values.
export const DISCORD_LIMIT = 2000;

export function truncateForDiscord(text, limit = DISCORD_LIMIT) {
  if (text.length <= limit) return text;
  const marker = "\n… (truncated; full report in runs/reports/)";
  return text.slice(0, limit - marker.length) + marker;
}

// send(text) posts a plain message; send({ embeds }) posts a rich message. @mentions are always off.
export function createDiscordClient({ webhookUrl, fetch = globalThis.fetch }) {
  async function send(message) {
    if (!webhookUrl) return { sent: false, reason: "disabled" };
    const body = typeof message === "string" ? { content: truncateForDiscord(message) } : { ...message };
    body.allowed_mentions = { parse: [] };
    let res;
    try {
      res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return { sent: false, reason: `network error: ${err.name}` };
    }
    if (res.status === 429) {
      let retryAfterMs = 1000;
      try {
        const body = await res.json();
        if (typeof body.retry_after === "number") retryAfterMs = Math.ceil(body.retry_after * 1000);
      } catch {
        /* keep default */
      }
      return { sent: false, reason: "rate_limited", retryAfterMs };
    }
    if (!res.ok) return { sent: false, reason: `HTTP ${res.status}` };
    return { sent: true };
  }
  return { send };
}
