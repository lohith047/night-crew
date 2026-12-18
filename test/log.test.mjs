import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, formatLine, logFileFor, nightIdFor } from "../src/state/log.mjs";

const now = () => new Date("2026-12-19T02:04:11.532Z");

test("formatLine produces the documented one-line format", () => {
  const line = formatLine({
    at: "2026-12-19T02:04:11.532Z",
    agent: "fixer",
    task: "AZx1",
    step: 3,
    attempt: 1,
    event: "STEP_DONE",
    msg: "tirion exit 0, 1 file changed",
  });
  assert.equal(line, '2026-12-19T02:04:11.532Z [fixer] task=AZx1 step=3 attempt=1 event=STEP_DONE msg="tirion exit 0, 1 file changed"');
});

test("formatLine omits absent fields and escapes newlines and quotes", () => {
  const line = formatLine({ at: "t", agent: "crew", event: "RESUMED", msg: 'line1\nline2 "q" \\' });
  assert.equal(line, 't [crew] event=RESUMED msg="line1\\nline2 \\"q\\" \\\\"');
  assert.equal(formatLine({ at: "t", agent: "crew", event: "START" }), "t [crew] event=START");
});

test("formatLine rejects bad events and agents", () => {
  assert.throws(() => formatLine({ at: "t", agent: "crew", event: "step done" }), /event/);
  assert.throws(() => formatLine({ at: "t", agent: "two words", event: "X" }), /agent/);
});

test("logger appends to runs/night-shift-<night>.log and redacts secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-log-"));
  const logger = createLogger({ dir, nightId: "2026-12-19", secrets: ["supersecretvalue"], now });
  assert.equal(logger.file, logFileFor(dir, "2026-12-19"));
  assert.match(logger.file, /night-shift-2026-12-19\.log$/);
  logger.log({ agent: "verifier", task: "AZx1", step: 6, event: "STEP_DONE", msg: "pushed using supersecretvalue" });
  logger.log({ agent: "crew", task: "AZx1", step: 6, event: "RESUMED", msg: "from checkpoint superstep 6" });
  const lines = readFileSync(logger.file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(!lines[0].includes("supersecretvalue"));
  assert.match(lines[0], /\[REDACTED\]/);
  assert.match(lines[1], /event=RESUMED/);
});

test("logger defaults the night id from the clock (local date)", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-log-"));
  const logger = createLogger({ dir, now });
  assert.ok(logger.file.endsWith(`night-shift-${nightIdFor(now())}.log`));
});

test("nightIdFor formats a local date as YYYY-MM-DD", () => {
  assert.equal(nightIdFor(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});
