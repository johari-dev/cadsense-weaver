import { CadPictureView } from "@t3tools/contracts";
import { screenDirections } from "@t3tools/shared/cadView";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { loadCaller, unavailable } from "../../threadAccess.ts";
import { invalid } from "./failures.ts";

export const RequestedView = Schema.Union([Schema.Literal("user"), CadPictureView]);

/** Resolve against delivered messages in this run. A queued message has its own camera,
 * and a newer message sent with the panel closed must not inherit an older view. */
export const resolveViews = Effect.fn("cad.resolveViews")(function* (
  requested: ReadonlyArray<typeof RequestedView.Type>,
) {
  if (requested.every((view) => view !== "user")) return { views: requested, directions: [] };
  const { caller, threads } = yield* loadCaller();
  const missing = () =>
    invalid(
      "There is no CAD view from the user's message. Ask which view they mean before choosing a side.",
    );
  if (!caller.activeRunId) return yield* missing();
  const { runs, turnItems } = yield* threads
    .getThreadRecords(caller.id, ["runs", "turnItems"], {
      runIds: [caller.activeRunId],
      turnItemRunIds: [caller.activeRunId],
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["completed", "pending"],
    })
    .pipe(Effect.mapError(unavailable));
  // A restart commits its new message before interrupting the previous provider.
  // Check the run in the same snapshot so neither provider can get the other's camera.
  if (runs[0]?.status !== "running") {
    return yield* invalid(
      "The turn is changing. Use the exact angles from your message's camera note.",
    );
  }
  const messages = turnItems
    .filter((item) => item.type === "user_message")
    .filter((item) => item.createdBy === "user" && item.senderThreadId === undefined);
  const message = messages.findLast((item) => item.status === "completed");
  const view = message?.context?.cadView;
  // A live steer is stored as completed even before delivery. Calls carry no message ID.
  // Only use the alias when all possible requests in this attempt agree on the view.
  const sameAttempt = messages.filter((item) => item.nodeId === message?.nodeId);
  const liveSteer = sameAttempt.some(
    (item) =>
      item.providerTurnId !== null &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
  );
  const differentView = sameAttempt.some(
    (item) =>
      item.context?.cadView?.azimuth !== view?.azimuth ||
      item.context?.cadView?.elevation !== view?.elevation,
  );
  if (liveSteer && (sameAttempt.length === 1 || differentView)) {
    return yield* invalid(
      "This turn has overlapping messages. Use the exact angles from the relevant camera note, or ask which view the user means.",
    );
  }
  if (!view) return yield* missing();
  return {
    views: requested.map((one) => (one === "user" ? view : one)),
    directions: [
      requested.length === 1
        ? screenDirections(view)
        : `Requested view ${requested.indexOf("user") + 1}. ${screenDirections(view)}`,
    ],
  };
});
