import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { connectionProbe: true, repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("ignores capabilities of features this build no longer has", () => {
    const decoded = decodeDescriptor({
      ...descriptor,
      capabilities: { ...descriptor.capabilities, serverInstallation: { kind: "npx" } },
    });
    expect(decoded.capabilities).toEqual({ connectionProbe: true });
  });
});
