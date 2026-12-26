import type {
  CadError,
  CadLocalCopyStatus,
  CadLocalError,
  CadThreadInput,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CadMirror from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
import { standsAlone } from "../variableUsers.ts";
import * as CadAssemblies from "./CadAssemblies.ts";

/**
 * Why the open part still shows an older state of Onshape than the robot: it has work that nobody sent,
 * Onshape could not be read, or it is being read right now.
 */
export type PartLag = "has-work" | "not-read" | "being-read";

/** Tools of agents end at about a minute, and some rebuild the part after this. */
const AGENT_WAIT = "15 seconds";

/**
 * Keeps the open part and the robot it is on at the same state of Onshape. Each is synced on its own, and a
 * thread has only one of each, so the other one is brought up to date as soon as its own tab has changed.
 */
export class CadPartAndRobot extends Context.Service<
  CadPartAndRobot,
  {
    /** As in `CadAssemblies`. Then goes on to bring the open part up to date, without the caller waiting. */
    readonly openRobot: CadAssemblies.CadAssemblies["Service"]["open"];
    readonly syncRobot: CadAssemblies.CadAssemblies["Service"]["sync"];
    /**
     * For an agent that is about to read or edit the part. Brings it up to date first if it is older than the
     * robot, waits a while for that, and says why it is older all the same. Null when it is not.
     */
    readonly partLag: (input: CadThreadInput) => Effect.Effect<PartLag | null>;
    /** As in `CadMirror`, with `isOlderThanRobot`. */
    readonly partStatus: CadMirror.CadMirror["Service"]["status"];
  }
>()("t3/cad/assembly/CadPartAndRobot") {}

const make = Effect.gen(function* () {
  const mirror = yield* CadMirror.CadMirror;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const scope = yield* Effect.scope;
  /** So that two that find the same difference read Onshape once. */
  const refreshing = yield* KeyedLock.make<ThreadId>();

  /**
   * How the open part stands to the robot, from what is on this computer. `unsure` when the part has the same
   * features and variables, and something in it is from another tab, which can have another shape by now.
   */
  const compare = Effect.fnUntraced(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<"same" | "unsure" | "older", CadLocalError> {
    const robot = yield* assemblies.readFrom({ threadId });
    if (robot === null) return "same";
    const draft = yield* mirror.readDraft({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(null),
      ),
    );
    if (!draft?.manifest) return "same";
    const { source, tabVersion, syncedAt } = draft.manifest;
    const isOnIt =
      source.documentId === robot.ref.documentId &&
      source.workspaceId === robot.ref.workspaceId &&
      robot.tabs.has(source.elementId);
    // The one that was read last is the newer one. If they were read at once, the other one follows.
    if (!isOnIt || source.microversionId === robot.ref.microversionId || syncedAt > robot.syncedAt)
      return "same";
    if (tabVersion === undefined || tabVersion !== robot.tabs.get(source.elementId)) return "older";
    return standsAlone(draft.baseFeatures) ? "same" : "unsure";
  });

  const refreshPart = Effect.fn("CadPartAndRobot.refreshPart")(
    function* (threadId: ThreadId): Effect.fn.Return<PartLag | null, CadLocalError> {
      const before = yield* compare(threadId);
      if (before === "same") return null;
      return yield* mirror.sync({ threadId, leavesWork: true }).pipe(
        Effect.as(null),
        Effect.catch((error) =>
          Effect.gen(function* () {
            const hasWork = error._tag === "CadRequestError" && error.reason === "draft-has-edits";
            if (!hasWork)
              yield* Effect.logWarning("Could not bring a CAD part up to its robot.", { error });
            // Its own features are the same, so whoever works on them has nothing old before them.
            if (before === "unsure") return null;
            return hasWork ? ("has-work" as const) : ("not-read" as const);
          }),
        ),
      );
    },
    (effect, threadId) => refreshing.withLock(threadId, effect),
    Effect.catch((error) =>
      Effect.logWarning("Could not compare a CAD part with its robot.", { error }).pipe(
        Effect.as("not-read" as const),
      ),
    ),
  );
  /** Goes on when the caller does not, or a window that closes would leave the part half read. */
  const startRefresh = (threadId: ThreadId) => Effect.forkIn(refreshPart(threadId), scope);

  const partLag: CadPartAndRobot["Service"]["partLag"] = ({ threadId }) =>
    startRefresh(threadId).pipe(
      Effect.flatMap(Fiber.join),
      Effect.timeoutOption(AGENT_WAIT),
      Effect.map(Option.getOrElse(() => "being-read" as const)),
    );

  const thenPart =
    <Input extends CadThreadInput>(read: (input: Input) => Effect.Effect<void, CadError>) =>
    (input: Input) =>
      read(input).pipe(Effect.tap(() => startRefresh(input.threadId)));

  const partStatus: CadPartAndRobot["Service"]["partStatus"] = ({ threadId }) => {
    const robots = assemblies.status({ threadId }).pipe(
      Stream.map((status) => status && [status.ref, status.syncedAt]),
      Stream.changesWith(sameJson),
      // The part can be shown without knowing anything about the robot.
      Stream.catchCause(() => Stream.make(null)),
    );
    return Stream.zipLatest(mirror.status({ threadId }), robots).pipe(
      Stream.mapEffect(([status]) =>
        status.copy === null
          ? Effect.succeed(status)
          : compare(threadId).pipe(
              Effect.orElseSucceed(() => "same" as const),
              Effect.map((how): CadLocalCopyStatus =>
                how === "older" && status.copy !== null
                  ? { ...status, copy: { ...status.copy, isOlderThanRobot: true } }
                  : status,
              ),
            ),
      ),
      Stream.changesWith<CadLocalCopyStatus>(sameJson),
    );
  };

  return CadPartAndRobot.of({
    openRobot: thenPart(assemblies.open),
    syncRobot: thenPart(assemblies.sync),
    partLag,
    partStatus,
  });
});

export const layer = Layer.effect(CadPartAndRobot, make);
