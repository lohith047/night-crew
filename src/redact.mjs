// Secret redaction applied to every log line and report before it reaches disk or Discord.

const PLACEHOLDER = "[REDACTED]";
const MIN_KNOWN_SECRET_LENGTH = 6;

// Shape-based patterns catch secrets that were never registered as known values.
const PATTERNS = [
  { re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/gi, tag: "discord-webhook" },
  { re: /\bgithub_pat_\w{20,}/g, tag: "github-token" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, tag: "github-token" },
  { re: /\bsk-[A-Za-z0-9_-]{20,}/g, tag: "api-key" },
  { re: /\bsqp_[A-Za-z0-9]{20,}/g, tag: "sonar-token" },
];

const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KEY_VALUE = /\b([A-Z0-9_]*(?:TOKEN|SECRET|SECRET_KEY|PASSWORD|API_KEY|WEBHOOK_URL))=("[^"]*"|\S+)/g;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

const SECRET_ENV_NAME = /(TOKEN|SECRET|SECRET_KEY|PASSWORD|API_KEY|WEBHOOK_URL)$/;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

export function redact(input, knownSecrets = []) {
  let text = input == null ? "" : String(input);
  const known = knownSecrets
    .filter((s) => typeof s === "string" && s.length >= MIN_KNOWN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  for (const secret of known) {
    text = text.replace(new RegExp(escapeRegExp(secret), "g"), PLACEHOLDER);
  }
  for (const { re, tag } of PATTERNS) {
    text = text.replace(re, `[REDACTED:${tag}]`);
  }
  text = text.replace(BEARER, (_m, scheme) => `${scheme} ${PLACEHOLDER}`);
  text = text.replace(KEY_VALUE, (_m, name) => `${name}=${PLACEHOLDER}`);
  text = text.replace(URL_CREDENTIALS, (_m, scheme) => `${scheme}${PLACEHOLDER}@`);
  return text;
}

// Values of environment variables whose names mark them as secrets.
export function secretsFromEnv(env = process.env) {
  return Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === "string" && value.length > 0)
    .map(([, value]) => value);
}
