import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insideWindow, markNightDone, planNight } from "../src/crew/schedule.mjs";

const fileIn = () => join(mkdtempSync(join(tmpdir(), "nc-sched-")), "state", "schedule.json");
const at = (iso) => new Date(iso);

test("Omega's durable daily schedule: due when never run, queued once, not due until a day after success", async () => {
  const file = fileIn();
  const first = await planNight(file, { now: at("2026-12-19T23:00:00Z") });
  assert.deepEqual([first.due, first.queued, first.reason], [true, true, "never_run"]);
  assert.match(first.runKey, /^night-crew-nightly::night-crew::night-/);
  const twin = await planNight(file, { now: at("2026-12-19T23:00:00Z") });
  assert.deepEqual([twin.queued, twin.alreadyQueued], [false, true], "the same due run is never queued twice");

  markNightDone(file, { epochId: first.epochId, at: "2026-12-20T06:30:00.000Z" });
  const doc = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(doc.schedule.lastRunAt, "2026-12-20T06:30:00.000Z");
  assert.equal(doc.queued[first.runKey].finishedAt, "2026-12-20T06:30:00.000Z");
  const tooSoon = await planNight(file, { now: at("2026-12-20T23:00:00Z") });
  assert.deepEqual([tooSoon.due, tooSoon.queued, tooSoon.reason], [false, false, "not_due"]);
  const nextNight = await planNight(file, { now: at("2026-12-21T06:45:00Z") });
  assert.deepEqual([nextNight.due, nextNight.reason], [true, "interval_elapsed"]);
});

test("a forced plan (the night command) always runs", async () => {
  const file = fileIn();
  const a = await planNight(file, { now: at("2026-12-19T23:00:00Z") });
  markNightDone(file, { epochId: a.epochId, at: "2026-12-19T23:30:00.000Z" });
  const forced = await planNight(file, { now: at("2026-12-19T23:40:00Z"), force: true });
  assert.deepEqual([forced.queued, forced.reason], [true, "forced"]);
});

test("insideWindow handles windows across midnight", () => {
  const local = (h, m) => new Date(2026, 11, 19, h, m);
  assert.equal(insideWindow(local(23, 30), "23:00", "06:30"), true);
  assert.equal(insideWindow(local(3, 0), "23:00", "06:30"), true);
  assert.equal(insideWindow(local(6, 30), "23:00", "06:30"), false);
  assert.equal(insideWindow(local(12, 0), "23:00", "06:30"), false);
  assert.equal(insideWindow(local(13, 0), "09:00", "17:00"), true);
  assert.equal(insideWindow(local(18, 0), "09:00", "17:00"), false);
});
