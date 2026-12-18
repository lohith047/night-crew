import { test } from "node:test";
import assert from "node:assert/strict";
import { createDiscordClient, DISCORD_LIMIT, truncateForDiscord } from "../src/clients/discord.mjs";

const hook = "https://example.invalid/webhook/" + "1/abc";

function fetchReturning(response) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
  fetch.calls = calls;
  return fetch;
}

test("disabled without a webhook URL", async () => {
  assert.deepEqual(await createDiscordClient({ fetch: fetchReturning({}) }).send("x"), { sent: false, reason: "disabled" });
});

test("posts JSON with mentions disabled", async () => {
  const fetch = fetchReturning({ ok: true, status: 204 });
  assert.deepEqual(await createDiscordClient({ webhookUrl: hook, fetch }).send("Night report"), { sent: true });
  const body = JSON.parse(fetch.calls[0].init.body);
  assert.equal(fetch.calls[0].init.method, "POST");
  assert.equal(body.content, "Night report");
  assert.deepEqual(body.allowed_mentions, { parse: [] });
});

test("rate limits return retryAfterMs; errors never echo the URL", async () => {
  const limited = { ok: false, status: 429, json: async () => ({ retry_after: 1.5 }) };
  assert.deepEqual(await createDiscordClient({ webhookUrl: hook, fetch: fetchReturning(limited) }).send("x"), { sent: false, reason: "rate_limited", retryAfterMs: 1500 });
  const limitedNoBody = { ok: false, status: 429, json: async () => { throw new Error("no body"); } };
  assert.equal((await createDiscordClient({ webhookUrl: hook, fetch: fetchReturning(limitedNoBody) }).send("x")).retryAfterMs, 1000);
  const failed = await createDiscordClient({ webhookUrl: hook, fetch: fetchReturning({ ok: false, status: 404 }) }).send("x");
  assert.deepEqual(failed, { sent: false, reason: "HTTP 404" });
  const err = new TypeError(`fetch failed for ${hook}`);
  const net = await createDiscordClient({ webhookUrl: hook, fetch: fetchReturning(err) }).send("x");
  assert.deepEqual(net, { sent: false, reason: "network error: TypeError" });
});

test("long messages are truncated to Discord's limit", () => {
  const out = truncateForDiscord("x".repeat(5000));
  assert.equal(out.length, DISCORD_LIMIT);
  assert.match(out, /truncated/);
  assert.equal(truncateForDiscord("short"), "short");
});
