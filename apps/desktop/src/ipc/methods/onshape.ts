import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as OnshapeProfile from "../../onshape/OnshapeProfile.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const openOnshapeSignIn = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_ONSHAPE_SIGN_IN_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.onshape.openSignIn")(function* () {
    return yield* (yield* OnshapeProfile.OnshapeProfile).openSignIn;
  }),
});

export const signOutOfOnshape = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SIGN_OUT_OF_ONSHAPE_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.onshape.signOut")(function* () {
    yield* (yield* OnshapeProfile.OnshapeProfile).signOut;
  }),
});
