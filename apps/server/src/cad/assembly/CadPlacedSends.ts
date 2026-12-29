import {
  type CadAssembly,
  type CadDraft,
  type CadLocalError,
  type CadPlacedOn,
  type CadPlacedPart,
  type CadPlacing,
  CadRequestError,
  type CadThreadInput,
  type OnshapeFeatureId,
  type OnshapeMicroversionId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { CanMate } from "../enabled.ts";
import { mateProblem } from "../mates/previewMate.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { sameJson } from "../mirror/featureList.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadPartAndRobot from "./CadPartAndRobot.ts";
import * as CadPlacedDrawing from "./CadPlacedDrawing.ts";
import * as CadPlacedParts from "./CadPlacedParts.ts";
import { type DraftBody, draftBodies } from "./draftBodies.ts";
import { placeOf } from "./readAssembly.ts";

type Snapshot = Pick<CadPlacing, "parts" | "mates">;
type OnRobot = CadThreadInput & { readonly on: CadPlacedOn };

/** What a send needs to know about placed parts and the assembly they are on. Never writes to Onshape. */
export class CadPlacedSends extends Context.Service<
  CadPlacedSends,
  {
    /**
     * The parts to send, each as the draft names it at that revision or `draft-changed`, which are those that the user saw or `places-changed`. `robot` is the assembly as the
     * user knows it, and `bodies` are those of the
     * draft if any of its parts is placed, as they are here. Fails with `placed-part-gone` without its part.
     */
    readonly take: (
      input: CadThreadInput &
        Pick<CadPlacing, "on" | "revision"> & { readonly draftRevision: number },
    ) => Effect.Effect<
      {
        readonly assembly: string;
        readonly robot: Pick<CadAssembly, "sources" | "pieces">;
        /** The version of the document that `robot` is from. */
        readonly robotAt: OnshapeMicroversionId;
        readonly parts: ReadonlyArray<CadPlacedPart>;
        readonly mates?: NonNullable<CadPlacing["mates"]>;
        readonly bodies: ReadonlyArray<DraftBody>;
        /** As in `CadPlacedDrawing.inDraft`. */
        readonly isWhole: boolean;
      },
      CadLocalError
    >;
    /**
     * The open assembly, if there are copies of the thread's own part on it. They can only be sent while that
     * part is in the same document, so it must not go for good to another one.
     */
    readonly copiesOn: (input: CadThreadInput) => Effect.Effect<CadPlacedOn | null, CadLocalError>;
    /** As in `CadAssemblies`. */
    readonly studioFor: CadAssemblies.CadAssemblies["Service"]["studioFor"];
    readonly holdDrawing: CadAssemblies.CadAssemblies["Service"]["holdDrawing"];
    readonly keepSentDrawing: (
      input: Parameters<CadAssemblies.CadAssemblies["Service"]["keepSentDrawing"]>[0],
    ) => Effect.Effect<void>;
    /** As in `CadPlacedParts`. */
    readonly whileAsSeen: CadPlacedParts.CadPlacedParts["Service"]["whileAsSeen"];
    /** Whether they are all still placed, where they were, and held to the same. */
    readonly areAsTaken: (input: OnRobot & Snapshot) => Effect.Effect<boolean, CadLocalError>;
    /** Runs `work` while they stay as in `areAsTaken`, or fails with `places-changed`. */
    readonly whileAsTaken: <A, E>(
      input: OnRobot & Snapshot,
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | CadLocalError>;

    /**
     * The draft's bodies as they are here, to find the ones that get a name. None when this computer has no
     * shape of the clicked draft.
     */
    readonly draftBodies: (
      input: CadThreadInput & { readonly draft: CadDraft },
    ) => Effect.Effect<ReadonlyArray<DraftBody>, CadLocalError>;
    /** The bodies of a shape that Onshape made, in the order of these features. */
    readonly bodiesIn: (input: {
      readonly modelId: string;
      readonly buildOrder: ReadonlyArray<OnshapeFeatureId>;
    }) => Effect.Effect<ReadonlyArray<DraftBody>, CadLocalError>;
    /** As in `CadAssemblies`. Never in the way of a send. */
    readonly expectShape: (
      input: Parameters<CadAssemblies.CadAssemblies["Service"]["expectShape"]>[0],
    ) => Effect.Effect<void>;
    /** As in `CadPlacedParts`. */
    readonly rename: CadPlacedParts.CadPlacedParts["Service"]["rename"];
    /** Reads the assembly again if it is still open, without waiting for it. */
    readonly refresh: (input: OnRobot) => Effect.Effect<void>;
    /** As in `CadPlacedParts`, and reads the assembly again, which has them now. */
    readonly settle: CadPlacedParts.CadPlacedParts["Service"]["settle"];
  }
>()("t3/cad/assembly/CadPlacedSends") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const canMate = yield* CanMate;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
  const placed = yield* CadPlacedParts.CadPlacedParts;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

  const take: CadPlacedSends["Service"]["take"] = Effect.fn("CadPlacedSends.take")(function* ({
    threadId,
    on,
    revision,
    draftRevision,
  }) {
    const now = yield* placed.read({ threadId });
    if (now.revision !== revision || !sameJson(now.on, on))
      return yield* new CadRequestError({ reason: "places-changed" });
    const { assembly } = yield* assemblies.read({ threadId });
    // Another one was opened just now.
    if (!sameJson(placeOf(assembly), on))
      return yield* new CadRequestError({ reason: "places-changed" });
    if (now.mates?.length) {
      if (!canMate) return yield* new CadRequestError({ reason: "not-holdable" });
      for (const mate of now.mates) {
        const reason = mateProblem(
          assembly,
          { parts: now.parts, mates: now.mates.filter((m) => m !== mate) },
          mate,
        );
        if (reason) return yield* new CadRequestError({ reason });
      }
    }
    const { parts, bodies, isWhole } = yield* drawing.inDraft({
      threadId,
      parts: now.parts,
      draftRevision,
    });
    if (parts.length < now.parts.length)
      return yield* new CadRequestError({ reason: "placed-part-gone" });
    const { name, sources, pieces, ref } = assembly;
    const robot = { sources, pieces };
    return {
      assembly: name,
      robot,
      robotAt: ref.microversionId,
      ...(now.mates && { mates: now.mates }),
      parts,
      bodies,
      isWhole,
    };
  });

  const copiesOn: CadPlacedSends["Service"]["copiesOn"] = (input) =>
    placed.read(input).pipe(
      Effect.map(({ on, parts }) => (parts.some(({ part }) => part._tag === "draft") ? on : null)),
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-assembly",
        () => Effect.succeed(null),
      ),
    );

  /** Extra loose parts can wait for the next click. A new mate can move a part in this one. */
  const isStill =
    ({ parts, mates = [] }: Snapshot) =>
    (list: Snapshot) => {
      if (!sameJson(mates, list.mates ?? [])) return false;
      const now = new Map(list.parts.map((part) => [part.placedId, part] as const));
      return parts.every(({ placedId, place, hold = null }) => {
        const part = now.get(placedId);
        return (
          part !== undefined && sameJson(part.place, place) && sameJson(part.hold ?? null, hold)
        );
      });
    };
  const areAsTaken: CadPlacedSends["Service"]["areAsTaken"] = (input) =>
    Effect.map(placed.snapshotOn(input), isStill(input));
  const whileAsTaken: CadPlacedSends["Service"]["whileAsTaken"] = (input, work) =>
    placed.whileRight({ ...input, isRight: isStill(input) }, work);

  const bodiesOfDraft: CadPlacedSends["Service"]["draftBodies"] = (input) =>
    rebuilds.headerForSend(input).pipe(
      Effect.map((header) => {
        const { workingFeatures, historySince, placementSince = historySince } = input.draft;
        const order = workingFeatures.map(({ featureId }) => featureId);
        return header ? draftBodies(header, order, placementSince) : [];
      }),
    );

  const bodiesIn: CadPlacedSends["Service"]["bodiesIn"] = ({ modelId, buildOrder }) =>
    readModelHeader(cadModelPath(path, stateDir, modelId)).pipe(
      Effect.map((header) => draftBodies(header, buildOrder, 0)),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.catch((cause) =>
        Effect.logError("Could not read the shape of a CAD batch.", { cause }).pipe(
          Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
        ),
      ),
    );

  const refresh: CadPlacedSends["Service"]["refresh"] = ({ threadId, on }) =>
    assemblies.read({ threadId }).pipe(
      Effect.flatMap(({ assembly }) =>
        sameJson(placeOf(assembly), on) ? together.syncRobot({ threadId }) : Effect.void,
      ),
      // Then the user sees it as it was until they sync, and loses nothing.
      Effect.catch((error) =>
        Effect.logWarning("Did not sync the assembly for a send.", { error }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  const settle: CadPlacedSends["Service"]["settle"] = Effect.fn("CadPlacedSends.settle")(
    function* (input) {
      const { threadId, on } = input;
      yield* placed.settle(input);
      yield* refresh({ threadId, on });
    },
  );

  const expectShape: CadPlacedSends["Service"]["expectShape"] = Effect.fn(
    "CadPlacedSends.expectShape",
  )((input) => assemblies.expectShape(input), Effect.ignore({ log: true }));

  return CadPlacedSends.of({
    take,
    copiesOn,
    studioFor: assemblies.studioFor,
    expectShape,
    holdDrawing: assemblies.holdDrawing,
    keepSentDrawing: Effect.fn("CadPlacedSends.keepSentDrawing")(
      (input) => assemblies.keepSentDrawing(input),
      Effect.ignore({ log: true }),
    ),
    whileAsSeen: placed.whileAsSeen,
    areAsTaken,
    whileAsTaken,
    rename: placed.rename,
    draftBodies: bodiesOfDraft,
    bodiesIn,
    refresh,
    settle,
  });
});

export const layer = Layer.effect(CadPlacedSends, make);
