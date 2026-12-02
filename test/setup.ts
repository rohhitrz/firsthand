import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Keeps test runs out of the real runs/ and feedback/ folders. */
const dir = mkdtempSync(join(tmpdir(), "firsthand-test-"));
process.env.FIRSTHAND_RUNS_DIR = join(dir, "runs");
process.env.FIRSTHAND_FEEDBACK_DIR = join(dir, "feedback");
process.env.FIRSTHAND_STATE_DIR = join(dir, "state");
