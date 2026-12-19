// GitHub through the gh CLI. Every pull-request command carries --repo <target fork>, every API
// path starts with repos/<target fork>, and the upstream repo is refused outright.
import { redact } from "../redact.mjs";

export class GithubError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = "GithubError";
    this.code = code;
  }
}

const REPO = /^[\w.-]+\/[\w.-]+$/;

export function createGithubClient({ repo, upstream = "sahat/hackathon-starter", token, exec, bin = "gh" }) {
  if (!REPO.test(repo ?? "")) throw new GithubError(`github: repo must be owner/name, got ${JSON.stringify(repo)}`);
  if (repo.toLowerCase() === upstream.toLowerCase()) throw new GithubError(`github: refusing to target upstream ${upstream}`);
  if (typeof exec !== "function") throw new GithubError("github: exec is required");
  const env = token ? { GH_TOKEN: token } : undefined;

  async function gh(args) {
    const res = await exec(bin, args, { env });
    if (res.code !== 0) {
      const detail = redact((res.stderr || res.error || "").trim(), token ? [token] : []);
      throw new GithubError(`gh ${args.slice(0, 2).join(" ")} failed (exit ${res.code}): ${detail}`, { code: res.code });
    }
    return res.stdout;
  }

  function pr(sub, args = []) {
    if (args.includes("--repo") || args.includes("-R")) throw new GithubError("github: --repo is set by the client");
    return gh(["pr", sub, ...args, "--repo", repo]);
  }

  async function api(path, args = []) {
    if (!path.startsWith(`repos/${repo}`)) throw new GithubError(`github: api path must start with repos/${repo}`);
    return JSON.parse(await gh(["api", path, ...args]));
  }

  // Checks the target is a fork of upstream and returns its default branch.
  async function assertTarget({ baseBranch } = {}) {
    const info = await api(`repos/${repo}`);
    if (info.full_name?.toLowerCase() !== repo.toLowerCase()) {
      throw new GithubError(`github: ${repo} resolves to ${info.full_name}`);
    }
    if (!info.fork || info.parent?.full_name?.toLowerCase() !== upstream.toLowerCase()) {
      throw new GithubError(`github: ${repo} is not a fork of ${upstream}`);
    }
    if (info.permissions && info.permissions.push !== true) throw new GithubError(`github: token cannot push to ${repo}`);
    if (baseBranch && info.default_branch !== baseBranch) {
      throw new GithubError(`github: BASE_BRANCH ${baseBranch} differs from default branch ${info.default_branch}`);
    }
    return { defaultBranch: info.default_branch };
  }

  async function findPrForBranch(branch, { state = "all" } = {}) {
    const out = await pr("list", ["--head", branch, "--state", state, "--json", "number,url,isDraft,state,headRefName"]);
    const list = JSON.parse(out || "[]");
    return list.find((p) => p.state === "OPEN") ?? list[0] ?? null;
  }

  // Safe to repeat: an existing open PR for the branch is returned instead of opening a second one.
  async function createDraftPr({ branch, base, title, body }) {
    const existing = await findPrForBranch(branch, { state: "open" });
    if (existing) return { ...existing, created: false };
    const out = await pr("create", ["--draft", "--base", base, "--head", branch, "--title", title, "--body", body]);
    const url = out.trim().split(/\s+/).pop();
    const number = Number(url.split("/").pop());
    if (!Number.isInteger(number)) throw new GithubError(`github: could not read PR number from ${JSON.stringify(out)}`);
    return { number, url, isDraft: true, state: "OPEN", headRefName: branch, created: true };
  }

  async function listOpenPrs() {
    return JSON.parse((await pr("list", ["--state", "open", "--json", "number,url,headRefName,isDraft"])) || "[]");
  }

  const markReady = (number) => pr("ready", [String(number)]);
  const comment = (number, body) => pr("comment", [String(number), "--body", body]);
  // Squash-merges only if the PR head is still the commit that was gated and tested.
  const merge = (number, { headSha } = {}) => {
    if (!/^[0-9a-f]{40}$/.test(headSha ?? "")) throw new GithubError("github: merge needs the full head sha that was gated");
    return pr("merge", [String(number), "--squash", "--delete-branch", "--match-head-commit", headSha]);
  };

  async function viewPr(number) {
    return JSON.parse(await pr("view", [String(number), "--json", "number,state,isDraft,headRefOid,mergeable,baseRefName,url"]));
  }
  const close = (number, body) => pr("close", [String(number), ...(body ? ["--comment", body] : [])]);

  return { repo, assertTarget, findPrForBranch, createDraftPr, listOpenPrs, markReady, comment, merge, viewPr, close, api };
}
