import { describe, expect, it } from "vite-plus/test";

import { canFallbackLocalFileToPath } from "./folderDrop";

describe("canFallbackLocalFileToPath", () => {
  const allowed = {
    runtimeMode: "full-access" as const,
    runtimeModeLimits: [],
    canInsertComposerText: true,
  };

  it.each([
    ["local full-access", allowed, true],
    ["auto mode", { ...allowed, runtimeMode: "auto" as const }, false],
    ["supervised mode", { ...allowed, runtimeMode: "approval-required" as const }, false],
    ["auto-accept-edits mode", { ...allowed, runtimeMode: "auto-accept-edits" as const }, false],
    [
      "provider folder limit on full-access",
      {
        ...allowed,
        runtimeModeLimits: [{ mode: "full-access" as const, reason: "project-settings" as const }],
      },
      false,
    ],
    ["composer cannot accept text", { ...allowed, canInsertComposerText: false }, false],
  ] as const)("handles %s", (_label, input, expected) => {
    expect(canFallbackLocalFileToPath(input)).toBe(expected);
  });
});
