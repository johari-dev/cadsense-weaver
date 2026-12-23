import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { OnshapeCall, OnshapeError, OnshapeResponse, OnshapeSession } from "./cadOnshape.ts";

/** The server asks the desktop app to make a call. `id` is the server's, and marks the answer. */
export const DesktopOnshapeCommand = Schema.Struct({
  id: NonNegativeInt,
  call: OnshapeCall,
  /** A longer body ends the call with `OnshapeTooLargeError`. */
  maxBytes: NonNegativeInt,
});
export type DesktopOnshapeCommand = typeof DesktopOnshapeCommand.Type;

/** Every command gets any number of `body` events, then exactly one `response` or `error`. */
export const DesktopOnshapeEvent = Schema.Union([
  /** Who is signed in, sent first and after every change. Never carries a cookie. */
  Schema.Struct({ type: Schema.Literal("session"), session: OnshapeSession }),
  /** The next bytes of the body, in base64. Kept small so answers can share the channel. */
  Schema.Struct({ type: Schema.Literal("body"), id: NonNegativeInt, base64: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("response"),
    id: NonNegativeInt,
    status: OnshapeResponse.fields.status,
    headers: OnshapeResponse.fields.headers,
  }),
  Schema.Struct({ type: Schema.Literal("error"), id: NonNegativeInt, error: OnshapeError }),
]);
export type DesktopOnshapeEvent = typeof DesktopOnshapeEvent.Type;
