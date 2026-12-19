import { runCommand } from "../../src/judge/main.ts";

// The command as a process of its own, with short waits and databases named for the tests.
await runCommand({ baselineMs: 200, overlapMs: 300, prefix: "nf_test_judge_c_" });
