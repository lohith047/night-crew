// A real worker process for the supervisor chaos test: takes the worker lock (cleaning up after a
// killed predecessor), then runs task AZ1 against fakes that persist to disk. Its first life hangs
// inside the Tirion run, where the supervisor's chaos kill lands; later lives run normally.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorkerLock } from "../../src/crew/lock.mjs";
import { runTask } from "../../src/crew/workflow.mjs";
import { chaosCtx } from "./chaos.mjs";

const [root, marker] = process.argv.slice(2);
const livesFile = join(root, "lives.txt");
const life = (existsSync(livesFile) ? Number(readFileSync(livesFile, "utf8")) : 0) + 1;
writeFileSync(livesFile, String(life));

const ctx = chaosCtx(root, { mode: life === 1 ? "during-tirion" : "none", marker });
const lock = createWorkerLock({
  file: join(root, "runs", "state", "worker.lock"),
  cloneDir: join(root, "clone"),
  log: (event, msg) => ctx.logger.log({ agent: "crew", event, msg }),
});
const taken = await lock.acquire();
if (!taken.acquired) process.exit(3);
if (taken.stale) ctx.logger.log({ agent: "crew", event: "RESUMED", msg: `worker life ${life} after a stale lock` });
await runTask(ctx, "AZ1");
lock.release();
process.exit(0);
