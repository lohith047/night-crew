// The nightly trigger on Omega's durable task schedule (the cookbook 41 pattern): the OS scheduler only
// wakes Night Crew up; Omega's planner decides whether tonight's run is due and names it, and the queue
// port refuses a run key it has already queued, so two triggers in the same night start one run.
//
//   night  -> a forced plan (always runs, as before), recorded under its own run key
//   tick   -> an unforced plan: runs only when the daily schedule is due and the night window is open
//
// lastRunAt only moves forward when a night finishes, so a crashed night is due again on the next tick.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { runDueOmegaDurableTaskSchedules } from "@future-agi/omega-core";
import { writeJsonAtomic } from "../state/store.mjs";

export const SCHEDULE_ID = "night-crew-nightly";
export const TASK_ID = "night-crew";

function load(file) {
  if (!existsSync(file)) return { schedule: { scheduleId: SCHEDULE_ID, taskId: TASK_ID, cadence: "daily", epochPrefix: "night" }, queued: {} };
  return JSON.parse(readFileSync(file, "utf8"));
}

function save(file, doc) {
  mkdirSync(dirname(file), { recursive: true });
  writeJsonAtomic(file, doc);
}

// Plans the nightly schedule. Returns { due, queued, alreadyQueued, runKey, epochId, reason }.
export async function planNight(file, { now = new Date(), force = false } = {}) {
  const doc = load(file);
  const queue = {
    async queueDueTask(plan, { scheduleRunKey }) {
      if (doc.queued[scheduleRunKey]) return false;
      doc.queued[scheduleRunKey] = { epochId: plan.nextEpochId, queuedAt: now.toISOString(), dueReason: plan.dueReason };
      save(file, doc);
      return true;
    },
  };
  const receipt = await runDueOmegaDurableTaskSchedules({ schedules: [doc.schedule], queue, now: now.toISOString(), force, limit: 1 });
  const record = receipt.records?.[0] ?? {};
  return {
    due: Boolean(record.due),
    queued: Boolean(record.queued),
    alreadyQueued: Boolean(record.alreadyQueued),
    runKey: record.scheduleRunKey ?? null,
    epochId: record.nextEpochId ?? null,
    reason: record.dueReason ?? "not_due",
  };
}

// A night finished: the schedule's lastRunAt moves forward (only on success).
export function markNightDone(file, { epochId, at }) {
  const doc = load(file);
  doc.schedule = { ...doc.schedule, lastRunAt: at, lastEpochId: epochId };
  for (const entry of Object.values(doc.queued)) if (entry.epochId === epochId) entry.finishedAt = at;
  save(file, doc);
}

// Is `now` inside the night window [start, end)? Both are HH:MM local times; the window may span midnight.
export function insideWindow(now, startHHMM, endHHMM) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = startHHMM.split(":").map(Number);
  const [eh, em] = endHHMM.split(":").map(Number);
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
