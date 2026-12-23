import {
  type CadLocalError,
  CadNotAvailableError,
  type OnshapeCall,
  type OnshapeError,
  type OnshapeResponse,
  type OnshapeSession,
  OnshapeUnavailableError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/** The server's only way to reach Onshape. */
export class OnshapeBridge extends Context.Service<
  OnshapeBridge,
  {
    readonly call: (call: OnshapeCall) => Effect.Effect<OnshapeResponse, OnshapeError>;
    readonly session: Stream.Stream<OnshapeSession, CadLocalError>;
  }
>()("t3/cad/OnshapeBridge") {}

const notConnected = () => Effect.fail(new OnshapeUnavailableError({ maybeSent: false }));

/** Stands in until the desktop app can carry the calls. */
export const layer = Layer.succeed(OnshapeBridge)({
  call: notConnected,
  session: Stream.fail(new CadNotAvailableError()),
});
