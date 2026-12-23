// oxlint-disable effecttsgo/node-builtin-import -- kills a real process under another one.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";

// Guards against a worker that is stuck in a feature and outlives a server that was killed.
const module = NodeURL.pathToFileURL(`${import.meta.dirname}/endWithParent.ts`).href;
const STUCK = `(await import(${JSON.stringify(module)})).endWithParent(); console.log("stuck"); while (true);`;
/** Starts the stuck process on its own output, which then stays open for as long as either lives. */
const PARENT = `
  require("node:child_process").spawn(process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", ${JSON.stringify(STUCK)}],
    { detached: true, stdio: ["ignore", "inherit", "ignore"] });
  setInterval(() => {}, 1_000);`;

it("a process that is stuck ends soon after its parent was killed", async () => {
  const parent = NodeChildProcess.spawn(process.execPath, ["-e", PARENT], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const next = (event: "data" | "close") =>
    new Promise((resolve) => parent.stdout.once(event, resolve));
  expect(String(await next("data"))).toBe("stuck\n");
  const ended = next("close");
  parent.kill("SIGKILL");
  await ended;
});
