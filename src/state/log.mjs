// Append-only run log: one timestamped line per step in runs/night-shift-YYYY-MM-DD.log.
// Every line passes through redact() before it is written.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact, secretsFromEnv } from "../redact.mjs";

const AGENT_NAME = /^[a-z][\w-]*$/;
const EVENT_NAME = /^[A-Z][A-Z0-9_]*$/;

function quote(text) {
  const escaped = String(text)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', String.raw`\"`)
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\n", String.raw`\n`);
  return `"${escaped}"`;
}

export function formatLine({ at, agent, task, step, attempt, event, msg }) {
  if (!AGENT_NAME.test(agent ?? "")) throw new Error(`invalid log agent ${JSON.stringify(agent)}`);
  if (!EVENT_NAME.test(event ?? "")) throw new Error(`invalid log event ${JSON.stringify(event)}`);
  const parts = [`${at} [${agent}]`];
  if (task !== undefined) parts.push(`task=${task}`);
  if (step !== undefined) parts.push(`step=${step}`);
  if (attempt !== undefined) parts.push(`attempt=${attempt}`);
  parts.push(`event=${event}`);
  if (msg !== undefined) parts.push(`msg=${quote(msg)}`);
  return parts.join(" ");
}

export function nightIdFor(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function logFileFor(dir, nightId) {
  return join(dir, `night-shift-${nightId}.log`);
}

export function createLogger({ dir, nightId, secrets = secretsFromEnv(), now = () => new Date() }) {
  const file = logFileFor(dir, nightId ?? nightIdFor(now()));
  function log(entry) {
    const line = redact(formatLine({ ...entry, at: now().toISOString() }), secrets);
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${line}\n`);
    return line;
  }
  return { file, log };
}
