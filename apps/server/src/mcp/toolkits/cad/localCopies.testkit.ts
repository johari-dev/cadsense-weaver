import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CadLocalError,
  CadRequestError,
  type CadOperation,
  OnshapeFeature,
  OnshapeUserId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as LocalCopies from "../../../cad/mirror/LocalCopies.ts";
import * as CadModels from "../../../cad/models/CadModels.ts";
import * as OnshapeBridge from "../../../cad/OnshapeBridge.ts";
import * as ServerConfig from "../../../config.ts";

export const noAssembly = Layer.succeed(CadAssemblies.CadAssemblies)({
  readFrom: () => Effect.succeed(null),
  read: () => Effect.fail(new CadRequestError({ reason: "no-assembly" })),
} as unknown as CadAssemblies.CadAssemblies["Service"]);

const hexId = (index: number) => index.toString(16).padStart(24, "0");
const accountId = OnshapeUserId.make(hexId(4));
const decodeFeatures = Schema.decodeUnknownSync(Schema.Array(OnshapeFeature));

/** A part's variables as Onshape lists them. */
export interface TestTable {
  readonly variableStudioReference: { readonly referenceElementId: string } | null;
  readonly variables: ReadonlyArray<unknown>;
  /** The Variable Studio's own rows, when the part has only some of them. */
  readonly whole?: ReadonlyArray<unknown>;
  /** It has another Variable Studio inside, so its own tab answers with a table for that one too. */
  readonly hasInside?: true;
}

/**
 * The real local copies, on disk in a folder of their own, each imported from a part given as the
 * feature list Onshape would answer with. Only Onshape and the model files are stood in for.
 */
export const importParts = Effect.fn("importParts")(function* (
  parts: ReadonlyMap<ThreadId, unknown>,
  /** What Onshape answers when asked for a part's variables, for each of them. */
  variableTables: ReadonlyArray<TestTable> = [],
  atEnd = false,
) {
  const lists = [...parts.values()];
  const calls: Array<string> = [];
  let version = 3;
  let tables = variableTables;
  const answer = (path: string): unknown => {
    const element = /\/e\/([0-9a-f]{24})/.exec(path)?.[1];
    if (path.endsWith("/currentmicroversion")) return { microversion: hexId(version) };
    if (path.endsWith("/variables")) {
      const own = tables.find(
        (table) => table.variableStudioReference?.referenceElementId === element,
      );
      return own === undefined
        ? tables.map(({ whole: _whole, hasInside: _hasInside, ...table }) => table)
        : [
            ...(own.hasInside
              ? [{ variableStudioReference: { referenceElementId: hexId(99) }, variables: [] }]
              : []),
            { variableStudioReference: null, variables: own.whole ?? own.variables },
          ];
    }
    if (path.endsWith("/elements"))
      return [
        ...lists.map((_, index) => ({
          id: hexId(index),
          name: "Sample part",
          elementType: "PARTSTUDIO",
        })),
        ...tables.flatMap(({ variableStudioReference: studio }) =>
          studio === null
            ? []
            : [{ id: studio.referenceElementId, name: "Sizes", elementType: "VARIABLESTUDIO" }],
        ),
      ];
    if (path.endsWith("/features")) {
      const features = lists.find((_, index) => hexId(index) === element);
      return {
        features,
        ...(atEnd && { rollbackIndex: decodeFeatures(features).length }),
        featureStates: {},
        serializationVersion: "1.2.26",
        libraryVersion: 3149,
      };
    }
    return [];
  };
  const context = yield* Layer.build(
    CadMirror.layer.pipe(
      Layer.provide(
        Layer.succeed(OnshapeBridge.OnshapeBridge)({
          call: (call) =>
            Effect.sync(() => {
              calls.push(call.path);
              return "accept" in call
                ? { status: 200, headers: {}, bytes: new Uint8Array() }
                : { status: 200, headers: { "x-api-version": "v17" }, body: answer(call.path) };
            }),
          session: Stream.succeed({ _tag: "signed-in", accountId, name: "Someone" }),
        }),
      ),
      Layer.provide(
        Layer.succeed(CadModels.CadModels)({
          read: () => Effect.die("The agent tools have no use for models."),
          save: ({ microversionId, source }) =>
            Effect.succeed({
              modelId: "model",
              source,
              microversionId,
              relativeUrl: "/model",
              byteLength: 1,
            }),
          dropSynced: () => Effect.void,
          keepPreview: () => Effect.die("unused"),
          syncedCopies: () => Effect.succeed([]),
          adoptSynced: () => Effect.die("unused"),
          noteFaceMakers: () => Effect.die("unused"),
          lookBatch: () => Effect.die("unused"),
          dropBatch: () => Effect.void,
          saveLocal: () => Effect.succeed(true),
          keptMilestone: () => Effect.succeed(null),
          keptMilestones: () => Effect.succeed(new Set()),
          keptChanges: Stream.empty,
          noteDraftShape: () => Effect.void,
          dropLocal: () => Effect.void,
          shapesOf: () =>
            Effect.succeed({
              onshapePath: null,
              synced: "same",
              storedAt: null,
              partsWithoutShape: 0,
              localRevision: null,
              milestoneId: null,
            }),
        }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-cad-tools-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const real = Context.get(context, CadMirror.CadMirror);
  /** Imports the part at this place in `parts`. */
  const importInto = (threadId: ThreadId, index: number, revision?: number) =>
    real.importPartStudio(
      {
        threadId,
        url: `https://cad.onshape.com/documents/${hexId(1)}/w/${hexId(2)}/e/${hexId(index)}`,
      },
      revision === undefined ? undefined : { revision, picked: true, during: (replace) => replace },
    );
  for (const [index, threadId] of [...parts.keys()].entries()) yield* importInto(threadId, index);

  /** What the user does in the panel, on the draft as it is now. */
  const editAsUser = Effect.fn("editAsUser")(function* (
    threadId: ThreadId,
    operations: ReadonlyArray<CadOperation>,
  ) {
    const { revision } = yield* real.readDraft({ threadId });
    yield* real.updateDraft({ threadId, revision, operations }, "user");
  });
  let afterAgentSaves: Effect.Effect<void, CadLocalError> = Effect.void;
  let afterAgentStarts: Effect.Effect<void> = Effect.void;
  let beforeReads: Effect.Effect<void> = Effect.void;
  const mirror = CadMirror.CadMirror.of({
    ...real,
    hasPart: (input) =>
      Effect.suspend(() => beforeReads).pipe(
        Effect.andThen(real.hasPart(input)),
        Effect.uninterruptible,
      ),
    hasSmallPart: (input) =>
      Effect.suspend(() => beforeReads).pipe(
        Effect.andThen(real.hasSmallPart(input)),
        Effect.uninterruptible,
      ),
    // As the real one, which opens the files in one go.
    readDraft: (input) =>
      Effect.suspend(() => beforeReads).pipe(
        Effect.andThen(real.readDraft(input)),
        Effect.uninterruptible,
      ),
    updateDraft: (input, author, about) =>
      real
        .updateDraft(input, author, about)
        .pipe(Effect.tap(() => afterAgentSaves.pipe(Effect.orDie))),
    startPart: (input, author) =>
      real.startPart(input, author).pipe(Effect.tap(() => afterAgentStarts)),
  });
  return {
    mirror,
    /** Paths asked of Onshape so far. */
    calls,
    editAsUser,
    importInto,
    /** Someone changes only the Variable Studio in Onshape, and the user syncs. */
    syncTables: (
      threadId: ThreadId,
      changed: ReadonlyArray<TestTable>,
      discardRevision?: number,
    ) => {
      version += 100;
      tables = changed;
      return real.sync({ threadId, ...(discardRevision !== undefined && { discardRevision }) });
    },
    /** Onshape has other features now, such as after a merge, and the user syncs. */
    syncFeatures: Effect.fn("syncFeatures")(function* (
      threadId: ThreadId,
      features: unknown,
      edits: "keep" | "discard" = "discard",
    ) {
      version += 100;
      lists[[...parts.keys()].indexOf(threadId)] = features;
      const { revision } = yield* real.readDraft({ threadId });
      yield* real.sync({
        threadId,
        ...(edits === "keep" ? { keep: { revision } } : { discardRevision: revision }),
      });
    }),
    /** Adds every feature as the user, for a draft whose base has none of them. */
    drawAsUser: (threadId: ThreadId, features: unknown) => {
      const list = decodeFeatures(features);
      return editAsUser(
        threadId,
        list.map((feature, index) => ({
          _tag: "add-feature",
          feature,
          afterFeatureId: list[index - 1]?.featureId ?? null,
        })),
      );
    },
    /** Saves this over the thread's working file, as an agent's own file tools can. */
    overwriteWorkingFile: Effect.fn("overwriteWorkingFile")(function* (
      threadId: ThreadId,
      text: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = Context.get(context, ServerConfig.ServerConfig);
      const files = LocalCopies.filesDirectory(path, stateDir, threadId);
      yield* fs.writeFileString(path.join(files, "working", "features.json"), text);
    }, Effect.provide(NodeServices.layer)),
    /** Runs between the start of a part and whatever the tool does next. */
    afterAgentStarts: (effect: Effect.Effect<void>) => {
      afterAgentStarts = effect;
    },
    /** Runs between an agent's save and whatever the tool does next. */
    /** Happens before each time a draft is read, and cannot be cut off. */
    beforeReads: (effect: Effect.Effect<void>) => {
      beforeReads = effect;
    },
    afterAgentSaves: (effect: Effect.Effect<void, CadLocalError>) => {
      afterAgentSaves = effect;
    },
  };
});
