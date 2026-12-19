// Child process for the chaos test: runs one task and hangs where told, waiting to be killed.
import { runTask } from "../../src/crew/workflow.mjs";
import { chaosCtx } from "./chaos.mjs";

const [root, mode, marker] = process.argv.slice(2);
await runTask(chaosCtx(root, { mode, marker }), "AZ1");
