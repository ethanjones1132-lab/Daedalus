import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.JARVIS_TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), "jarvis-bun-test-"));
