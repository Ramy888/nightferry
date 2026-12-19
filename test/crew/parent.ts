import { runTirion } from "../../src/crew/tirion.ts";

// Run by the tests as a separate process that they kill in the middle of a Tirion run.
const [command = "", worktree = "", dir = "", sessionId = ""] = process.argv.slice(2);
const result = await runTirion({
  worktree,
  dir,
  sessionId,
  prompt: "Rewrite the migration.",
  timeoutSeconds: 600,
  maxModelRequests: 40,
  command,
});
console.log(JSON.stringify(result));
