import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, secretsFromEnv } from "../src/redact.mjs";

// Fake secrets are assembled at runtime so no literal in this file looks like a credential.
const fake = (prefix, ch, n) => prefix + ch.repeat(n);

test("redacts explicitly known secret values", () => {
  const out = redact("push with abcdef123456 failed", ["abcdef123456"]);
  assert.equal(out, "push with [REDACTED] failed");
});

test("ignores empty or very short known secrets", () => {
  assert.equal(redact("a b c", ["", "a", undefined]), "a b c");
});

test("redacts GitHub tokens by shape", () => {
  const classic = fake("ghp_", "A", 36);
  const fine = fake("github_pat_", "B", 40);
  const out = redact(`t1=${classic} and ${fine}`);
  assert.ok(!out.includes(classic));
  assert.ok(!out.includes(fine));
  assert.match(out, /\[REDACTED/);
});

test("redacts Discord webhook URLs", () => {
  const url = "https://discord.com/api/webhooks/" + "123456/" + "abcDEF-xyz";
  assert.equal(redact(`posting to ${url} now`), "posting to [REDACTED:discord-webhook] now");
});

test("redacts bearer headers, key=value secrets and URL credentials", () => {
  const bearer = fake("tok", "q", 12);
  const kv = fake("zz", "9", 6);
  const out = redact(`Authorization: Bearer ${bearer} SONAR_TOKEN=${kv} https://user:pw@example.com/x`);
  assert.ok(!out.includes(bearer));
  assert.ok(!out.includes(kv));
  assert.ok(!out.includes("user:pw"));
  assert.match(out, /SONAR_TOKEN=\[REDACTED\]/);
  assert.match(out, /Bearer \[REDACTED\]/);
});

test("redacts API keys", () => {
  const key = fake("sk-ant-api03-", "x", 30);
  assert.ok(!redact(`key ${key}`).includes(key));
});

test("leaves ordinary text alone", () => {
  const text = 'task=AZx1 step=3 event=STEP_DONE msg="token revocation fixed in app.js"';
  assert.equal(redact(text), text);
});

test("handles non-string input", () => {
  assert.equal(redact(42), "42");
  assert.equal(redact(null), "");
});

test("secretsFromEnv picks secret-looking variables only", () => {
  const apiKey = fake("k", "m", 10);
  const env = {
    GH_TOKEN: "ghtokenvalue",
    SONAR_TOKEN: "sonarvalue1",
    DISCORD_WEBHOOK_URL: "https://example.invalid/hook/1/2",
    OMEGA_MODEL_API_KEY: apiKey,
    TARGET_REPO: "lohith047/hackathon-starter",
    EMPTY_TOKEN: "",
  };
  const secrets = secretsFromEnv(env);
  assert.deepEqual(secrets.sort(), [apiKey, "ghtokenvalue", "https://example.invalid/hook/1/2", "sonarvalue1"].sort());
});
