import { describe, expect, it } from "vite-plus/test";

import { normalizeCliError } from "./textGenerationUtils.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateThreadTitle",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a thread title",
    );

    expect(result.detail).toBe("Failed to generate a thread title");
    expect(result.message).not.toContain("secret-token");
  });
});
