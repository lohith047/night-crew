// Plain-language names for the SonarQube rules the report shows, so people read "app.js:42 ·
// parseInt → Number.parseInt" instead of a rule key and an issue key. `topic` groups issues into one
// morning action; topics have a label and an optional hint about the risk.
export const RULES = Object.freeze({
  "javascript:S7773": { short: "parseInt → Number.parseInt", topic: "number-globals" },
  "Web:S5254": { short: "add lang to <html>", topic: "html-lang" },
  "jssecurity:S5144": { short: "server-side request forgery", topic: "url-validation" },
  "jssecurity:S8476": { short: "client-side request forgery", topic: "url-validation" },
  "jssecurity:S5146": { short: "open redirect", topic: "redirect" },
  "jssecurity:S5145": { short: "log injection", topic: "log-injection" },
  "jssecurity:S8690": { short: "confidential data in GET parameters", topic: "query-string" },
  "javascript:S5332": { short: "clear-text http:// URL", topic: "clear-text" },
  "javascript:S2245": { short: "Math.random in a security context", topic: "random" },
  "javascript:S5693": { short: "unlimited request body size", topic: "request-size" },
  "javascript:S8441": { short: "session cookies on static files", topic: "cookies" },
  "javascript:S4036": { short: "command found through PATH", topic: "path-lookup" },
  "javascript:S9383": { short: "unhandled promise", topic: "unhandled-promise" },
  "javascript:S2871": { short: "sort() without a compare function", topic: "sort-order" },
  "javascript:S8786": { short: "regex with slow backtracking", topic: "slow-regex" },
  "githubactions:S8543": { short: "unpinned JavaScript dependencies", topic: "ci" },
  "githubactions:S6505": { short: "package install scripts allowed", topic: "ci" },
  "githubactions:S7631": { short: "forked code in a privileged workflow", topic: "ci" },
  "githubactions:S8232": { short: "unverified GitHub context values", topic: "ci" },
  "githubactions:S8233": { short: "write permissions above job level", topic: "ci" },
});

export const TOPICS = Object.freeze({
  "url-validation": { label: "URL-validation", hint: "SSRF risk" },
  redirect: { label: "redirect", hint: "open-redirect risk" },
  "log-injection": { label: "log-injection" },
  "query-string": { label: "query-string data", hint: "changes the API" },
  "clear-text": { label: "clear-text HTTP", hint: "https may break endpoints" },
  random: { label: "random-number", hint: "depends on how the value is used" },
  "request-size": { label: "request-size" },
  cookies: { label: "cookie" },
  "path-lookup": { label: "PATH-lookup" },
  "unhandled-promise": { label: "unhandled-promise" },
  "sort-order": { label: "sort-order", hint: "may change what callers see" },
  "slow-regex": { label: "slow-regex", hint: "must keep exact matching" },
  "number-globals": { label: "Number-method" },
  "html-lang": { label: "html-lang" },
  ci: { label: "CI-workflow", hint: "Night Crew never edits .github/", special: true },
  tests: { label: "test-code", hint: "Night Crew never edits tests", special: true },
});

// Two separate, explicitly grouped checks: a test directory anywhere in the path, or a test file name.
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|e2e[\w-]*|fixtures)\//i;
const TEST_FILE = /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/i;
export const isTestPath = (file) => TEST_DIR.test(file) || TEST_FILE.test(file);

// "parseInt → Number.parseInt", else the Sonar message shortened, else the rule key.
export function ruleShort(rule, message) {
  if (RULES[rule]) return RULES[rule].short;
  const m = String(message ?? "").replace(/`/g, "").replace(/\s+/g, " ").trim();
  if (m) return m.length > 48 ? `${m.slice(0, 47).trimEnd()}…` : m.replace(/\.$/, "");
  return rule ?? "SonarQube issue";
}

// "app.js:42 · parseInt → Number.parseInt"
export function issueLabel({ file, line, rule, message }) {
  const where = file ? `${file}${line ? `:${line}` : ""}` : null;
  return [where, ruleShort(rule, message)].filter(Boolean).join(" · ");
}

export function topicOf({ file, rule }) {
  if (file?.startsWith(".github/")) return "ci";
  if (file && isTestPath(file)) return "tests";
  return RULES[rule]?.topic ?? `rule:${rule ?? "unknown"}`;
}

export function topicInfo(topic, sample) {
  return TOPICS[topic] ?? { label: ruleShort(sample?.rule, sample?.message) };
}
