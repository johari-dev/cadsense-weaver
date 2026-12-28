import {
  type CadAssembly,
  type CadError,
  type CadPreloadAssemblyInput,
  type OnshapeElementId,
  type CadLocalError,
  type CadPartStudioRef,
  type CadImportInput,
  type CadOpenAssemblyInput,
  CadRequestError,
  type CadThreadInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as TurnNotes from "../../orchestration-v2/TurnNotes.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { parseTabUrl, type PartStudio } from "../mirror/PartStudioReads.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import type { OnlyInPlaceOf } from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
import { standsAlone } from "../variableUsers.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import type { PrepareLast } from "./preloadAssembly.ts";

/**
 * Why the open part still shows an older state of Onshape than the robot: it has work that nobody sent,
 * Onshape could not be read, or it is being read right now.
 */
export type PartLag = "has-work" | "not-read" | "being-read";
/** The same for the robot, which holds no work: what is placed on it stays. */
export type RobotLag = Exclude<PartLag, "has-work">;
interface Lags {
  readonly part: PartLag | null;
  readonly robot: RobotLag | null;
}

/** Tools of agents end at about a minute, and some rebuild the part after this. */
const AGENT_WAIT = "15 seconds";

/**
 * Keeps the open part and the robot it is on at the same state of Onshape. Each is synced on its own, and a
 * thread has only one of each, so the other one is brought up to date as soon as its own tab has changed.
 */
export class CadPartAndRobot extends Context.Service<
  CadPartAndRobot,
  {
    readonly preload: (input: CadPreloadAssemblyInput) => Effect.Effect<void>;
    /**
     * As in `CadAssemblies`, with `onlyIfEmpty` never in the place of anything, and with `untilShown` until it
     * is there. Then goes on to bring the open part up to date, without the caller waiting.
     */
    readonly openRobot: (input: CadOpenAssemblyInput) => Effect.Effect<void, CadError>;
    readonly syncRobot: CadAssemblies.CadAssemblies["Service"]["sync"];
    /** As in `CadMirror`, and otherwise like `openRobot`. */
    readonly openPart: (
      input: CadImportInput,
      /** With `onlyOver`, what holds the placed parts still while the part is replaced. */
      during?: OnlyInPlaceOf["during"],
      expectedMicroversionId?: OnlyInPlaceOf["expectedMicroversionId"],
    ) => Effect.Effect<void, CadError>;
    readonly syncPart: CadMirror.CadMirror["Service"]["sync"];
    /**
     * Brings the robot up to a merge that made this `source`, as main has it now, if that is on it. Without the
     * caller waiting. `isPartNext` when `syncPart` comes right after it, which then compares the two. Otherwise
     * the merge was not read into the open part, such as one with newer work.
     */
    readonly followMerge: (
      input: CadThreadInput & {
        readonly source: CadPartStudioRef;
        readonly isPartNext?: boolean;
        readonly checked?: CadAssemblies.CheckedMerge["checked"];
      },
    ) => Effect.Effect<void>;
    /** Returns once what `followMerge` or a sync has set off is through, also if it failed. */
    readonly settled: (input: CadThreadInput) => Effect.Effect<void>;
    /**
     * Local edits only need to know whether the draft lags behind. Placement also needs
     * the part on the assembly, so it tries to bring that part up to date first.
     */
    readonly partLag: (input: CadThreadInput, mode?: "local") => Effect.Effect<PartLag | null>;
    /** The same for an agent that is about to read the robot, and what comes from the part on it. */
    readonly lags: (input: CadThreadInput) => Effect.Effect<Lags>;
    /** As in `CadMirror`, with `isOlderThanRobot`. */
    readonly partStatus: CadMirror.CadMirror["Service"]["status"];
    /** As in `CadAssemblies`, with `isOlderThanPart`. */
    readonly robotStatus: CadAssemblies.CadAssemblies["Service"]["status"];
  }
>()("t3/cad/assembly/CadPartAndRobot") {}

const isOn = (
  {
    ref,
    tabs,
  }: Effect.Success<ReturnType<CadAssemblies.CadAssemblies["Service"]["readFrom"]>> & {},
  { documentId, workspaceId, elementId }: Omit<CadPartStudioRef, "microversionId">,
) => documentId === ref.documentId && workspaceId === ref.workspaceId && tabs.has(elementId);

const taken = new CadRequestError({ reason: "has-a-cad" });
const NOTHING: Lags = { part: null, robot: null };
/** Each time only if Onshape or the other one has changed meanwhile, so this ends long before. */
const MAX_ROUNDS = 5;

const make = Effect.gen(function* () {
  const mirror = yield* CadMirror.CadMirror;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const scope = yield* Effect.scope;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  // The robot can reach Main while the part still waits for the checked mesh.
  // Only that same draft on its original base is already accounted for.
  interface Adoption {
    readonly base: CadPartStudioRef;
    readonly draftRevision: number;
    readonly mergedAt: CadPartStudioRef["microversionId"];
  }
  const adopting = new Map<ThreadId, Adoption>();

  const openPair = Effect.fnUntraced(function* (threadId: ThreadId) {
    const robot = yield* assemblies.readFrom({ threadId });
    if (robot === null) return null;
    const draft = yield* mirror.readDraft({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(null),
      ),
    );
    if (!draft?.manifest || !isOn(robot, draft.manifest.source)) return null;
    return { robot, draft, manifest: draft.manifest };
  });

  /**
   * Which of the two shows an older state of the open part, null when neither does, from what is on this
   * computer. `isTold` when that has to be said for as long as it stays so.
   */
  const compare = Effect.fnUntraced(function* (threadId: ThreadId): Effect.fn.Return<
    {
      readonly older: "part" | "robot";
      readonly isTold: boolean;
      readonly studio: Omit<CadPartStudioRef, "microversionId">;
      readonly unknown: { readonly part: boolean; readonly robot: boolean };
      readonly robotRevision: number;
    } | null,
    CadLocalError
  > {
    const pair = yield* openPair(threadId);
    if (!pair) return null;
    const { robot, draft, manifest } = pair;
    const { source, tabVersion, syncedAt, mainAt = syncedAt } = manifest;
    const { microversionId, ...studio } = source;
    if (microversionId === robot.ref.microversionId) return null;
    const sent = adopting.get(threadId);
    if (
      sent?.mergedAt === robot.ref.microversionId &&
      sent.draftRevision === draft.revision &&
      draft.workingFilesProblem === null &&
      sameJson(sent.base, source)
    )
      return null;
    const onRobot = robot.tabs.get(studio.elementId) ?? null;
    // Without one of the two either can be older, and then it says so rather than not.
    const isChanged = tabVersion === undefined || onRobot === null || tabVersion !== onRobot;
    if (!isChanged && standsAlone(draft.baseFeatures)) return null;
    // When the two were read at the same time this can be wrong, and reading that one again settles it. So it
    // is the robot rather than the part, which can have work in it and then stays as it is.
    const older = mainAt > robot.askedAt ? "robot" : "part";
    // In an unchanged tab only a shape from another tab can be old. The part's features and variables are not,
    // but the robot shows nothing but shapes.
    const isTold = isChanged || older === "robot";
    const unknown = { part: tabVersion === undefined, robot: onRobot === null };
    return { older, isTold, studio, unknown, robotRevision: robot.revision };
  });

  /** Reads the open part again. Says why it could not, null when it could. */
  const readPart = (threadId: ThreadId, studio: Omit<CadPartStudioRef, "microversionId">) =>
    mirror.sync({ threadId, leavesWork: studio }).pipe(
      Effect.as(null),
      Effect.catch((error) =>
        error._tag === "CadRequestError" && error.reason === "draft-has-edits"
          ? Effect.succeed("has-work" as const)
          : Effect.logWarning("Could not bring a CAD part up to its robot.", { error }).pipe(
              Effect.as("not-read" as const),
            ),
      ),
    );
  /** Keeps what is placed on the robot, and the robot from before until the new one is here. */
  const readRobot = (threadId: ThreadId, seen: number) =>
    assemblies.sync({ threadId, seen }).pipe(
      Effect.as(null),
      Effect.catch((error) =>
        Effect.logWarning("Could not bring a CAD robot up to its part.", { error }).pipe(
          Effect.as("not-read" as const),
        ),
      ),
    );

  /** Reads whichever is older again, until both are the same. The other can be read anew meanwhile. */
  const refresh = Effect.fn("CadPartAndRobot.refresh")(
    function* (threadId: ThreadId): Effect.fn.Return<Lags, CadLocalError> {
      let hasLearned = false;
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const found = yield* compare(threadId);
        if (found === null) return NOTHING;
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
        const part = found.older === "part" ? yield* readPart(threadId, found.studio) : null;
        const robot =
          found.older === "robot" ? yield* readRobot(threadId, found.robotRevision) : null;
        if (part !== null || robot !== null) return found.isTold ? { part, robot } : NOTHING;
      }
      // The last round can have done it.
      const left = yield* compare(threadId);
      return left?.isTold ? { ...NOTHING, [left.older]: "not-read" } : NOTHING;
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not compare a CAD part with its robot.", { error }).pipe(
        Effect.as<Lags>({ part: "not-read", robot: null }),
      ),
    ),
  );
  /** What is being read now, for everybody who waits for it. */
  const running = new Map<ThreadId, Fiber.Fiber<Lags>>();
  /** One of them was read anew while one was running, which can have looked at the one from before. */
  const again = new Set<ThreadId>();
  /** Says so when one is through, because what it found out can change what is said of both. */
  const through = yield* PubSub.unbounded<ThreadId>();
  /** It failed after those who waited were told that it goes on. Whoever asks next hears that first. */
  const unheard = new Map<ThreadId, Lags>();
  /** Goes on when the caller does not, or a window that closes would leave one of them half read. */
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

  /** Which one to call older, null for none, or when nobody can tell. */
  const olderOne = (threadId: ThreadId) =>
    compare(threadId).pipe(
      Effect.map((found) => (found?.isTold ? found.older : null)),
      Effect.orElseSucceed(() => null),
    );
  /** Whoever only asks about one of them does not take a failure of the other one from those who would tell it. */
  const lagsOf = Effect.fn("CadPartAndRobot.lagsOf")(function* (
    threadId: ThreadId,
    asked: ReadonlyArray<keyof Lags>,
  ): Effect.fn.Return<Lags> {
    const missed = unheard.get(threadId);
    if (missed !== undefined) {
      const older = yield* olderOne(threadId);
      // The user can have synced one of them since, or opened another part.
      const isStillSo = older !== null && missed[older] !== null;
      // Trying it again now would keep whoever does ask about it waiting.
      if (isStillSo && !asked.includes(older)) return NOTHING;
      unheard.delete(threadId);
      if (isStillSo) return { ...NOTHING, [older]: missed[older] };
    }
    const fiber = yield* start(threadId);
    const lags = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(AGENT_WAIT));
    if (Option.isSome(lags)) return lags.value;
    yield* Fiber.join(fiber).pipe(
      Effect.tap((late) =>
        Effect.sync(() => {
          if (late.part === "not-read" || late.robot === "not-read") unheard.set(threadId, late);
        }),
      ),
      Effect.forkIn(scope),
    );
    const left = yield* olderOne(threadId);
    return left === null ? NOTHING : { ...NOTHING, [left]: "being-read" };
  });

  const partLag = Effect.fn("CadPartAndRobot.partLag")(function* (
    { threadId }: CadThreadInput,
    mode?: "local",
  ) {
    if (mode === "local") {
      if ((yield* olderOne(threadId)) !== "part") return null;
      return running.has(threadId) ? ("being-read" as const) : ("not-read" as const);
    }
    return (yield* lagsOf(threadId, ["part"])).part;
  });
  const lags = Effect.fn("CadPartAndRobot.lags")(function* ({ threadId }: CadThreadInput) {
    return yield* lagsOf(threadId, ["part", "robot"]);
  });

  const andThenRefresh =
    <Input extends CadThreadInput>(read: (input: Input) => Effect.Effect<void, CadError>) =>
    (input: Input) =>
      read(input).pipe(
        Effect.tap(() => {
          unheard.delete(input.threadId);
          if (running.has(input.threadId)) again.add(input.threadId);
          return start(input.threadId);
        }),
      );

  const emptyLock = yield* KeyedLock.make<ThreadId>();
  /** Whether the thread has neither a part nor a robot, also none that is still being read. */
  const isEmpty = Effect.fnUntraced(function* (threadId: ThreadId) {
    if ((yield* assemblies.readFrom({ threadId })) !== null) return false;
    return yield* mirror.readDraft({ threadId }).pipe(
      Effect.as(false),
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(true),
      ),
    );
  });
  /** One after the other for a thread, so that of two links that found it empty only the first one opens. */
  const unlessTaken =
    <Input extends CadThreadInput & { readonly onlyIfEmpty?: boolean }>(
      open: (input: Input) => Effect.Effect<void, CadError>,
    ) =>
    (input: Input): Effect.Effect<void, CadError> =>
      input.onlyIfEmpty === true
        ? isEmpty(input.threadId).pipe(
            Effect.flatMap((isFree) => (isFree ? open(input) : Effect.fail(taken))),
            (effect) => emptyLock.withLock(input.threadId, effect),
          )
        : open(input);

  /** Until this very assembly has something to show. Fails when it will not. */
  const shown = (threadId: ThreadId, revision: number) =>
    assemblies.status({ threadId }).pipe(
      Stream.filter(
        (now) => now?.revision !== revision || now.robot !== null || now.isLoading === false,
      ),
      Stream.runHead,
      Effect.flatMap((ended): Effect.Effect<void, CadError> => {
        const now = Option.getOrNull(ended);
        if (now?.revision !== revision)
          return Effect.fail(new CadRequestError({ reason: "no-assembly" }));
        if (now.robot !== null) return Effect.void;
        return Effect.fail(now.stoppedBy ?? new CadRequestError({ reason: "no-model" }));
      }),
    );
  let opening = 0;
  let lastRobot: CadAssembly["ref"] | undefined;
  let priority:
    | {
        threadId: ThreadId;
        choose: (tab?: PartStudio) => Effect.Effect<void>;
        stop: Deferred.Deferred<void>;
      }
    | undefined;
  // The same signal as the CAD note at the start of a message. Never hold up the agent.
  const notes = yield* Effect.serviceOption(TurnNotes.TurnNotes);
  if (Option.isSome(notes))
    yield* notes.value.signUp(({ threadId }) =>
      Effect.as(priority?.threadId === threadId ? priority.choose() : Effect.void, null),
    );
  const tabsOf = (assembly: CadAssembly) => {
    const { ref, sources } = assembly;
    const tabs = new Map<OnshapeElementId, number>();
    for (const index of CadAssemblies.orderOf(assembly)) {
      const source = sources[index]!;
      if (
        source.versionId !== null ||
        source.documentId !== ref.documentId ||
        source.microversionId !== ref.microversionId ||
        source.configuration !== "default"
      )
        continue;
      tabs.set(source.elementId, index);
      if (tabs.size === 3) break;
    }
    return tabs;
  };

  let startup: { source?: CadPartStudioRef; stop: Deferred.Deferred<void> } | undefined;
  const stopStartup = Effect.suspend(() =>
    startup ? Deferred.succeed(startup.stop, undefined).pipe(Effect.asVoid) : Effect.void,
  );
  const prepareLast: PrepareLast = Effect.fnUntraced(function* (
    { threadId, accountId, ref },
    signedOut,
  ) {
    // A delayed preload must never take priority back from an explicit opening.
    if (opening) return;
    const stop = yield* Deferred.make<void>();
    yield* stopStartup;
    if (opening) return;
    startup = { stop };
    lastRobot = ref;
    const work = Effect.gen(function* () {
      const { assembly, revision } = yield* assemblies.read({ threadId });
      if (!sameJson(assembly.ref, ref) || startup?.stop !== stop) return;
      const replaced = assemblies.status({ threadId }).pipe(
        Stream.filter((now) => now?.revision !== revision),
        Stream.runHead,
      );
      yield* Effect.raceFirst(
        Effect.gen(function* () {
          const read = yield* mirror.preparePicks(accountId);
          for (const elementId of tabsOf(assembly).keys()) {
            const source = { ...ref, elementId };
            const inputs = yield* read(source);
            if (!inputs?.savedModelId) continue;
            if (startup?.stop !== stop) return;
            startup.source = source;
            yield* rebuilds.preparePart({
              ...inputs,
              threadId,
              prime: true,
              shape: Effect.succeed(inputs.savedModelId),
            });
            return;
          }
        }),
        replaced,
      );
    });
    yield* work.pipe(
      Effect.raceFirst(Effect.raceFirst(signedOut, Deferred.await(stop))),
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          if (startup?.stop === stop) startup = undefined;
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  /** Only on opening, never on a sync. Start with the tabs with the most distinct pieces. */
  const preparePicks = Effect.fnUntraced(function* (
    threadId: ThreadId,
    revision: number,
    order: number,
  ) {
    const { assembly, revision: now } = yield* assemblies.read({ threadId });
    if (order !== opening || revision !== now) return;
    const { ref, sources } = assembly;
    const previous = priority;
    priority = undefined;
    if (previous) yield* Deferred.succeed(previous.stop, undefined);
    if (lastRobot && !sameJson(lastRobot, ref)) {
      yield* stopStartup;
      yield* rebuilds.releaseAssembly;
    }
    if (order !== opening) return;
    lastRobot = ref;
    const tabs = tabsOf(assembly);
    if (!tabs.size) return;
    const queue = [...tabs.keys()].map((elementId) => ({ ...ref, elementId }));
    const first = queue[0];
    const read = yield* mirror.preparePicks();
    const status = assemblies.status({ threadId });
    const replaced = status.pipe(
      Stream.filter((now) => now?.revision !== revision),
      Stream.runHead,
    );
    const active = yield* Deferred.make<void>();
    const stop = yield* Deferred.make<void>();
    let running: { source: CadPartStudioRef; cancel: Deferred.Deferred<void> } | undefined;
    const choose = Effect.fnUntraced(function* (tab?: PartStudio) {
      if (tab) {
        const wanted =
          tab.documentId === ref.documentId && tab.workspaceId === ref.workspaceId
            ? tab.elementId
            : null;
        const interrupted = running && running.source.elementId !== wanted ? running : null;
        if (interrupted) {
          queue.unshift(interrupted.source);
          running = undefined;
        }
        const at = queue.findIndex((source) => source.elementId === wanted);
        if (at > 0) queue.unshift(...queue.splice(at, 1));
        if (interrupted) yield* Deferred.succeed(interrupted.cancel, undefined);
      }
      yield* Deferred.succeed(active, undefined);
    });
    if (order !== opening) return;
    priority = { threadId, choose, stop };
    const work = Effect.gen(function* () {
      while (queue.length) {
        const cancel = yield* Deferred.make<void>();
        const source = queue.shift()!;
        running = { source, cancel };
        const index = tabs.get(source.elementId)!;
        const shape = status.pipe(
          Stream.filter(
            (now) =>
              now?.revision !== revision || !now.isLoading || now.shapes[index] !== "waiting",
          ),
          Stream.runHead,
          Effect.flatMap((ready) => {
            const now = Option.getOrNull(ready);
            return now?.revision === revision && now.shapes[index] === "ready"
              ? assemblies.shapeOf({ threadId, source: sources[index]! })
              : Effect.succeed(null);
          }),
        );
        const prepare = Effect.gen(function* () {
          const inputs = yield* read(source);
          if (inputs)
            yield* rebuilds.preparePart({ ...inputs, threadId, shape, prime: source === first });
        });
        yield* Effect.raceFirst(prepare.pipe(Effect.ignore), Deferred.await(cancel));
        running = undefined;
        // Just the largest on open. A pick or a message releases the other two.
        if (queue.length) yield* Deferred.await(active);
      }
    });
    yield* Effect.raceFirst(work, Effect.raceFirst(replaced, Deferred.await(stop))).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (priority?.stop === stop) priority = undefined;
        }),
      ),
    );
  });

  const openRobot = (input: CadOpenAssemblyInput): Effect.Effect<void, CadError> =>
    Effect.suspend(() => {
      const order = ++opening;
      let own: number | null = null;
      const open = unlessTaken(
        andThenRefresh((one: CadOpenAssemblyInput) =>
          assemblies
            .open(one, (revision) => {
              own = revision;
            })
            .pipe(
              Effect.tap(() =>
                own === null
                  ? Effect.void
                  : preparePicks(one.threadId, own, order).pipe(
                      Effect.ignore,
                      Effect.forkIn(scope),
                    ),
              ),
            ),
        ),
      )(input);
      // A pasted link can be cancelled while the list is being saved, even without waiting for shapes.
      if (!input.openingId && !input.untilShown) return open;
      const { threadId } = input;
      return open.pipe(
        Effect.andThen(() =>
          input.untilShown && own !== null ? shown(threadId, own) : Effect.void,
        ),
        Effect.onInterrupt(() => {
          if (own === null) return Effect.void;
          const { openingId } = input;
          const cancel = openingId ? { threadId, openingId } : { threadId, revision: own };
          return assemblies.cancel(cancel).pipe(Effect.ignore({ log: true }));
        }),
      );
    });

  const compareBoth = andThenRefresh(() => Effect.void);
  const finishAdoption = (threadId: ThreadId, sent: Adoption) => {
    if (adopting.get(threadId) !== sent) return;
    adopting.delete(threadId);
    PubSub.publishUnsafe(through, threadId);
  };
  const syncAndRefresh = andThenRefresh(mirror.sync);
  const syncPart: CadPartAndRobot["Service"]["syncPart"] = Effect.fn("CadPartAndRobot.syncPart")(
    function* (input) {
      const sent = adopting.get(input.threadId);
      const sync = syncAndRefresh(input);
      if (!sent || sent.mergedAt !== input.expectedMicroversionId) return yield* sync;
      yield* sync.pipe(Effect.ensuring(Effect.sync(() => finishAdoption(input.threadId, sent))));
    },
  );
  const syncAndCompare = andThenRefresh(assemblies.sync);
  const syncRobot: CadPartAndRobot["Service"]["syncRobot"] = Effect.fn("CadPartAndRobot.syncRobot")(
    function* (input) {
      // A restart is pinned to a receipt. Comparing afterwards could pick up a later Main.
      if (input.resume) return yield* assemblies.sync(input);
      yield* syncAndCompare(input);
      // Equal versions need no new draft, but the deferred read of the
      // original shape may have failed. Retry it on Sync.
      if (input.seen !== undefined || input.merged) return;
      yield* Effect.gen(function* () {
        const { threadId } = input;
        const pair = yield* openPair(threadId);
        if (!pair || pair.manifest.source.microversionId !== pair.robot.ref.microversionId) return;
        const { source, accountId } = pair.manifest;
        yield* mirror.resumeShape({ threadId, source, accountId, onlyPending: true });
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not retry the open part's shape after syncing the robot.", {
            error,
          }),
        ),
      );
    },
  );
  const openPart = Effect.fn("CadPartAndRobot.openPart")(function* (
    input: CadImportInput,
    during: OnlyInPlaceOf["during"] = (replace) => replace,
    expectedMicroversionId?: OnlyInPlaceOf["expectedMicroversionId"],
  ) {
    const read = Effect.fnUntraced(function* ({ onlyOver, ...input }: CadImportInput) {
      const tab = parseTabUrl(input.url);
      if (startup && Option.isSome(tab)) {
        const { documentId, workspaceId, elementId } = tab.value;
        if (
          startup.source?.documentId !== documentId ||
          startup.source.workspaceId !== workspaceId ||
          startup.source.elementId !== elementId
        )
          yield* stopStartup;
      }
      const choose = priority?.threadId === input.threadId ? priority.choose : undefined;
      if (choose && Option.isSome(tab)) yield* choose(tab.value);
      // The mesh can arrive partway through a feature. Let the first
      // foreground build take over the worker with its finished prefix.
      let preparing: Fiber.Fiber<void> | undefined;
      yield* mirror
        .importPartStudio(
          input,
          onlyOver && { revision: onlyOver.draft, during, expectedMicroversionId, picked: true },
          (inputs) =>
            Effect.gen(function* () {
              preparing = yield* Effect.forkIn(
                rebuilds.preparePart({ ...inputs, threadId: input.threadId, prime: true }),
                scope,
              );
            }),
        )
        .pipe(
          Effect.onError(() => (preparing ? Fiber.interrupt(preparing) : Effect.void)),
          Effect.asVoid,
        );
    });
    yield* unlessTaken(andThenRefresh(read))(input);
  });
  /** The last `followMerge` of each thread. */
  const following = new Map<ThreadId, Fiber.Fiber<void>>();
  const followMerge: CadPartAndRobot["Service"]["followMerge"] = Effect.fn(
    "CadPartAndRobot.followMerge",
  )(function* ({ threadId, source, isPartNext = false, checked }) {
    const mergedBy = DateTime.formatIso(yield* DateTime.now);
    if (isPartNext && checked?.pendingModel) {
      const owner = yield* Effect.fiber;
      const { base, draftRevision } = checked;
      const sent = { base, draftRevision, mergedAt: source.microversionId };
      adopting.set(threadId, sent);
      // Send can be interrupted before it calls syncPart. The robot follows independently.
      owner.addObserver(() => finishAdoption(threadId, sent));
    }
    const follow = Effect.gen(function* () {
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const robot = yield* assemblies.readFrom({ threadId });
        if (robot === null || !isOn(robot, source)) return;
        const hasIt =
          robot.ref.microversionId === source.microversionId || robot.askedAt > mergedBy;
        if (hasIt) break;
        // Somebody else can have read it since, from before the merge or after it.
        yield* assemblies.sync({
          threadId,
          seen: robot.revision,
          ...(checked && { merged: { source, checked } }),
        });
      }
      if (!isPartNext) yield* compareBoth({ threadId });
    });
    const fiber = yield* follow.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not bring a CAD robot up to a merge.", { error }),
      ),
      Effect.forkIn(scope),
    );
    following.set(threadId, fiber);
  });

  /** `status` with a word about which one is older, again whenever `other` has been read anew. */
  const saying = <Status, E>(
    threadId: ThreadId,
    status: Stream.Stream<Status, E>,
    other: Stream.Stream<unknown, CadLocalError>,
    say: (status: Status, older: "part" | "robot") => Status,
  ) =>
    Stream.zipLatest(
      status,
      Stream.merge(
        // Either can be shown without knowing anything about the other.
        other.pipe(
          Stream.changesWith(sameJson),
          Stream.catchCause(() => Stream.make(null)),
          Stream.as(undefined),
        ),
        Stream.fromPubSub(through).pipe(
          Stream.filter((of) => of === threadId),
          Stream.as(undefined),
        ),
      ),
    ).pipe(
      Stream.mapEffect(([now]) =>
        Effect.map(olderOne(threadId), (older) => (older === null ? now : say(now, older))),
      ),
      Stream.changesWith<Status>(sameJson),
    );
  const partStatus: CadPartAndRobot["Service"]["partStatus"] = ({ threadId }) =>
    saying(
      threadId,
      mirror.status({ threadId }),
      assemblies
        .status({ threadId })
        .pipe(Stream.map((robot) => robot && [robot.ref, robot.syncedAt])),
      (status, older) =>
        older === "part" && status.copy !== null
          ? { ...status, copy: { ...status.copy, isOlderThanRobot: true } }
          : status,
    );
  const robotStatus: CadPartAndRobot["Service"]["robotStatus"] = ({ threadId }) =>
    saying(
      threadId,
      assemblies.status({ threadId }),
      mirror.status({ threadId }).pipe(Stream.map(({ copy }) => copy?.onshape ?? null)),
      (status, older) =>
        older === "robot" && status !== null ? { ...status, isOlderThanPart: true } : status,
    );

  const settled: CadPartAndRobot["Service"]["settled"] = Effect.fn("CadPartAndRobot.settled")(
    function* ({ threadId }) {
      // Only the first of them can set off the second.
      const follows = following.get(threadId);
      if (follows !== undefined) yield* Fiber.await(follows);
      const refreshes = running.get(threadId);
      if (refreshes !== undefined) yield* Fiber.await(refreshes);
    },
  );

  return CadPartAndRobot.of({
    settled,
    preload: Effect.fn("CadPartAndRobot.preload")((input) =>
      assemblies.preload(input, prepareLast),
    ),
    openRobot,
    syncRobot,
    openPart,
    syncPart,
    followMerge,
    partLag,
    lags,
    partStatus,
    robotStatus,
  });
});

export const layer = Layer.effect(CadPartAndRobot, make);
