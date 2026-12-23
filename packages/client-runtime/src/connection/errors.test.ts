import { EnvironmentAuthInvalidError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { mapRemoteEnvironmentError } from "./errors.ts";

describe("mapRemoteEnvironmentError", () => {
  it.each([
    [{ reason: "missing_credential" }, "The environment did not receive credentials"],
    [
      { reason: "invalid_credential", credentialFailureReason: "session_expired" },
      "The environment session has expired.",
    ],
    [
      { reason: "invalid_credential", credentialFailureReason: "session_revoked" },
      "The environment session was revoked.",
    ],
    [{ reason: "invalid_credential" }, "The environment credential is invalid."],
  ] as const)("blocks a credential the server refused: %o", (refusal, detail) => {
    const mapped = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        traceId: "trace-refused",
        ...refusal,
      }),
    );
    expect(mapped).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: expect.stringContaining(detail),
      traceId: "trace-refused",
    });
  });
});
