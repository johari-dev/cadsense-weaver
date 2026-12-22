import { describe, expect, it } from "vite-plus/test";

import { UNRESPONSIVE_HOST_HINT } from "./network.ts";
import { isTransportConnectionErrorMessage } from "./transport.ts";

describe("isTransportConnectionErrorMessage", () => {
  it("returns true for React Native disconnected socket errors", () => {
    expect(
      isTransportConnectionErrorMessage(
        "The operation couldn't be completed. Socket is not connected",
      ),
    ).toBe(true);
  });

  it("recognizes the local connection errors", () => {
    for (const sentence of [
      "This computer disconnected.",
      "This computer stopped responding.",
      "This computer could not establish a WebSocket connection.",
      `This computer stopped responding for 15s. ${UNRESPONSIVE_HOST_HINT}`,
    ]) {
      expect(isTransportConnectionErrorMessage(sentence)).toBe(true);
    }
    expect(
      isTransportConnectionErrorMessage(
        "Your ChatGPT connection expired or was disconnected. Sign in again.",
      ),
    ).toBe(false);
  });
});
