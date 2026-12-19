// Omega tracing for Night Crew. Every OmegaRuntime the crew builds (Scout, the per-task workflow,
// Reporter, the Scout eval) records into one sink per night: runs/traces/<night>.jsonl.
//
// Omega's FileTraceSink keeps a JSON array (not JSONL) and stores events verbatim, so this is a small
// TraceStore of our own over Omega's TraceSink contract: one redacted JSON line per event, stamped with
// the task the crew was working on. With FI_API_KEY and FI_SECRET_KEY set, Omega's FutureAgiTraceSink is
// added beside it through Omega's CompositeTraceSink.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CompositeTraceSink, createFutureAgiTraceSinkFromEnv } from "@future-agi/omega-core";
import { redact, secretsFromEnv } from "../redact.mjs";

export function traceFileFor(runsDir, nightId) {
  return join(runsDir, "traces", `${nightId}.jsonl`);
}

export function readTraceFile(file) {
  if (!existsSync(file)) return [];
  const events = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* a line cut short by a kill is skipped */
    }
  }
  return events;
}

// A TraceStore: record(event) appends one redacted line; list(traceId) reads them back.
export function createJsonlTraceSink({ file, secrets = secretsFromEnv(), taskOf = () => null }) {
  return {
    record(event) {
      const line = redact(JSON.stringify({ ...event, task: taskOf() ?? null }), secrets);
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${line}\n`);
    },
    async list(traceId) {
      const all = readTraceFile(file);
      return traceId ? all.filter((e) => e.traceId === traceId) : all;
    },
  };
}

// The night's sink: JSONL, plus Future AGI when its keys are in the environment.
export function createNightTraceSink({ runsDir, nightId, env = process.env, taskOf, futureAgi = createFutureAgiTraceSinkFromEnv }) {
  const file = traceFileFor(runsDir, nightId);
  const jsonl = createJsonlTraceSink({ file, secrets: secretsFromEnv(env), taskOf });
  const remote = futureAgi(env);
  const sink = remote ? new CompositeTraceSink([jsonl, remote]) : jsonl;
  return { sink, file, futureAgi: Boolean(remote), flush: async () => remote?.flush?.() };
}

const hhmmss = (iso) => (iso ? String(iso).slice(11, 19) : "--:--:--");
const short = (id) => String(id ?? "").replace(/^(workflow_run_|run_|trace_)/, "").slice(0, 8);

// One task's trace as a readable tree: workflow steps, the agent runs inside them, their model calls,
// tool calls and handoffs, and the checkpoints between steps.
export function formatTaskTrace(events, taskId) {
  const mine = events.filter((e) => e.task === taskId);
  if (!mine.length) return `no trace events for task ${taskId}`;
  const lines = [`task ${taskId} — ${mine.length} trace events`];
  let runIndent = "    ";
  for (const e of mine) {
    const d = e.data ?? {};
    const t = hhmmss(e.timestamp);
    switch (e.kind) {
      case "workflow.started":
        lines.push(`${t}  workflow ${d.workflowId} (run ${short(e.runId)})`);
        break;
      case "workflow.step.started":
        if (d.kind === "input" || d.kind === "output") break;
        lines.push(`${t}    step ${d.nodeId} [${d.kind}]${d.attempt > 1 ? ` attempt ${d.attempt}` : ""}`);
        runIndent = "      ";
        break;
      case "workflow.step.finished":
        if (d.kind === "input" || d.kind === "output") break;
        lines.push(`${t}    step ${d.nodeId} finished${d.agentId ? ` (agent ${d.agentId})` : ""}`);
        runIndent = "    ";
        break;
      case "workflow.step.failed":
        lines.push(`${t}    step ${d.nodeId} FAILED: ${d.error ?? ""}`);
        break;
      case "workflow.checkpointed":
        lines.push(`${t}    checkpoint ${d.phase} after superstep ${d.superstep}`);
        break;
      case "workflow.finished":
      case "workflow.failed":
        lines.push(`${t}  workflow ${d.status ?? e.kind.split(".")[1]}`);
        break;
      case "run.started":
        lines.push(`${t}${runIndent}agent ${d.agentId} run ${short(e.runId)}`);
        break;
      case "model.responded":
        lines.push(`${t}${runIndent}  model ${d.responseModel ?? d.providerName ?? ""} turn ${d.turn}: ${d.hasHandoff ? "handoff" : d.hasToolCalls ? "tool calls" : "answer"}${d.usage ? ` (${d.usage.inputTokens ?? 0} in / ${d.usage.outputTokens ?? 0} out)` : ""}`);
        break;
      case "tool.finished":
        if (d.name === "omega_handoff") {
          lines.push(`${t}${runIndent}  HANDOFF via omega_handoff ${d.ok ? "(routed)" : "(refused)"}`);
          break;
        }
        lines.push(`${t}${runIndent}  tool ${d.name} ${d.ok ? "ok" : "FAILED"}${d.durationMs !== undefined ? ` ${d.durationMs}ms` : ""}`);
        break;
      case "run.finished":
        lines.push(`${t}${runIndent}agent run done (${d.toolResults ?? 0} tool results)`);
        break;
      case "run.failed":
        lines.push(`${t}${runIndent}agent run FAILED: ${d.error ?? ""}`);
        break;
      default:
        break;
    }
  }
  return lines.join("\n");
}
