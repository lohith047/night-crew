// The saved-state format and a small JSON-Schema-subset validator (no extra dependency).
// Supported keywords: type (string or array), enum, pattern, minLength, minimum, maximum,
// required, properties, additionalProperties (false or a schema), items.

export const STEP_NAMES = Object.freeze([
  "queued",
  "branch_ready",
  "fixed",
  "tests_passed",
  "committed",
  "pushed",
  "pr_opened",
  "analysis_done",
  "gate_checked",
  "finished",
]);

export const TIERS = Object.freeze(["T1", "T2", "T3"]);
export const TASK_STATUSES = Object.freeze([
  "queued",
  "blocked",
  "in_progress",
  "paused",
  "ready",
  "merged",
  "deferred",
  "needs_human_review",
  "failed",
]);
export const PHASES = Object.freeze(["scouting", "fixing", "patrolling", "reporting", "done"]);
export const MAX_ATTEMPTS = 2;

export class StateValidationError extends Error {
  constructor(message, errors = []) {
    super(errors.length ? `${message}:\n  ${errors.join("\n  ")}` : message);
    this.name = "StateValidationError";
    this.errors = errors;
  }
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function matchesType(expected, value) {
  const actual = typeOf(value);
  if (expected === "number") return actual === "number" || actual === "integer";
  return expected === actual;
}

function checkScalar(schema, value, path, errors) {
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: above maximum ${schema.maximum}`);
  }
}

function checkObject(schema, value, path, errors) {
  const props = schema.properties ?? {};
  for (const key of schema.required ?? []) {
    if (!(key in value)) errors.push(`${path}: missing required ${key}`);
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (props[key]) validateInto(props[key], child, childPath, errors);
    else if (schema.additionalProperties === false) errors.push(`${path}: unexpected property ${key}`);
    else if (typeof schema.additionalProperties === "object") validateInto(schema.additionalProperties, child, childPath, errors);
  }
}

function validateInto(schema, value, path, errors) {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(t, value))) {
      errors.push(`${path}: expected ${types.join("|")}, got ${typeOf(value)}`);
      return;
    }
  }
  checkScalar(schema, value, path, errors);
  const kind = typeOf(value);
  if (kind === "object") checkObject(schema, value, path, errors);
  if (kind === "array" && schema.items) {
    value.forEach((item, i) => validateInto(schema.items, item, `${path}[${i}]`, errors));
  }
}

export function validate(schema, value) {
  const errors = [];
  validateInto(schema, value, "$", errors);
  return errors;
}

const ISO_TIME = String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$`;
const NIGHT_ID = String.raw`^\d{4}-\d{2}-\d{2}$`;
const str = { type: "string" };
const optStr = { type: ["string", "null"] };
const time = { type: "string", pattern: ISO_TIME };

const HISTORY_ENTRY = {
  type: "object",
  required: ["step", "name", "at"],
  additionalProperties: false,
  properties: {
    step: { type: "integer", minimum: 1, maximum: STEP_NAMES.length },
    name: { enum: [...STEP_NAMES] },
    at: time,
    attempt: { type: "integer", minimum: 1, maximum: MAX_ATTEMPTS },
    note: str,
  },
};

export const TASK_SCHEMA = {
  type: "object",
  required: ["id", "issue", "tier", "step", "stepName", "attempt", "status", "branch", "history"],
  additionalProperties: false,
  properties: {
    id: { type: "string", minLength: 1 },
    issue: {
      type: "object",
      required: ["key", "rule", "file"],
      properties: {
        key: { type: "string", minLength: 1 },
        rule: str,
        file: { type: "string", minLength: 1 },
        line: { type: ["integer", "null"] },
        message: str,
      },
    },
    tier: { enum: [...TIERS] },
    step: { type: "integer", minimum: 1, maximum: STEP_NAMES.length },
    stepName: { enum: [...STEP_NAMES] },
    attempt: { type: "integer", minimum: 1, maximum: MAX_ATTEMPTS },
    status: { enum: [...TASK_STATUSES] },
    branch: optStr,
    baseSha: optStr,
    commitSha: optStr,
    pr: { type: ["object", "null"] },
    gate: { type: ["object", "null"] },
    tirion: { type: ["object", "null"] },
    retryInstructions: optStr,
    reason: optStr,
    // Per-attempt fix record: { attempt, startedAt, fixedAt, files, summary }. startedAt without fixedAt
    // means a Tirion run was interrupted, so the clone must be reset before the next run.
    fix: { type: ["object", "null"] },
    pauseCount: { type: "integer", minimum: 0 },
    commentPosted: { type: "boolean" },
    tirionRuns: { type: "integer", minimum: 0 },
    // Set while the task is parked for a Claude-plan limit.
    pausedUntil: optStr,
    // The commit the fork's tests last passed on (pre-commit hook, or an explicit run after a rebase).
    testedSha: optStr,
    // Auto-merge record: { prNumber, mergedAt, headSha }.
    merge: { type: ["object", "null"] },
    mergeAttempts: { type: "integer", minimum: 0 },
    // SonarCloud check after the merge: { status: fixed|still_open, checkedAt, analysisDate }.
    verify: { type: ["object", "null"] },
    // Patrol rebase of a stale PR: { stage, fromSha, toBase, newSha, startedAt, pushedAt }.
    refresh: { type: ["object", "null"] },
    history: { type: "array", items: HISTORY_ENTRY },
    checkpoint: { type: ["object", "null"] },
  },
};

const USAGE_CALL = {
  type: "object",
  required: ["agent", "at", "inputTokens", "outputTokens"],
  properties: {
    agent: str,
    task: optStr,
    at: time,
    model: str,
    inputTokens: { type: "integer", minimum: 0 },
    outputTokens: { type: "integer", minimum: 0 },
  },
};

export const STATE_SCHEMA = {
  type: "object",
  required: ["schemaVersion", "nightId", "startedAt", "phase", "target", "scout", "tasks", "openPrByFile"],
  additionalProperties: false,
  properties: {
    schemaVersion: { enum: [1] },
    nightId: { type: "string", pattern: NIGHT_ID },
    startedAt: time,
    updatedAt: time,
    phase: { enum: [...PHASES] },
    target: {
      type: "object",
      required: ["repo", "sonarProject", "baseBranch"],
      additionalProperties: false,
      properties: {
        repo: { type: "string", pattern: String.raw`^[\w.-]+/[\w.-]+$` },
        sonarProject: { type: "string", minLength: 1 },
        baseBranch: { type: "string", minLength: 1 },
      },
    },
    scout: {
      type: "object",
      required: ["fetched", "queued", "skipped"],
      properties: {
        fetched: { type: "integer", minimum: 0 },
        queued: { type: "integer", minimum: 0 },
        skipped: {
          type: "array",
          items: { type: "object", required: ["issueKey", "reason"], properties: { issueKey: str, reason: str } },
        },
      },
    },
    tasks: { type: "array", items: TASK_SCHEMA },
    openPrByFile: { type: "object", additionalProperties: { type: "integer", minimum: 1 } },
    // Open issues on the base branch when the night started, by type and by severity.
    baseline: {
      type: ["object", "null"],
      properties: {
        at: time,
        total: { type: "integer", minimum: 0 },
        byType: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        bySeverity: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
      },
    },
    usage: { type: "object", required: ["calls"], properties: { calls: { type: "array", items: USAGE_CALL } } },
    windowEnd: time,
    endedAt: time,
    // Open issues on the base branch when the night ended; same shape as baseline.
    endCounts: { type: ["object", "null"] },
    // Counters bumped in the same atomic save as the state change they count.
    metrics: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
    // Patrol timers: { lastScoutAt, lastHeartbeatAt }.
    patrol: { type: "object" },
    // The Claude-plan limit in force: { kind, resetsAt, until, taskId }; null when none.
    claudePause: { type: ["object", "null"] },
    // Every plan limit hit tonight: { kind, at, resetsAt, until, taskId, deferred }.
    claudePauses: { type: "array", items: { type: "object" } },
    // Morning report record: { generatedAt, narrative, files, discordPostedAt }.
    report: { type: ["object", "null"] },
    // A label for a night that was not a normal overnight run, e.g. "Test run"; shown on its dashboard.
    runLabel: optStr,
  },
};

export function validateState(state) {
  return validate(STATE_SCHEMA, state);
}

export function createNightState({ nightId, startedAt, target }) {
  return {
    schemaVersion: 1,
    nightId,
    startedAt,
    updatedAt: startedAt,
    phase: "scouting",
    target: { ...target },
    scout: { fetched: 0, queued: 0, skipped: [] },
    tasks: [],
    openPrByFile: {},
    baseline: null,
    usage: { calls: [] },
    metrics: {},
    patrol: {},
  };
}
