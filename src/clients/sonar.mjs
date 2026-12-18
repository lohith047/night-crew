// SonarQube Cloud Web API client. Endpoint paths were checked against the live API on 2026-12-18:
//   GET /api/issues/search                 (open issues, paged by p/ps; works anonymously on public projects)
//   GET /api/project_pull_requests/list    (PR analyses with analysisDate, commit.sha, status.qualityGateStatus)
//   GET /api/qualitygates/project_status   (gate status and conditions, with &pullRequest=<n>)
// /api/ce/component and /api/ce/activity answer 401 without a token, so this client does not need them.

export class SonarApiError extends Error {
  constructor(message, { status, retryable = false } = {}) {
    super(message);
    this.name = "SonarApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

const MAX_PAGE_SIZE = 500;
// SonarCloud refuses to page past 10,000 results.
const MAX_RESULTS = 10_000;

export function createSonarClient({ hostUrl = "https://sonarcloud.io", token, org, projectKey, fetch = globalThis.fetch }) {
  if (!projectKey) throw new Error("sonar: projectKey is required");

  async function get(path, params) {
    const url = new URL(path, hostUrl);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(url, { headers });
    } catch (err) {
      throw new SonarApiError(`sonar ${path}: network error: ${err.message}`, { retryable: true });
    }
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      throw new SonarApiError(`sonar ${path}: HTTP ${res.status}`, { status: res.status, retryable });
    }
    return res.json();
  }

  async function searchIssues({ page = 1, pageSize = 100, ...filters } = {}) {
    return get("/api/issues/search", {
      componentKeys: projectKey,
      organization: org,
      resolved: "false",
      p: page,
      ps: Math.min(pageSize, MAX_PAGE_SIZE),
      ...filters,
    });
  }

  async function listOpenIssues(filters = {}) {
    const issues = [];
    for (let page = 1; ; page += 1) {
      const body = await searchIssues({ ...filters, page, pageSize: MAX_PAGE_SIZE });
      issues.push(...(body.issues ?? []));
      const total = body.paging?.total ?? body.total ?? issues.length;
      if (issues.length >= Math.min(total, MAX_RESULTS) || (body.issues ?? []).length === 0) return issues;
    }
  }

  async function listPullRequests() {
    const body = await get("/api/project_pull_requests/list", { project: projectKey });
    return body.pullRequests ?? [];
  }

  // Analysis state of one PR. With expectedSha, an analysis of an older commit counts as not done.
  async function pullRequestAnalysis(prNumber, { expectedSha } = {}) {
    const pr = (await listPullRequests()).find((p) => String(p.key) === String(prNumber));
    if (!pr?.analysisDate) return { analyzed: false };
    const commitSha = pr.commit?.sha ?? null;
    if (expectedSha && commitSha && commitSha !== expectedSha) return { analyzed: false, staleSha: commitSha };
    return { analyzed: true, analysisDate: pr.analysisDate, commitSha, qualityGateStatus: pr.status?.qualityGateStatus ?? null };
  }

  async function qualityGate({ pullRequest } = {}) {
    const body = await get("/api/qualitygates/project_status", { projectKey, pullRequest });
    const status = body.projectStatus?.status ?? "NONE";
    const conditions = (body.projectStatus?.conditions ?? []).map((c) => ({
      metric: c.metricKey,
      status: c.status,
      actual: c.actualValue ?? null,
      threshold: c.errorThreshold ?? null,
      comparator: c.comparator ?? null,
    }));
    return { status, passed: status === "OK", conditions, failing: conditions.filter((c) => c.status === "ERROR") };
  }

  return { searchIssues, listOpenIssues, listPullRequests, pullRequestAnalysis, qualityGate };
}
