import type {
  CadError,
  CadLocalCopyStatus,
  CadLocalError,
  CadThreadInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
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
    /** As in `CadMirror`. The robot can be synced while the part is on its way here. */
    readonly openPart: CadMirror.CadMirror["Service"]["importPartStudio"];
    /**
     * For an agent that is about to read or edit the part. Brings it up to date first if it is older than the
     * robot, waits a while for that, and says why it is older all the same. Null when it is not.
     */
    readonly partLag: (input: CadThreadInput) => Effect.Effect<PartLag | null>;
    /** As in `CadMirror`, with `isOlderThanRobot`. */
    readonly partStatus: CadMirror.CadMirror["Service"]["status"];
  }
>()("t3/cad/assembly/CadPartAndRobot") {}

/** Each round only if Onshape or the robot has changed meanwhile, so this ends long before. */
const MAX_ROUNDS = 5;

const make = Effect.gen(function* () {
  const mirror = yield* CadMirror.CadMirror;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const scope = yield* Effect.scope;

  /**
   * The open part if it shows an older state than the robot, from what is on this computer. Not sure when it
   * has the same features and variables, and something in it is from another tab, which can have another shape.
   */
  const findOlder = Effect.fnUntraced(function* (threadId: ThreadId) {
    const robot = yield* assemblies.readFrom({ threadId });
    if (robot === null) return null;
    const draft = yield* mirror.readDraft({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(null),
      ),
    );
    if (!draft?.manifest) return null;
    const { source, tabVersion, syncedAt, mainAt = syncedAt } = draft.manifest;
    const { microversionId, ...studio } = source;
    const isOnIt =
      studio.documentId === robot.ref.documentId &&
      studio.workspaceId === robot.ref.workspaceId &&
      robot.tabs.has(studio.elementId);
    // Only a part that was read after all of the robot is the newer one for sure. One that was read at the
    // same time is asked for again, which costs a single call when it is not older.
    if (!isOnIt || microversionId === robot.ref.microversionId || mainAt > robot.readAt)
      return null;
    const onRobot = robot.tabs.get(studio.elementId) ?? null;
    // Without one of the two it can be older, and then it says so rather than not.
    const isSure = tabVersion === undefined || onRobot === null || tabVersion !== onRobot;
    if (!isSure && standsAlone(draft.baseFeatures)) return null;
    const unknown = { part: tabVersion === undefined, robot: onRobot === null };
    return { studio, isSure, unknown };
  });

  /** Reads the open part until it is as new as the robot, which can be synced again meanwhile. */
  const refresh = Effect.fn("CadPartAndRobot.refresh")(
    function* (threadId: ThreadId): Effect.fn.Return<PartLag | null, CadLocalError> {
      let hasLearned = false;
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const found = yield* findOlder(threadId);
        if (found === null) return null;
        // Without it, a change to any other tab would look like one to this one.
        const { unknown } = found;
        if ((unknown.part || unknown.robot) && !hasLearned) {
          hasLearned = true;
          yield* Effect.all([
            unknown.part ? mirror.learnTabVersion({ threadId }) : Effect.void,
            unknown.robot ? assemblies.learnTabVersions({ threadId }) : Effect.void,
          ]).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not find out the version of a CAD part's tab.", { error }),
            ),
          );
          continue;
        }
        const lag = yield* mirror.sync({ threadId, leavesWork: found.studio }).pipe(
          Effect.as(null),
          Effect.catch((error) =>
            error._tag === "CadRequestError" && error.reason === "draft-has-edits"
              ? Effect.succeed("has-work" as const)
              : Effect.logWarning("Could not bring a CAD part up to its robot.", { error }).pipe(
                  Effect.as("not-read" as const),
                ),
          ),
        );
        // When only something from another tab can differ, whoever works on it has nothing old before them.
        if (lag !== null) return found.isSure ? lag : null;
      }
      return "not-read";
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not compare a CAD part with its robot.", { error }).pipe(
        Effect.as("not-read" as const),
      ),
    ),
  );
  /** What is being read now, for everybody who waits for it. */
  const running = new Map<ThreadId, Fiber.Fiber<PartLag | null>>();
  /** The robot was synced while one was running, which can have looked at the robot from before. */
  const again = new Set<ThreadId>();
  /** Says so when one is through, because what it found out can change what the status says. */
  const through = yield* PubSub.unbounded<ThreadId>();
  /** It failed after those who waited were told that it goes on. Whoever asks next hears that first. */
  const unheard = new Set<ThreadId>();
  /** Goes on when the caller does not, or a window that closes would leave the part half read. */
  const start = Effect.fnUntraced(function* (threadId: ThreadId) {
    const known = running.get(threadId);
    if (known !== undefined) return known;
    const fiber = yield* refresh(threadId).pipe(
      Effect.repeat({
        // In one step, so that whoever still finds it running can ask it to look again.
        while: () => again.delete(threadId) || !running.delete(threadId),
      }),
      Effect.onError(() => Effect.sync(() => running.delete(threadId))),
      Effect.ensuring(PubSub.publish(through, threadId)),
      Effect.forkIn(scope),
    );
    // Unless it is through already.
    if (fiber.pollUnsafe() === undefined) running.set(threadId, fiber);
    return fiber;
  });

  const isOlder = (threadId: ThreadId) =>
    findOlder(threadId).pipe(
      Effect.map((found) => found?.isSure === true),
      Effect.orElseSucceed(() => false),
    );
  const partLag: CadPartAndRobot["Service"]["partLag"] = Effect.fn("CadPartAndRobot.partLag")(
    function* ({ threadId }) {
      // The user can have synced it since, or opened another part.
      if (unheard.delete(threadId) && (yield* isOlder(threadId))) return "not-read" as const;
      const fiber = yield* start(threadId);
      const lag = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(AGENT_WAIT));
      if (Option.isSome(lag)) return lag.value;
      yield* Fiber.join(fiber).pipe(
        Effect.tap((late) => Effect.sync(() => late === "not-read" && unheard.add(threadId))),
        Effect.forkIn(scope),
      );
      return "being-read" as const;
    },
  );

  const andThenPart =
    <Input extends CadThreadInput>(read: (input: Input) => Effect.Effect<void, CadError>) =>
    (input: Input) =>
      read(input).pipe(
        Effect.tap(() => {
          unheard.delete(input.threadId);
          if (running.has(input.threadId)) again.add(input.threadId);
          return start(input.threadId);
        }),
      );

  const partStatus: CadPartAndRobot["Service"]["partStatus"] = ({ threadId }) => {
    const robots = assemblies.status({ threadId }).pipe(
      Stream.map((status) => status && [status.ref, status.syncedAt]),
      Stream.changesWith(sameJson),
      // The part can be shown without knowing anything about the robot.
      Stream.catchCause(() => Stream.make(null)),
    );
    const ended = Stream.fromPubSub(through).pipe(Stream.filter((of) => of === threadId));
    return Stream.zipLatest(
      mirror.status({ threadId }),
      Stream.merge(robots.pipe(Stream.as(undefined)), ended.pipe(Stream.as(undefined))),
    ).pipe(
      Stream.mapEffect(([status]) =>
        Effect.map(isOlder(threadId), (older): CadLocalCopyStatus =>
          older && status.copy !== null
            ? { ...status, copy: { ...status.copy, isOlderThanRobot: true } }
            : status,
        ),
      ),
      Stream.changesWith<CadLocalCopyStatus>(sameJson),
    );
  };

  return CadPartAndRobot.of({
    openRobot: andThenPart(assemblies.open),
    syncRobot: andThenPart(assemblies.sync),
    openPart: andThenPart(mirror.importPartStudio),
    partLag,
    partStatus,
  });
});

export const layer = Layer.effect(CadPartAndRobot, make);
