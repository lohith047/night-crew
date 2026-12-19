import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { ConfigError, isInside, loadConfig, parseAutoMergeTiers, windowEndAfter } from "../src/config.mjs";

const root = resolve("/tmp/nc");
const base = {
  GH_TOKEN: "x".repeat(10),
  TARGET_REPO: "lohith047/hackathon-starter",
  BASE_BRANCH: "master",
  SONAR_ORG: "lohith047",
  SONAR_PROJECT_KEY: "lohith047_hackathon-starter",
  NIGHT_WINDOW_END: "06:30",
};

test("loads a valid config with defaults", () => {
  const c = loadConfig(base, { root });
  assert.equal(c.github.targetRepo, "lohith047/hackathon-starter");
  assert.equal(c.github.upstreamRepo, "sahat/hackathon-starter");
  assert.equal(c.github.baseBranch, "master");
  assert.equal(c.sonar.hostUrl, "https://sonarcloud.io");
  assert.equal(c.git.cloneDir, resolve(root, "work/hackathon-starter"));
  assert.deepEqual(c.autoMergeTiers, ["T1"]);
  assert.equal(c.tirion.model, "claude-sonnet-5-5");
  assert.equal(c.tirion.timeoutSeconds, 900);
  assert.equal(loadConfig({ ...base, SONAR_HOST_URL: "https://sonar.example//" }, { root }).sonar.hostUrl, "https://sonar.example");
});

test("refuses the upstream repo, case-insensitively", () => {
  assert.throws(() => loadConfig({ ...base, TARGET_REPO: "Sahat/Hackathon-Starter" }, { root }), /must not be the upstream/);
});

test("collects every problem at once", () => {
  let err;
  try {
    loadConfig({ TARGET_REPO: "bad", NIGHT_WINDOW_END: "25:00", TARGET_CLONE_DIR: "../elsewhere", AUTO_MERGE_TIERS: "T1,T7", TIRION_TIMEOUT_SECONDS: "-1" }, { root });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ConfigError);
  const text = err.errors.join("\n");
  for (const f of ["GH_TOKEN: required", "TARGET_REPO: expected owner/name", "NIGHT_WINDOW_END: expected HH:MM", "TARGET_CLONE_DIR: must be inside work/", "unknown tier T7", "TIRION_TIMEOUT_SECONDS"]) {
    assert.ok(text.includes(f), `missing ${f}`);
  }
});

test("parseAutoMergeTiers handles empty, none and lists", () => {
  assert.deepEqual(parseAutoMergeTiers(""), ["T1"]);
  assert.deepEqual(parseAutoMergeTiers("none"), []);
  assert.deepEqual(parseAutoMergeTiers("t1,T1"), ["T1"]);
  const errors = [];
  parseAutoMergeTiers("T1,T2,T3", errors);
  assert.deepEqual(errors, ["AUTO_MERGE_TIERS: T2 can never auto-merge (only T1 or none)", "AUTO_MERGE_TIERS: T3 can never auto-merge (only T1 or none)"]);
});

test("chaos settings default to off, 45-90 minutes", () => {
  assert.deepEqual(loadConfig(base, { root }).chaos, { enabled: false, minMinutes: 45, maxMinutes: 90 });
  assert.throws(() => loadConfig({ ...base, CHAOS: "on", CHAOS_MIN_MINUTES: "20", CHAOS_MAX_MINUTES: "10" }, { root }), /CHAOS_MIN_MINUTES: must not exceed/);
});

test("isInside", () => {
  assert.equal(isInside("/a/work", "/a/work/x"), true);
  assert.equal(isInside("/a/work", "/a/work"), false);
  assert.equal(isInside("/a/work", "/a/other"), false);
});

test("windowEndAfter returns the next occurrence", () => {
  const evening = new Date(2026, 11, 18, 23, 0);
  assert.deepEqual(windowEndAfter("06:30", evening), new Date(2026, 11, 19, 6, 30));
  const night = new Date(2026, 11, 19, 2, 0);
  assert.deepEqual(windowEndAfter("06:30", night), new Date(2026, 11, 19, 6, 30));
});
