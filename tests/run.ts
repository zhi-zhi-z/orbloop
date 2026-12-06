// Test entry point: `npm test` → tsx tests/run.ts
import "./compressor.test.js";
import "./version.test.js";
import "./task-tree.test.js";
import "./task-registry.test.js";
import "./assembler.test.js";
import { run } from "./harness.js";

await run();
