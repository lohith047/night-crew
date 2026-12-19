// git, confined to the target clone under work/. Never force-pushes and never skips hooks.
import { resolve } from "node:path";
import { isInside } from "../config.mjs";

export class GitError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = "GitError";
    this.code = code;
  }
}

const FORBIDDEN_ARGS = new Set(["--no-verify", "-n", "--force", "-f", "--force-with-lease", "--mirror", "--delete"]);
const BRANCH = /^[\w./-]+$/;

// gh supplies credentials from GH_TOKEN, so the token never lands in git config or a remote URL.
const CREDENTIAL_ARGS = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

export function createGitClient({ cloneDir, workRoot = resolve("work"), exec, token, bin = "git" }) {
  const dir = resolve(cloneDir ?? "");
  if (!isInside(workRoot, dir)) throw new GitError(`git: clone ${dir} must be inside ${resolve(workRoot)}`);
  if (typeof exec !== "function") throw new GitError("git: exec is required");
  const env = token ? { GH_TOKEN: token } : undefined;

  async function git(args, { allowFail = false, auth = false, lease = false } = {}) {
    for (const arg of args) {
      const leaseArg = lease && arg.startsWith("--force-with-lease=refs/heads/night-crew/");
      if (FORBIDDEN_ARGS.has(arg) || (arg.startsWith("--force") && !leaseArg) || arg === "--no-verify") {
        throw new GitError(`git: ${arg} is not allowed`);
      }
    }
    const full = [...(auth ? CREDENTIAL_ARGS : []), "-C", dir, ...args];
    const res = await exec(bin, full, { env });
    if (res.code !== 0 && !allowFail) {
      throw new GitError(`git ${args[0]} failed (exit ${res.code}): ${(res.stderr || res.error || "").trim()}`, { code: res.code });
    }
    return res;
  }

  const out = async (args, opts) => (await git(args, opts)).stdout.trim();
  const checkBranch = (branch) => {
    if (!BRANCH.test(branch) || branch.startsWith("-")) throw new GitError(`git: invalid branch name ${branch}`);
  };

  async function fetch(branch) {
    await git(["fetch", "origin", ...(branch ? [branch] : [])], { auth: true });
  }

  const headSha = (ref = "HEAD") => out(["rev-parse", ref]);
  const currentBranch = () => out(["rev-parse", "--abbrev-ref", "HEAD"]);

  async function branchExists(branch) {
    checkBranch(branch);
    return (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true })).code === 0;
  }

  async function remoteBranchSha(branch) {
    checkBranch(branch);
    const line = await out(["ls-remote", "--heads", "origin", branch], { auth: true });
    return line ? line.split(/\s+/)[0] : null;
  }

  // Safe to repeat: checks out the branch if it exists, otherwise creates it from `from`.
  async function checkoutBranch(branch, from) {
    checkBranch(branch);
    if (await branchExists(branch)) {
      await git(["checkout", branch]);
      return { created: false };
    }
    await git(["checkout", "-b", branch, from]);
    return { created: true };
  }

  // Throws away uncommitted changes in the target clone only; used before re-running a fix.
  async function resetHard(ref = "HEAD") {
    await git(["reset", "--hard", ref]);
    await git(["clean", "-fd"]);
  }

  async function changedFiles() {
    const status = await git(["status", "--porcelain", "--untracked-files=all"]);
    return status.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => l.slice(3).trim().replace(/^"|"$/g, ""))
      .map((p) => (p.includes(" -> ") ? p.split(" -> ")[1] : p));
  }

  const diffNames = async (base, head = "HEAD") =>
    (await out(["diff", "--name-only", `${base}...${head}`])).split("\n").filter(Boolean);

  const lastCommitMessage = () => out(["log", "-1", "--format=%B"]);

  // Hooks run (no --no-verify). Returns the new commit sha.
  async function commit({ message, files }) {
    if (!files?.length) throw new GitError("git: commit needs at least one file");
    await git(["add", "--", ...files]);
    await git(["commit", "-m", message]);
    return headSha();
  }

  async function push(branch) {
    checkBranch(branch);
    await git(["push", "origin", `${branch}:refs/heads/${branch}`], { auth: true });
  }

  // True when `ancestor` is already contained in `ref`.
  async function isAncestor(ancestor, ref = "HEAD") {
    return (await git(["merge-base", "--is-ancestor", ancestor, ref], { allowFail: true })).code === 0;
  }

  // Rebases the checked-out branch onto `onto`. A conflict is aborted and reported, never left behind.
  async function rebase(onto) {
    const res = await git(["rebase", onto], { allowFail: true });
    if (res.code === 0) return { ok: true };
    await git(["rebase", "--abort"], { allowFail: true });
    return { ok: false, conflict: true, detail: (res.stdout + res.stderr).trim().slice(-400) };
  }

  // Updates a rebased Night Crew branch on the fork. Only night-crew/* branches, and only when the fork
  // still has the commit we rebased from (--force-with-lease), so nobody else's work is overwritten.
  async function pushRebased(branch, expectedRemoteSha) {
    checkBranch(branch);
    if (!branch.startsWith("night-crew/")) throw new GitError(`git: refusing to rewrite ${branch}`);
    if (!/^[0-9a-f]{7,40}$/.test(expectedRemoteSha ?? "")) throw new GitError("git: pushRebased needs the expected remote sha");
    await git(["push", `--force-with-lease=refs/heads/${branch}:${expectedRemoteSha}`, "origin", `${branch}:refs/heads/${branch}`], { auth: true, lease: true });
  }

  return { dir, isAncestor, rebase, pushRebased, fetch, headSha, currentBranch, branchExists, remoteBranchSha, checkoutBranch, resetHard, changedFiles, diffNames, lastCommitMessage, commit, push };
}
