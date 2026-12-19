import { test } from "node:test";
import assert from "node:assert/strict";
import { createSonarClient, SonarApiError } from "../src/clients/sonar.mjs";
import { fakeFetch } from "./helpers/fakes.mjs";

const projectKey = "lohith047_hackathon-starter";

// Response shapes copied from the live API (2026-12-18), trimmed.
const prList = {
  pullRequests: [
    { key: "1", branch: "night-crew/x", base: "master", analysisDate: "2026-12-18T17:12:02+0000", status: { qualityGateStatus: "OK" }, commit: { sha: "c44c86d" } },
    { key: "2", branch: "night-crew/y", base: "master" },
  ],
};
const gateOk = {
  projectStatus: {
    status: "OK",
    conditions: [{ status: "OK", metricKey: "new_security_rating", comparator: "GT", errorThreshold: "1", actualValue: "1" }],
  },
};
const gateRed = {
  projectStatus: {
    status: "ERROR",
    conditions: [
      { status: "ERROR", metricKey: "new_reliability_rating", comparator: "GT", errorThreshold: "1", actualValue: "3" },
      { status: "OK", metricKey: "new_security_rating", comparator: "GT", errorThreshold: "1", actualValue: "1" },
    ],
  },
};

test("searchIssues sends the verified parameters and the bearer token", async () => {
  const fetch = fakeFetch({ "/api/issues/search": () => ({ body: { total: 0, issues: [] } }) });
  const sonar = createSonarClient({ token: "tok123456", org: "lohith047", projectKey, fetch });
  await sonar.searchIssues({ page: 2, pageSize: 50, impactSoftwareQualities: "MAINTAINABILITY" });
  const { url, init } = fetch.calls[0];
  assert.equal(url.origin, "https://sonarcloud.io");
  assert.equal(url.searchParams.get("componentKeys"), projectKey);
  assert.equal(url.searchParams.get("organization"), "lohith047");
  assert.equal(url.searchParams.get("resolved"), "false");
  assert.equal(url.searchParams.get("p"), "2");
  assert.equal(url.searchParams.get("ps"), "50");
  assert.equal(url.searchParams.get("impactSoftwareQualities"), "MAINTAINABILITY");
  assert.equal(init.headers.authorization, "Bearer tok123456");
});

test("listOpenIssues pages until total", async () => {
  const pages = { 1: ["a", "b"], 2: ["c"] };
  const fetch = fakeFetch({
    "/api/issues/search": (u) => ({ body: { paging: { total: 3 }, issues: (pages[u.searchParams.get("p")] ?? []).map((key) => ({ key })) } }),
  });
  const sonar = createSonarClient({ projectKey, fetch });
  const issues = await sonar.listOpenIssues();
  assert.deepEqual(issues.map((i) => i.key), ["a", "b", "c"]);
  assert.equal(fetch.calls.length, 2);
  assert.equal(fetch.calls[0].init.headers.authorization, undefined);
});

test("listOpenIssues stops on an empty page", async () => {
  const fetch = fakeFetch({ "/api/issues/search": () => ({ body: { paging: { total: 99 }, issues: [] } }) });
  assert.deepEqual(await createSonarClient({ projectKey, fetch }).listOpenIssues(), []);
});

test("pullRequestAnalysis reads analysis, gate and commit", async () => {
  const fetch = fakeFetch({ "/api/project_pull_requests/list": () => ({ body: prList }) });
  const sonar = createSonarClient({ projectKey, fetch });
  assert.deepEqual(await sonar.pullRequestAnalysis(1), {
    analyzed: true,
    analysisDate: "2026-12-18T17:12:02+0000",
    commitSha: "c44c86d",
    qualityGateStatus: "OK",
  });
  assert.deepEqual(await sonar.pullRequestAnalysis(2), { analyzed: false });
  assert.deepEqual(await sonar.pullRequestAnalysis(9), { analyzed: false });
  assert.deepEqual(await sonar.pullRequestAnalysis(1, { expectedSha: "newsha" }), { analyzed: false, staleSha: "c44c86d" });
  assert.equal(fetch.calls[0].url.searchParams.get("project"), projectKey);
});

test("qualityGate passes the PR and summarises conditions", async () => {
  const fetch = fakeFetch({
    "/api/qualitygates/project_status": (u) => ({ body: u.searchParams.get("pullRequest") === "1" ? gateOk : gateRed }),
  });
  const sonar = createSonarClient({ projectKey, fetch });
  const ok = await sonar.qualityGate({ pullRequest: 1 });
  assert.equal(ok.passed, true);
  assert.equal(ok.failing.length, 0);
  const red = await sonar.qualityGate({ pullRequest: 2 });
  assert.equal(red.status, "ERROR");
  assert.equal(red.passed, false);
  assert.deepEqual(red.failing, [{ metric: "new_reliability_rating", status: "ERROR", actual: "3", threshold: "1", comparator: "GT" }]);
  assert.equal(fetch.calls[0].url.searchParams.get("projectKey"), projectKey);
});

test("qualityGate with no status reports NONE", async () => {
  const fetch = fakeFetch({ "/api/qualitygates/project_status": () => ({ body: {} }) });
  const gate = await createSonarClient({ projectKey, fetch }).qualityGate();
  assert.equal(gate.status, "NONE");
  assert.equal(gate.passed, false);
});

test("HTTP errors are typed; 429 and 5xx are retryable", async () => {
  for (const [status, retryable] of [[429, true], [503, true], [401, false]]) {
    const fetch = fakeFetch({ "/api/project_pull_requests/list": () => ({ status }) });
    await assert.rejects(createSonarClient({ projectKey, fetch }).listPullRequests(), (err) => err instanceof SonarApiError && err.status === status && err.retryable === retryable);
  }
  const fetch = fakeFetch({ "/api/project_pull_requests/list": () => ({ throws: new Error("ECONNRESET") }) });
  await assert.rejects(createSonarClient({ projectKey, fetch }).listPullRequests(), (err) => err.retryable === true && /network error/.test(err.message));
});

test("issue by key and branch analysis use the live-verified endpoints", async () => {
  const fetch = fakeFetch({
    "/api/issues/search": (u) => ({ body: { issues: u.searchParams.get("issues") === "K1" ? [{ key: "K1", status: "CLOSED", resolution: "FIXED" }] : [] } }),
    "/api/project_branches/list": () => ({ body: { branches: [{ name: "master", isMain: true, analysisDate: "2026-12-18T16:16:28+0000", commit: { sha: "45829bb" } }, { name: "x" }] } }),
  });
  const sonar = createSonarClient({ org: "lohith047", projectKey, fetch });
  assert.equal((await sonar.issue("K1")).status, "CLOSED");
  assert.equal(await sonar.issue("K2"), null);
  assert.equal(fetch.calls[0].url.searchParams.get("organization"), "lohith047");
  assert.deepEqual(await sonar.branchAnalysis("master"), { analysisDate: "2026-12-18T16:16:28+0000", commitSha: "45829bb" });
  assert.equal(await sonar.branchAnalysis("x"), null);
  assert.equal(await sonar.branchAnalysis("nope"), null);
});

test("requires a project key", () => {
  assert.throws(() => createSonarClient({}), /projectKey/);
});
