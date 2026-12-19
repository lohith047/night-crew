// Builds evals/scout-dataset.json: 15 real issues from the fork's SonarCloud project (open and closed),
// each with the tier a careful human would give it. Run with network: node scripts/build-scout-dataset.mjs
import { mkdirSync, writeFileSync } from "node:fs";

const PROJECT = "lohith047_hackathon-starter";
const ORG = "lohith047";

// expected tier and the one-line reason behind the label.
const LABELS = {
  AaKJ8Uf4GQfYWVPx4Ozu: ["T1", "Number.parseInt is the same function as parseInt"],
  AaKJ8Ue9GQfYWVPx4Ozq: ["T1", "Number.parseInt is the same function as parseInt"],
  AaKJ8Uf4GQfYWVPx4Ozz: ["T1", "Number.parseInt is the same function as parseInt"],
  AaKJ8UeTGQfYWVPx4Ozh: ["T1", "adding lang to <html> on a static page changes no behaviour"],
  AaKJ8UeqGQfYWVPx4Ozi: ["T1", "adding lang to <html> on a static page changes no behaviour"],
  AaKJ8Uf4GQfYWVPx4Ozx: ["T2", "a floating promise in one file: add a .catch, no design change"],
  AaKJ8UctGQfYWVPx4OzV: ["T3", "log injection fixed by stripping CR/LF from one logged value"],
  AaKJ8UctGQfYWVPx4OzJ: ["T3", "switch one hard-coded URL from http to https"],
  AaKJ8UctGQfYWVPx4OzN: ["needs_human_review", "rewriting a regex must keep its exact matching"],
  AaKJ8UfWGQfYWVPx4Ozt: ["needs_human_review", "rewriting a regex in auth code must keep its exact matching"],
  AaKJ8UfSGQfYWVPx4Ozr: ["needs_human_review", "adding a comparator can change the sort order callers rely on"],
  AaKJ8UctGQfYWVPx4OzR: ["needs_human_review", "open redirect: the allow-list of targets is a product decision"],
  AaKJ8UctGQfYWVPx4OzZ: ["needs_human_review", "SSRF: which hosts may be fetched is a design decision"],
  AaKJ8Uf4GQfYWVPx4Ozy: ["needs_human_review", "reordering middleware in app.js affects every request"],
  AaKJ8UbOGQfYWVPx4OzH: ["needs_human_review", "whether this random value is security-sensitive needs context"],
};

const issues = [];
for (const resolved of ["false", "true"]) {
  const url = `https://sonarcloud.io/api/issues/search?componentKeys=${PROJECT}&organization=${ORG}&resolved=${resolved}&ps=500`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  issues.push(...(await res.json()).issues);
}
const cases = Object.entries(LABELS).map(([key, [expected, why]]) => {
  const i = issues.find((x) => x.key === key);
  if (!i) throw new Error(`issue ${key} not found`);
  return {
    key,
    rule: i.rule,
    component: i.component,
    line: i.line ?? null,
    message: i.message,
    type: i.type,
    severity: i.severity,
    impacts: i.impacts ?? [],
    flows: (i.flows ?? []).map((f) => ({ locations: (f.locations ?? []).map((l) => ({ component: l.component })) })),
    expected,
    why,
  };
});
mkdirSync("evals", { recursive: true });
writeFileSync("evals/scout-dataset.json", `${JSON.stringify({ project: PROJECT, builtAt: new Date().toISOString(), cases }, null, 2)}\n`);
console.log(`wrote evals/scout-dataset.json with ${cases.length} cases`);
