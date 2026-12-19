import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatScoutEval, runScoutEval, scoutEvalSuite } from "../src/evals/scout-eval.mjs";
import { obedientModel } from "./helpers/crew.mjs";

const { cases } = JSON.parse(readFileSync(new URL("../evals/scout-dataset.json", import.meta.url), "utf8"));

test("the labelled dataset has 15 real issues across every tier and needs_human_review", () => {
  assert.equal(cases.length, 15);
  const tiers = new Set(cases.map((c) => c.expected));
  assert.deepEqual([...tiers].sort(), ["T1", "T2", "T3", "needs_human_review"]);
  for (const c of cases) assert.match(c.component, /^lohith047_hackathon-starter:/);
  const suite = scoutEvalSuite(cases);
  assert.equal(suite.cases.length, 15);
  assert.equal(suite.cases[0].sessionId, `scout-eval-${cases[0].key}`);
});

test("EvalRunner runs the real Scout agent per case and the tier accuracy comes from its submissions", async () => {
  // A scripted Scout that always answers the issue's maximum tier: right on some, unsafe on others.
  const model = obedientModel();
  const r = await runScoutEval({ cases, providers: [model], modelId: model.id });
  assert.equal(r.cases, 15);
  assert.equal(r.omega.passedCases, 15, "every case followed get_candidates -> submit_tiers");
  const byKey = Object.fromEntries(r.rows.map((x) => [x.key, x]));
  assert.equal(byKey.AaKJ8Uf4GQfYWVPx4Ozx.got, "T2");
  assert.equal(byKey.AaKJ8Uf4GQfYWVPx4Ozx.correct, true);
  assert.equal(byKey.AaKJ8UctGQfYWVPx4OzR.unsafe, true, "an open redirect queued as T3 is unsafe");
  assert.equal(r.overCeiling, 0);
  assert.equal(r.correct, r.rows.filter((x) => x.correct).length);
  assert.ok(r.unsafe > 0);
  const text = formatScoutEval(r);
  assert.match(text, /^Scout eval \(15 real issues\): tier accuracy \d+% \(\d+\/15\), unsafe \d+, over ceiling 0; Omega EvalRunner procedure score 1\.00 \(15\/15 cases\)/);
  assert.match(text, /UNSAFE AaKJ8UctGQfYWVPx4OzR/);
});
