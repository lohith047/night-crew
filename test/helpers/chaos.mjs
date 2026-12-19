// Fakes whose state survives a killed process: every call writes a JSON snapshot to <root>/fakes.json,
// and a new process starts from that snapshot.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE, makeCtx, queueTask } from "./crew.mjs";

const GIT_FIELDS = ["branch", "heads", "changed", "messages", "remote"];

export function snapshotFile(root) {
  return join(root, "fakes.json");
}

function save(root, ctx) {
  const { git, github, tirion } = ctx.clients;
  const snap = {
    git: { ...Object.fromEntries(GIT_FIELDS.map((k) => [k, git[k]])), branches: [...git.branches] },
    github: { prs: github.prs, comments: github.comments, readied: github.readied },
    tirion: { runs: tirion.runs },
  };
  writeFileSync(`${snapshotFile(root)}.tmp`, JSON.stringify(snap));
  renameSync(`${snapshotFile(root)}.tmp`, snapshotFile(root));
}

function persistAfterEachCall(obj, root, ctx) {
  for (const [name, fn] of Object.entries(obj)) {
    if (typeof fn !== "function") continue;
    obj[name] = async (...args) => {
      try {
        return await fn(...args);
      } finally {
        save(root, ctx);
      }
    };
  }
}

// mode: "during-tirion" hangs inside the Tirion run after it edited the file; "after-tirion" hangs at the
// commit, after the fix was recorded; anything else runs normally. `marker` is written just before hanging.
export function chaosCtx(root, { mode = "none", marker } = {}) {
  const { ctx } = makeCtx({ root });
  if (existsSync(snapshotFile(root))) {
    const snap = JSON.parse(readFileSync(snapshotFile(root), "utf8"));
    Object.assign(ctx.clients.git, snap.git, { branches: new Set(snap.git.branches) });
    Object.assign(ctx.clients.github, snap.github);
    ctx.clients.tirion.runs = snap.tirion.runs;
  }
  if (!ctx.store.load().tasks.length) queueTask(ctx);
  const hang = () => {
    save(root, ctx);
    writeFileSync(marker, "x");
    setInterval(() => {}, 1000);
    return new Promise(() => {});
  };
  const { git, tirion } = ctx.clients;
  const realRun = tirion.run;
  tirion.run = async (files) => {
    if (mode === "during-tirion") {
      tirion.runs += 1;
      git.changed = [FILE];
      return hang();
    }
    return realRun(files);
  };
  const realCommit = git.commit;
  git.commit = async (args) => (mode === "after-tirion" ? hang() : realCommit(args));
  persistAfterEachCall(git, root, ctx);
  persistAfterEachCall(ctx.clients.github, root, ctx);
  persistAfterEachCall(tirion, root, ctx);
  return ctx;
}
