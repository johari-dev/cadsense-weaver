import { describe, expect, it } from "@effect/vitest";

import { ConnectionTransientError, type SupervisorConnectionState } from "./model.ts";
import {
  connectionStatusText,
  connectionStatusTitle,
  presentConnectionState,
} from "./presentation.ts";

function supervisorState(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return {
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
    ...overrides,
  };
}

describe("connection presentation", () => {
  it("distinguishes initial connection, reconnect, and retry errors", () => {
    expect(presentConnectionState(supervisorState({ phase: "connecting", attempt: 1 }))).toEqual({
      phase: "connecting",
      error: null,
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Socket closed.",
            traceId: "trace-previous",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Socket closed.",
      traceId: "trace-previous",
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "backoff",
          attempt: 2,
          retryAt: 1,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
            traceId: "trace-1",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Disconnected.",
      traceId: "trace-1",
    });
    const backoff = presentConnectionState(
      supervisorState({
        phase: "backoff",
        lastFailure: new ConnectionTransientError({ reason: "transport", detail: "Disconnected." }),
      }),
    );
    expect(connectionStatusText(backoff)).toBe(
      "Failed to connect. Reconnecting... Reason: Disconnected.",
    );
    expect(connectionStatusTitle(backoff)).toBe("Failed to connect. Reconnecting...");
  });
});
