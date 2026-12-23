import type { AuthClientPresentationMetadata } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ConnectionAttemptError } from "../connection/model.ts";

/**
 * The client's timeline draws history gaps. A thread whose newest turn is too long to load
 * then opens with that turn's prompt, a gap, and its latest rows.
 */
export class TimelineHistoryGaps extends Context.Reference<boolean>(
  "@t3tools/client-runtime/platform/capabilities/TimelineHistoryGaps",
  { defaultValue: () => false },
) {}

export class ClientPresentation extends Context.Service<
  ClientPresentation,
  {
    readonly metadata: AuthClientPresentationMetadata;
  }
>()("@t3tools/client-runtime/platform/capabilities/ClientPresentation") {}

export class PrimaryEnvironmentAuth extends Context.Service<
  PrimaryEnvironmentAuth,
  {
    /** None in a browser tab, which signs in with its session cookie. */
    readonly bearerToken: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/PrimaryEnvironmentAuth") {}
