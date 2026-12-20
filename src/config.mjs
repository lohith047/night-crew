// Loads and checks configuration from the environment (.env is loaded by the caller with
// process.loadEnvFile). Throws ConfigError listing every problem at once.
import { isAbsolute, relative, resolve } from "node:path";

export const DEFAULT_UPSTREAM = "sahat/hackathon-starter";
const REPO = /^[\w.-]+\/[\w.-]+$/;
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const VALID_TIERS = new Set(["T1", "T2", "T3"]);

export class ConfigError extends Error {
  constructor(errors) {
    super(`invalid configuration:\n  ${errors.join("\n  ")}`);
    this.name = "ConfigError";
    this.errors = errors;
  }
}

export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function parseAutoMergeTiers(value, errors = []) {
  const raw = (value ?? "").trim();
  if (raw === "") return ["T1"];
  if (raw.toLowerCase() === "none") return [];
  const tiers = raw.split(",").map((t) => t.trim().toUpperCase()).filter(Boolean);
  for (const t of tiers) {
    if (!VALID_TIERS.has(t)) errors.push(`AUTO_MERGE_TIERS: unknown tier ${t}`);
    // Only maintainability fixes are ever merged unattended; T2/T3 always wait for a human.
    else if (t !== "T1") errors.push(`AUTO_MERGE_TIERS: ${t} can never auto-merge (only T1 or none)`);
  }
  return [...new Set(tiers)];
}

function withTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

function stripTrailingSlashes(url) {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

function positiveInt(value, fallback, name, errors) {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    errors.push(`${name}: expected a positive integer`);
    return fallback;
  }
  return n;
}

export function loadConfig(env = process.env, { root = process.cwd() } = {}) {
  const errors = [];
  const get = (name) => (env[name] ?? "").trim();
  const need = (name) => {
    const v = get(name);
    if (!v) errors.push(`${name}: required`);
    return v;
  };

  const targetRepo = need("TARGET_REPO");
  const upstreamRepo = get("UPSTREAM_REPO") || DEFAULT_UPSTREAM;
  if (targetRepo && !REPO.test(targetRepo)) errors.push("TARGET_REPO: expected owner/name");
  if (targetRepo && targetRepo.toLowerCase() === upstreamRepo.toLowerCase()) {
    errors.push(`TARGET_REPO: must not be the upstream ${upstreamRepo}`);
  }

  const workRoot = resolve(root, "work");
  const cloneDir = resolve(root, get("TARGET_CLONE_DIR") || "work/hackathon-starter");
  if (!isInside(workRoot, cloneDir)) errors.push("TARGET_CLONE_DIR: must be inside work/");

  const nightWindowEnd = need("NIGHT_WINDOW_END");
  if (nightWindowEnd && !HH_MM.test(nightWindowEnd)) errors.push("NIGHT_WINDOW_END: expected HH:MM (24h)");
  // Only `tick` reads it: a due night starts only inside [NIGHT_WINDOW_START, NIGHT_WINDOW_END).
  const nightWindowStart = get("NIGHT_WINDOW_START") || "23:00";
  if (!HH_MM.test(nightWindowStart)) errors.push("NIGHT_WINDOW_START: expected HH:MM (24h)");

  const config = {
    github: { token: need("GH_TOKEN"), targetRepo, upstreamRepo, baseBranch: need("BASE_BRANCH") },
    git: { workRoot, cloneDir },
    sonar: {
      hostUrl: stripTrailingSlashes(get("SONAR_HOST_URL") || "https://sonarcloud.io"),
      token: get("SONAR_TOKEN"),
      org: need("SONAR_ORG"),
      projectKey: need("SONAR_PROJECT_KEY"),
    },
    nightWindowEnd,
    nightWindowStart,
    autoMergeTiers: parseAutoMergeTiers(env.AUTO_MERGE_TIERS, errors),
    tirion: {
      bin: get("TIRION_BIN") || "tirion",
      model: get("TIRION_MODEL") || "claude-sonnet-5-5",
      timeoutSeconds: positiveInt(get("TIRION_TIMEOUT_SECONDS"), 900, "TIRION_TIMEOUT_SECONDS", errors),
    },
    omega: { provider: get("OMEGA_MODEL_PROVIDER") || "anthropic", model: get("OMEGA_MODEL") || "claude-haiku-5-5" },
    discord: { webhookUrl: get("DISCORD_WEBHOOK_URL") },
    // Where docs/ is published (GitHub Pages); the Discord embed links to <base>nights/<night>.html.
    dashboard: { baseUrl: withTrailingSlash(get("DASHBOARD_BASE_URL") || "https://lohith047.github.io/night-crew/") },
    chaos: {
      enabled: get("CHAOS").toLowerCase() === "on",
      minMinutes: positiveInt(get("CHAOS_MIN_MINUTES"), 45, "CHAOS_MIN_MINUTES", errors),
      maxMinutes: positiveInt(get("CHAOS_MAX_MINUTES"), 90, "CHAOS_MAX_MINUTES", errors),
    },
  };
  if (config.chaos.minMinutes > config.chaos.maxMinutes) errors.push("CHAOS_MIN_MINUTES: must not exceed CHAOS_MAX_MINUTES");
  if (errors.length) throw new ConfigError(errors);
  return config;
}

// Next Date at which the HH:MM night window closes, after `now`.
export function windowEndAfter(hhmm, now = new Date()) {
  const [h, m] = hhmm.split(":").map(Number);
  const end = new Date(now);
  end.setHours(h, m, 0, 0);
  if (end <= now) end.setDate(end.getDate() + 1);
  return end;
}
