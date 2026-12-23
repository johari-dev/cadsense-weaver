// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env"), "ONE=root\nTWO=root\nTHREE=root\n");
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env.local"), "TWO=local\nTHREE=local\n");

    expect(loadRepoEnv({ baseEnv: { THREE: "process" }, repoRoot })).toEqual({
      ONE: "root",
      TWO: "local",
      THREE: "process",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
