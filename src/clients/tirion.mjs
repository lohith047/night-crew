// Tirion headless runs for the Fixer. Flags and the result-json fields were checked with
// `tirion --help` and a probe run (schema_version 1: exit_code, exit_classification,
// outcome.status, stop_reason, final_text, permissions.denied, usage.turn.provider_requests).
import { existsSync, readFileSync } from "node:fs";

// Documented exit codes (tirion --help).
export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2, NOT_FOUND: 3, CONNECTION_LOST: 75, SIGINT: 130, SIGTERM: 143 });

const LIMIT_TEXT = /rate[\s_-]?limit|usage[\s_-]?limit|quota|too many requests|\b429\b|overloaded|credit balance/i;

const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;

export function backoffMs(pauseCount) {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, pauseCount), MAX_BACKOFF_MS);
}

// The Claude-plan limit record: `usage_limit_reached` plus
// `claude_limit: { kind, resets_at, resets_in_seconds }` (seen live as kind "five_hour"). Where the
// object sits in the result file is not documented, so it is looked for anywhere in it.
function findKey(value, key, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  for (const child of Object.values(value)) {
    const found = findKey(child, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

// { kind, resetsAt (ISO), resetsInSeconds } or null. `nowMs` turns resets_in_seconds into a time when
// resets_at is missing.
export function claudeLimitOf(result, { stderr = "", nowMs = Date.now() } = {}) {
  const limit = findKey(result, "claude_limit");
  const reached = /usage_limit_reached/.test(`${JSON.stringify(result ?? {})}\n${stderr}`);
  if (!reached && !(limit && typeof limit === "object")) return null;
  const kind = typeof limit?.kind === "string" ? limit.kind : "unknown";
  const seconds = Number(limit?.resets_in_seconds);
  let resetsAt = typeof limit?.resets_at === "string" && !Number.isNaN(Date.parse(limit.resets_at)) ? new Date(limit.resets_at).toISOString() : null;
  if (!resetsAt && Number.isFinite(seconds)) resetsAt = new Date(nowMs + seconds * 1000).toISOString();
  return { kind, resetsAt, resetsInSeconds: Number.isFinite(seconds) ? seconds : null };
}

export function buildTirionArgs({ cwd, promptFile, resultFile, answerFile, model, timeoutSeconds, outputSchemaFile }) {
  const args = [
    "-C", cwd,
    "--prompt", `@${promptFile}`,
    "--mode", "build",
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--result-file", resultFile,
    "-o", answerFile,
    "--timeout", String(timeoutSeconds),
    "--quiet",
  ];
  if (model) args.push("--build-base-model", model);
  if (outputSchemaFile) args.push("--output-schema", `@${outputSchemaFile}`);
  return args;
}

// Maps an exit code plus the result file onto what the Fixer does next:
//   continue           the fix ran; check the diff and tests
//   pause              usage/rate limit or lost connection: back off, task is NOT failed
//   rerun              interrupted (SIGINT/SIGTERM/timeout): reset the clone and run again
//   abort              our own bug (bad flags, missing thing): stop the night, fix the code
//   needs_human_review anything else
export function classifyTirionRun({ exitCode, result = null, stderr = "" }) {
  const signals = [result?.exit_classification, result?.outcome?.status, result?.stop_reason, result?.outcome?.error, result?.error, stderr]
    .filter(Boolean)
    .map(String)
    .join(" \n ");

  if (exitCode === EXIT.CONNECTION_LOST) return { action: "pause", kind: "connection_lost" };
  if (exitCode !== EXIT.OK && LIMIT_TEXT.test(signals)) return { action: "pause", kind: "usage_limit" };
  if (exitCode === EXIT.SIGINT || exitCode === EXIT.SIGTERM) return { action: "rerun", kind: "interrupted" };
  if (exitCode === EXIT.USAGE || exitCode === EXIT.NOT_FOUND) return { action: "abort", kind: "invocation_error" };
  // Tirion reports a refused invocation (an unsupported flag for the route, say) as `error: "cli: ..."`.
  if (exitCode !== EXIT.OK && String(result?.error ?? "").startsWith("cli:")) return { action: "abort", kind: "invocation_error" };
  if (exitCode === EXIT.OK) {
    if (result && result.exit_classification && result.exit_classification !== "success") {
      return { action: "needs_human_review", kind: "unexpected_classification" };
    }
    return { action: "continue", kind: "success" };
  }
  if (result?.permissions?.denied > 0) return { action: "needs_human_review", kind: "permission_denied" };
  return { action: "needs_human_review", kind: "failed" };
}

// Body of the first ``` fence (an optional language tag on the opening line is skipped), or null.
function fencedBlock(text) {
  const open = text.indexOf("```");
  if (open === -1) return null;
  const lineEnd = text.indexOf("\n", open);
  if (lineEnd === -1) return null;
  const close = text.indexOf("```", lineEnd);
  if (close === -1) return null;
  return text.slice(lineEnd + 1, close);
}

// Reads the answer from final_text. With an output schema the answer is JSON.
export function parseAnswer(result, { json = false } = {}) {
  const text = result?.final_text ?? "";
  if (!json) return text;
  try {
    return JSON.parse(text);
  } catch {
    const fenced = fencedBlock(text);
    if (fenced !== null) {
      try {
        return JSON.parse(fenced);
      } catch {
        /* fall through */
      }
    }
    return null;
  }
}

export function readResultFile(file, read = (f) => readFileSync(f, "utf8"), exists = existsSync) {
  if (!exists(file)) return null;
  try {
    return JSON.parse(read(file));
  } catch {
    return null;
  }
}

export function createTirionClient({ bin = "tirion", model, timeoutSeconds = 900, exec, readResult = readResultFile, now = () => Date.now() }) {
  if (typeof exec !== "function") throw new Error("tirion: exec is required");

  // jsonAnswer: parse the final text as JSON even without --output-schema (routes such as
  // claude_code refuse --output-schema, so the prompt asks for JSON instead).
  async function run({ cwd, promptFile, resultFile, answerFile, outputSchemaFile, jsonAnswer = false }) {
    const args = buildTirionArgs({ cwd, promptFile, resultFile, answerFile, model, timeoutSeconds, outputSchemaFile });
    // A little longer than --timeout so Tirion can write its own terminal record first.
    const res = await exec(bin, args, { timeoutMs: (timeoutSeconds + 60) * 1000 });
    const exitCode = res.timedOut ? EXIT.SIGTERM : res.code;
    const result = readResult(resultFile);
    const limit = exitCode === EXIT.OK ? null : claudeLimitOf(result, { stderr: res.stderr, nowMs: now() });
    // A plan limit is a pause even when its text would not match LIMIT_TEXT.
    const verdict = limit ? { action: "pause", kind: "usage_limit" } : classifyTirionRun({ exitCode, result, stderr: res.stderr });
    return {
      limit,
      exitCode,
      ...verdict,
      result,
      answer: parseAnswer(result, { json: jsonAnswer || Boolean(outputSchemaFile) }),
      error: result?.error ?? null,
      sessionId: result?.session_id ?? null,
      servedModel: result?.usage?.turn?.provider_requests?.at(-1)?.served_model ?? null,
    };
  }

  return { run };
}
