// oxlint-disable effecttsgo/node-builtin-import -- kills a real process under another one.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";

// Guards against a worker that is stuck in a feature and outlives a server that was killed.
const module = NodeURL.pathToFileURL(`${import.meta.dirname}/endWithParent.ts`).href;
/** Ends by itself after 30 seconds, so that a failed test leaves no busy process behind. */
const STUCK = `
  (await import(${JSON.stringify(module)})).endWithParent();
  console.log("stuck");
  const start = performance.now();
  while (performance.now() - start < 30_000);
  console.log("ended by itself");`;
/**
 * Starts the stuck process on its own output, which then stays open for as long as either lives. Ends
 * with that process, and with its input, which closes when the test itself is killed.
 */
const PARENT = `
  require("node:child_process").spawn(process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", ${JSON.stringify(STUCK)}],
    { detached: true, stdio: ["ignore", "inherit", "ignore"] }).on("exit", () => process.exit());
  process.stdin.on("end", () => process.exit()).resume();`;

it("a process that is stuck ends soon after its parent was killed", async () => {
  const parent = NodeChildProcess.spawn(process.execPath, ["-e", PARENT], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  using _parent = { [Symbol.dispose]: () => void parent.kill("SIGKILL") };
  let output = "";
  // Until both are gone.
  for await (const text of parent.stdout.setEncoding("utf8")) {
    output += text;
    if (output.includes("stuck")) parent.kill("SIGKILL");
  }
  expect(output).toBe("stuck\n");
});
