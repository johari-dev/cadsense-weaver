import {
  type CadAssembly,
  type CadBatch,
  type CadLocalError,
  type CadPlacedOn,
  type CadPlacedPart,
  type CadPlacing,
  CadRequestError,
  type CadThreadInput,
  type OnshapeFeatureId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { sameJson } from "../mirror/featureList.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadPlacedDrawing from "./CadPlacedDrawing.ts";
import * as CadPlacedParts from "./CadPlacedParts.ts";
import { type DraftBody, draftBodies } from "./draftBodies.ts";
import { placeOf } from "./readAssembly.ts";

type OnRobot = CadThreadInput & { readonly on: CadPlacedOn };

/** What a send needs to know about placed parts and the assembly they are on. Never writes to Onshape. */
export class CadPlacedSends extends Context.Service<
  CadPlacedSends,
  {
    /**
     * The parts to send, which are those that the user saw or `places-changed`. `robot` is the assembly as the
     * user knows it, and `bodies` are those of the
     * draft if any of its parts is placed, as they are here. Fails with `placed-part-gone` without its part.
     */
    readonly take: (input: CadThreadInput & Pick<CadPlacing, "on" | "revision">) => Effect.Effect<
      {
        readonly assembly: string;
        readonly robot: Pick<CadAssembly, "sources" | "pieces">;
        readonly parts: ReadonlyArray<CadPlacedPart>;
        readonly bodies: ReadonlyArray<DraftBody>;
      },
      CadLocalError
    >;
    /** Whether they are all still placed, where they were. */
    readonly areAsTaken: (
      input: OnRobot & { readonly parts: ReadonlyArray<CadPlacedPart> },
    ) => Effect.Effect<boolean, CadLocalError>;

    /** The bodies of a shape that Onshape made, in the order of these features. */
    readonly bodiesIn: (input: {
      readonly modelId: string;
      readonly buildOrder: ReadonlyArray<OnshapeFeatureId>;
    }) => Effect.Effect<ReadonlyArray<DraftBody>, CadLocalError>;
    /**
     * A merge gave features of the draft these ids. Call `adoptIds` when the draft has them. Also for parts
     * that were placed after the send, or on another assembly than `on`, which is open by now.
     */
    readonly rename: (
      input: CadThreadInput & {
        readonly on: CadPlacedOn | null;
        readonly featureIds: CadBatch["featureIds"];
      },
    ) => Effect.Effect<void, CadLocalError>;
    readonly adoptIds: (input: CadThreadInput) => Effect.Effect<void, CadLocalError>;
    /** As in `CadPlacedParts`, and reads the assembly again, which has them now. */
    readonly settle: CadPlacedParts.CadPlacedParts["Service"]["settle"];
  }
>()("t3/cad/assembly/CadPlacedSends") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
  const placed = yield* CadPlacedParts.CadPlacedParts;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

  const take: CadPlacedSends["Service"]["take"] = Effect.fn("CadPlacedSends.take")(function* ({
    threadId,
    on,
    revision,
  }) {
    yield* drawing.adoptIds({ threadId });
    const now = yield* placed.read({ threadId });
    if (now.revision !== revision || !sameJson(now.on, on))
      return yield* new CadRequestError({ reason: "places-changed" });
    const { assembly } = yield* assemblies.read({ threadId });
    const { parts } = now;
    const ofDraft = parts.filter(({ part }) => part._tag === "draft");
    const bodies = ofDraft.length === 0 ? [] : yield* drawing.bodies({ threadId });
    if (ofDraft.some(({ part }) => !bodies.some((body) => sameJson(body.part, part))))
      return yield* new CadRequestError({ reason: "placed-part-gone" });
    const { name, sources, pieces } = assembly;
    return { assembly: name, robot: { sources, pieces }, parts, bodies };
  });

  const areAsTaken: CadPlacedSends["Service"]["areAsTaken"] = Effect.fn(
    "CadPlacedSends.areAsTaken",
  )(function* ({ parts, ...onRobot }) {
    const now = new Map(
      (yield* placed.partsOn(onRobot)).map((part) => [part.placedId, part] as const),
    );
    return parts.every((part) => sameJson(now.get(part.placedId) ?? null, part));
  });

  const bodiesIn: CadPlacedSends["Service"]["bodiesIn"] = ({ modelId, buildOrder }) =>
    readModelHeader(cadModelPath(path, stateDir, modelId)).pipe(
      Effect.map((header) => draftBodies(header, buildOrder)),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.catch((cause) =>
        Effect.logError("Could not read the shape of a CAD batch.", { cause }).pipe(
          Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
        ),
      ),
    );

  /** Null without one. */
  const openRobot = (threadId: ThreadId) =>
    assemblies.read({ threadId }).pipe(
      Effect.map(({ assembly }) => placeOf(assembly)),
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-assembly",
        () => Effect.succeed(null),
      ),
    );

  const rename: CadPlacedSends["Service"]["rename"] = Effect.fn("CadPlacedSends.rename")(
    function* ({ threadId, on: sentTo, featureIds }) {
      const open = yield* openRobot(threadId);
      for (const on of sameJson(open, sentTo) ? [open] : [open, sentTo])
        if (on !== null) yield* placed.rename({ threadId, on, featureIds });
    },
  );

  const adoptIds: CadPlacedSends["Service"]["adoptIds"] = Effect.fn("CadPlacedSends.adoptIds")(
    function* ({ threadId }) {
      if ((yield* openRobot(threadId)) !== null) yield* drawing.adoptIds({ threadId });
    },
  );

  const settle: CadPlacedSends["Service"]["settle"] = Effect.fn("CadPlacedSends.settle")(
    function* ({ threadId, on, sent }) {
      yield* placed.settle({ threadId, on, sent });
      // Without it they are gone from the screen until the user syncs, but nothing is lost.
      yield* openRobot(threadId).pipe(
        Effect.flatMap((open) =>
          sameJson(open, on) ? assemblies.sync({ threadId }) : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning("Did not sync the assembly after a merge.", { error }),
        ),
        Effect.forkIn(scope),
      );
    },
  );

  return CadPlacedSends.of({
    take,
    areAsTaken,
    rename,
    adoptIds,
    bodiesIn,
    settle,
  });
});

export const layer = Layer.effect(CadPlacedSends, make);
