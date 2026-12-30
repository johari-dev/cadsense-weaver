import {
  type CadAssemblyPiece,
  type CadDraft,
  type CadDraftDrawing,
  type CadLocalError,
  type CadLocalResult,
  type CadLocalRebuild,
  type CadPlace,
  type CadPlacedPart,
  CadRequestError,
  type CadThreadInput,
  type ThreadId,
} from "@t3tools/contracts";
import { combined, pieceId } from "@t3tools/shared/cadAssembly";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import type { BranchPreview, DraftStatus } from "../batch/CadBatches.ts";
import { sameOutlines } from "../local/sameOutlines.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { mateTargets as targetsOf, type MateTarget } from "../mates/mateTargets.ts";
import { solvePositions } from "../mates/solvePositions.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import { sameJson } from "../mirror/featureList.ts";
import * as CadModels from "../models/CadModels.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { openModel, readMesh, readModelHeader } from "../models/readModelHeader.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadPlacedParts from "./CadPlacedParts.ts";
import { asInDraft, type Box, boxAt, type DraftBody, draftBodies } from "./draftBodies.ts";

/**
 * Has the parts that were placed on a thread's assembly drawn with it, each in the shape it has now.
 * `CadAssemblyStatus.robot` says which of them are in its file. The others have no shape at the moment, such
 * as a part that the draft no longer makes. Never contacts Onshape.
 */
export class CadPlacedDrawing extends Context.Service<
  CadPlacedDrawing,
  {
    /**
     * The bodies of the draft, rebuilt as it is now. One without `part` cannot be placed. Empty without an open
     * part.
     */
    readonly bodies: (
      input: CadThreadInput,
    ) => Effect.Effect<ReadonlyArray<DraftBody>, CadLocalError>;
    /**
     * Where pieces of the robot and placed parts are: their place, and the box around them in meters, which
     * is too large for one that is turned. Those that are not drawn are left out, which during a sync is all.
     */
    readonly whereabouts: (
      input: CadThreadInput & { readonly ids: ReadonlyArray<string> },
    ) => Effect.Effect<ReadonlyArray<Whereabouts>, CadLocalError>;
    /** The geometry of one drawn occurrence, as it lies now. Null while the drawing is behind. */
    readonly mateTargets: (
      input: CadThreadInput & {
        readonly id: string;
        readonly revision?: number;
        readonly forPicture?: "moving" | "fixed";
      },
    ) => Effect.Effect<MateGeometry | null, CadLocalError>;
    /**
     * These parts as the draft names them now, without those that it does not make, and its bodies, which are
     * rebuilt for it if any of them is a part of the draft. Fails with `draft-changed` unless all of that is of
     * this revision.
     */
    readonly inDraft: (
      input: CadThreadInput & {
        readonly parts: ReadonlyArray<CadPlacedPart>;
        readonly draftRevision: number;
      },
    ) => Effect.Effect<
      {
        readonly parts: ReadonlyArray<CadPlacedPart>;
        readonly bodies: ReadonlyArray<DraftBody>;
        /** This is how the draft looks. False when this computer could not build all of its changes. */
        readonly isWhole: boolean;
      },
      CadLocalError
    >;
    /** The bodies of just this rebuild, or `draft-changed` if the draft has gone on. For a stopped build, includeSynced can supply the last synced bodies. */
    readonly bodiesIn: (
      input: CadThreadInput & {
        readonly result: Pick<CadLocalResult, "draftRevision" | "modelId" | "stop">;
        readonly includeSynced?: boolean;
      },
    ) => Effect.Effect<ReadonlyArray<DraftBody>, CadLocalError>;
    /** The bodies of the draft at that revision, or `draft-changed`. */
    readonly bodiesAt: (
      input: CadThreadInput & { readonly draftRevision: number },
    ) => Effect.Effect<ReadonlyArray<DraftBody>, CadLocalError>;
    /** Once, with the draft rebuilt as it is now if one of its parts is placed. */
    readonly draw: (input: CadThreadInput) => Effect.Effect<void, CadLocalError>;
    /** Reuses the panel's drawing or builds one locally, even without a subscriber. */
    readonly latestDraft: (
      input: CadThreadInput,
    ) => Effect.Effect<CadDraftDrawing | null, CadLocalError>;
    /** Adds a separate draft drawing for the open assembly without delaying the part. */
    readonly withDraft: (
      input: CadThreadInput,
      results: Stream.Stream<DraftStatus>,
      previewFor?: (
        threadId: ThreadId,
        draftRevision: number,
      ) => Stream.Stream<BranchPreview | null>,
    ) => Stream.Stream<CadLocalRebuild>;
    /** Keeps placed parts drawn through edits and syncs of the assembly. */
    readonly follow: (input: CadThreadInput) => Stream.Stream<never>;
  }
>()("t3/cad/assembly/CadPlacedDrawing") {}

export interface MateGeometry {
  readonly name: string;
  readonly modelId: string;
  readonly draft?: Pick<CadDraftDrawing, "baseModelId" | "draftRevision" | "exact"> & {
    /** The draft replaced the body or its pose, so synced connector frames no longer apply. */
    readonly replaced: boolean;
  };
  readonly placingRevision: number;
  /** Boxes of the other pieces from this same snapshot, for a moving part. */
  readonly others?: ReadonlyArray<Whereabouts>;
  /** The occurrence, then the mesh as drawn (including its placement inside the source part). */
  readonly place: CadPlace;
  readonly transform: CadPlace;
  readonly bounds: Box;
  readonly hasEdges: boolean;
  readonly targets: ReadonlyArray<MateTarget>;
}

export interface Whereabouts extends Box {
  readonly id: string;
  readonly name: string;
  readonly place: CadPlace;
}

const isOfDraft = ({ part }: CadPlacedPart) => part._tag === "draft";

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const placed = yield* CadPlacedParts.CadPlacedParts;
  const mirror = yield* CadMirror.CadMirror;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const models = yield* CadModels.CadModels;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const drawing = yield* KeyedLock.make<ThreadId>();

  /**
   * The bodies of the open part as rebuilt here, also when that is not of the newest edit yet. As Onshape had
   * them at the last sync only if this computer could not build it. Null without a part or without a shape.
   */
  const bodiesOf = Effect.fn("CadPlacedDrawing.bodiesOf")(
    function* (threadId: ThreadId, result: Pick<CadLocalResult, "modelId" | "stop"> | null) {
      const {
        manifest,
        workingFeatures,
        baseFeatures,
        historySince,
        placementSince: since = historySince,
        revision,
        operations,
        variableChanges,
        partLooks = [],
      } = yield* mirror.readDraft({ threadId });
      const synced =
        manifest === null
          ? Effect.succeed(null)
          : models.read({ threadId, source: { _tag: "synced", base: manifest.source } }).pipe(
              Effect.map(({ modelId }) => modelId),
              Effect.orElseSucceed(() => null),
            );
      // Built to the end and without a shape, it has no bodies any more.
      const isEmpty = result !== null && result.stop === null && result.modelId === null;
      const modelId = isEmpty ? null : (result?.modelId ?? (yield* synced));
      if (modelId === null) return null;
      const header = yield* readModelHeader(cadModelPath(path, stateDir, modelId)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      const order = workingFeatures.map(({ featureId }) => featureId);
      const isUnchanged =
        operations.length === 0 && variableChanges.length === 0 && partLooks.length === 0;
      const isBuilt = result !== null && result.stop === null && result.modelId === modelId;
      return {
        modelId,
        isWhole: isBuilt || (isUnchanged && result?.modelId !== modelId),
        revision,
        since,
        fromOnshape: new Set(baseFeatures.map(({ featureId }) => featureId)),
        bodies: draftBodies(header, order, since),
      };
    },
    // The other parts are drawn without it.
    Effect.catch((cause) =>
      Effect.logWarning("Could not look into the shape of a CAD draft.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  /** The parts that the bodies are of, or are none of the draft, each with the id of its body if it is one. */
  const foundIn = Effect.fn("CadPlacedDrawing.foundIn")(function* (
    threadId: ThreadId,
    parts: ReadonlyArray<CadPlacedPart>,
    draft: Effect.Success<ReturnType<typeof bodiesOf>>,
  ) {
    const newIds = yield* placed.newIds({ threadId });
    return parts.flatMap((one) => {
      if (one.part._tag === "known") return [{ ...one, partId: one.part.partId }];
      const part = draft && asInDraft(one.part, draft, newIds);
      const body = part && draft?.bodies.find((body) => sameJson(body.part, part));
      return part && body ? [{ ...one, part, partId: body.partId }] : [];
    });
  });

  const drawAs = Effect.fn("CadPlacedDrawing.drawAs")(
    function* (threadId: ThreadId, result: CadLocalResult | null) {
      const { on, parts } = yield* placed.read({ threadId });
      const draft = parts.some(isOfDraft) ? yield* bodiesOf(threadId, result) : null;
      const shapes: Array<string> = [];
      const pieces: Array<CadAssemblyPiece> = [];
      for (const { placedId, part, name, place, partId } of yield* foundIn(
        threadId,
        parts,
        draft,
      )) {
        const modelId =
          part._tag === "known"
            ? yield* assemblies.shapeOf({ threadId, source: part.source })
            : (draft?.modelId ?? null);
        if (modelId === null) continue;
        if (!shapes.includes(modelId)) shapes.push(modelId);
        pieces.push({
          path: [placedId],
          name,
          kind: "part",
          state: "shown",
          isHidden: false,
          transform: place,
          shape: { source: shapes.indexOf(modelId), partId },
        });
      }
      yield* assemblies.drawWith({ threadId, on, extra: { pieces, shapes } });
    },
    // The list is read when its turn comes, so an older drawing never ends after a newer one.
    (effect, threadId) => drawing.withLock(threadId, effect),
  );

  const storageFailed = (cause: unknown) =>
    Effect.logError("Could not read a robot's file.", { cause }).pipe(
      Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
    );
  const currentDrawing = Effect.fn("CadPlacedDrawing.currentDrawing")(function* (
    threadId: ThreadId,
    ids: ReadonlyArray<string> | null,
    draft?: CadDraftDrawing | null,
  ) {
    const status = Option.getOrNull(
      Option.flatten(
        yield* assemblies
          .status({ threadId })
          .pipe(Stream.map(Option.fromNullishOr), Stream.runHead),
      ),
    );
    const { assembly, revision } = yield* assemblies.read({ threadId });
    const { parts, revision: placingRevision } = yield* placed.read({ threadId });
    const { modelId } = yield* assemblies.readModel({
      threadId,
      ...(draft && { draftModelId: draft.modelId }),
    });
    // During a sync the file is still of the robot before it, whose pieces were in other places.
    if (
      status?.robot?.modelId !== (draft?.baseModelId ?? modelId) ||
      status.robot.revision !== revision ||
      (draft && draft.modelId !== modelId)
    )
      return null;
    // It can have parts as they were, with another size by now, though their new shape may be here already.
    if (status.robot.isUnconfirmed) return null;
    const model = yield* openModel(cadModelPath(path, stateDir, modelId)).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.catch(storageFailed),
    );
    const places = new Map([
      ...assembly.pieces.map(({ path, transform }) => [pieceId(path), transform] as const),
      ...(draft?.moved ?? []).map(({ id, place }) => [id, place] as const),
      ...parts.map(({ placedId, place }) => [placedId, place] as const),
    ]);
    const own = new Map(status.robot.placed.map((one) => [one.placedId, one.own]));
    const wanted = ids && new Set(ids);
    const pieces = model.header.parts.flatMap((part) => {
      const id = part.partId;
      const place = places.get(id);
      if (!place || (wanted && !wanted.has(id))) return [];
      const transform = own.has(id) ? combined(place, own.get(id)!) : part.transform;
      return [{ part: { ...part, transform }, place, mesh: model.header.meshes[part.mesh]! }];
    });
    return { assembly, model, modelId, revision, pieces, parts, placingRevision };
  });

  const boxesOf = (
    drawn: NonNullable<Effect.Success<ReturnType<typeof currentDrawing>>>,
    except?: string,
  ) =>
    drawn.pieces
      .filter(({ part }) => part.partId !== except)
      .map(({ part, place, mesh }) => ({
        id: part.partId,
        name: part.name,
        place,
        ...boxAt(part.transform, mesh.bounds),
      }));
  const whereabouts: CadPlacedDrawing["Service"]["whereabouts"] = Effect.fn(
    "CadPlacedDrawing.whereabouts",
  )(function* ({ threadId, ids }) {
    const drawn = yield* currentDrawing(threadId, ids);
    return drawn ? boxesOf(drawn) : [];
  }, Effect.scoped);

  /** Null without an open part, and when it could not be tried. */
  const rebuilt = (threadId: ThreadId) =>
    rebuilds.rebuild({ threadId }).pipe(Effect.orElseSucceed(() => null));

  const draw: CadPlacedDrawing["Service"]["draw"] = Effect.fn("CadPlacedDrawing.draw")(function* ({
    threadId,
  }) {
    const { parts } = yield* placed.read({ threadId });
    yield* drawAs(threadId, parts.some(isOfDraft) ? yield* rebuilt(threadId) : null);
  });

  const bodies: CadPlacedDrawing["Service"]["bodies"] = Effect.fn("CadPlacedDrawing.bodies")(
    function* ({ threadId }) {
      return (yield* bodiesOf(threadId, yield* rebuilt(threadId)))?.bodies ?? [];
    },
  );

  /** What the draft makes at that revision. */
  const drawnAt = Effect.fn("CadPlacedDrawing.drawnAt")(function* (
    threadId: ThreadId,
    draftRevision: number,
  ) {
    const result = yield* rebuilt(threadId);
    const draft = yield* bodiesOf(threadId, result);
    const built = result?.draftRevision ?? draftRevision;
    if (built !== draftRevision || (draft && draft.revision !== draftRevision))
      return yield* new CadRequestError({ reason: "draft-changed" });
    return draft;
  });

  const openDraft = (threadId: ThreadId) =>
    mirror.readDraft({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(null),
      ),
    );
  const mateTargets: CadPlacedDrawing["Service"]["mateTargets"] = Effect.fn(
    "CadPlacedDrawing.mateTargets",
  )(function* ({ threadId, id, revision, forPicture }) {
    // A draft file can be evicted during lookup. A failed lookup is not permission
    // to fall back to the synced assembly.
    const lookup = yield* latestDraft({ threadId }).pipe(Effect.option);
    if (Option.isNone(lookup)) return null;
    const drawing = lookup.value;
    const drawn = yield* currentDrawing(
      threadId,
      forPicture === "moving" ? null : [id],
      drawing,
    ).pipe(
      Effect.catchIf(
        () => drawing !== null,
        () => Effect.succeed(null),
      ),
    );
    if (!drawn || (revision !== undefined && revision !== drawn.revision)) return null;
    const piece = drawn.pieces.find((one) => one.part.partId === id);
    if (!piece) return null;
    let { model } = drawn;
    let { part } = piece;
    // Without an open panel the assembled file can still have a previous rebuild. Resolve a draft
    // copy from the current body, with exactly the placement the drawing uses, or give no targets.
    const copy = drawn.parts.find((one) => one.placedId === id);
    if (copy && isOfDraft(copy)) {
      const result = yield* rebuilt(threadId);
      const draft = yield* bodiesOf(threadId, result);
      if (!draft?.isWhole || (result && result.draftRevision !== draft.revision)) return null;
      const [found] = yield* foundIn(threadId, [copy], draft);
      if (!found) return null;
      model = yield* openModel(cadModelPath(path, stateDir, draft.modelId)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.catch(storageFailed),
      );
      const body = model.header.parts.find((one) => one.partId === found.partId);
      if (!body) return null;
      part = { ...body, transform: combined(copy.place, body.transform) };
    }
    const shape = yield* readMesh(model, model.header.meshes[part.mesh]!).pipe(
      Effect.catch(storageFailed),
    );
    // A picture uses the assembled file. A rebuild during drawing can have left an older mesh
    // there, even if its bounding box and the number of faces are unchanged.
    if (forPicture && model !== drawn.model) {
      if (!sameJson(part.transform, piece.part.transform)) return null;
      const visible = yield* readMesh(drawn.model, piece.mesh).pipe(Effect.catch(storageFailed));
      for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
        const values = shape[key];
        const previous = visible[key];
        if (values.length !== previous.length || !values.every((n, i) => n === previous[i]))
          return null;
      }
    }
    // A partial rebuild can leave old bodies in the file. Only an explicit replacement
    // gives us a pick on an edited source, including a copy placed from the synced list.
    const draft = yield* openDraft(threadId);
    const tab = draft?.manifest?.source;
    const replaced = drawing?.replacements.some((one) => one.id === id) ?? false;
    if (drawing) {
      if (!draft || !tab || !editedTab(draft) || draft.revision !== drawing.draftRevision)
        return null;
      const current = yield* assemblies
        .readDraftDrawing({
          threadId,
          tab,
          baseModelId: drawing.baseModelId,
          draftRevision: draft.revision,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (!sameJson(current, drawing)) return null;
    }
    if (!replaced && tab && draft && (draft.workingFilesProblem !== null || editedTab(draft))) {
      const { pieces, sources, ref } = drawn.assembly;
      const shape = pieces.find((one) => pieceId(one.path) === id)?.shape;
      const source =
        copy?.part._tag === "known" ? copy.part.source : shape && sources[shape.source];
      if (
        source?.versionId === null &&
        source.documentId === tab.documentId &&
        source.elementId === tab.elementId &&
        ref.workspaceId === tab.workspaceId
      )
        return null;
    }
    return {
      modelId: drawn.modelId,
      ...(drawing && {
        draft: {
          baseModelId: drawing.baseModelId,
          draftRevision: drawing.draftRevision,
          exact: drawing.exact,
          replaced: replaced || !!drawing.moved?.some((one) => one.id === id),
        },
      }),
      placingRevision: drawn.placingRevision,
      ...(forPicture === "moving" && { others: boxesOf(drawn, id) }),
      place: piece.place,
      transform: part.transform,
      bounds: model.header.meshes[part.mesh]!.bounds,
      name: piece.part.name,
      hasEdges: part.edgeIds.length > 0 && part.edgeIds.every(Boolean),
      targets: targetsOf(shape, part),
    };
  }, Effect.scoped);

  const bodiesAt: CadPlacedDrawing["Service"]["bodiesAt"] = ({ threadId, draftRevision }) =>
    drawnAt(threadId, draftRevision).pipe(Effect.map((draft) => draft?.bodies ?? []));

  const bodiesIn: CadPlacedDrawing["Service"]["bodiesIn"] = ({ threadId, result, includeSynced }) =>
    result.modelId === null && !(includeSynced && result.stop)
      ? Effect.succeed([])
      : bodiesOf(threadId, result).pipe(
          Effect.filterOrFail(
            (draft) => draft === null || draft.revision === result.draftRevision,
            () => new CadRequestError({ reason: "draft-changed" }),
          ),
          Effect.map((draft) => draft?.bodies ?? []),
        );

  const inDraft: CadPlacedDrawing["Service"]["inDraft"] = Effect.fn("CadPlacedDrawing.inDraft")(
    function* ({ threadId, parts, draftRevision }) {
      if (!parts.some(isOfDraft)) return { parts, bodies: [], isWhole: true };
      const draft = yield* drawnAt(threadId, draftRevision);
      const found = yield* foundIn(threadId, parts, draft);
      return {
        parts: found.map(({ partId: _, ...part }) => part),
        bodies: draft?.bodies ?? [],
        isWhole: draft?.isWhole ?? false,
      };
    },
  );

  const editedTab = (draft: CadDraft) =>
    draft.workingFilesProblem === null &&
    (draft.operations.length || draft.variableChanges.length || draft.partLooks?.length)
      ? draft.manifest?.source
      : undefined;

  const sizeOnly = (draft: CadDraft) =>
    draft.variableChanges.length > 0 && draft.operations.length === 0;

  const stillCurrent = Effect.fnUntraced(function* (threadId: ThreadId, drawn: CadDraftDrawing) {
    const draft = yield* mirror.readDraft({ threadId });
    return draft.revision === drawn.draftRevision && editedTab(draft) ? drawn : null;
  });

  // Only a size rebuilt against the current base can use this assembly's
  // placements. A retained studio picture across Send has its own base.
  const pendingSize = ({ rebuilding, partPicture }: DraftStatus) =>
    partPicture?.currentBase &&
    partPicture.result.draftRevision === rebuilding &&
    partPicture.result.partly?.level
      ? partPicture
      : undefined;

  /** This drawing never replaces the synced assembly. */
  const drawDraft = Effect.fn("CadPlacedDrawing.drawDraft")(
    function* (
      threadId: ThreadId,
      baseModelId: string,
      status: DraftStatus,
      onMiss?: Effect.Effect<unknown>,
      local?: CadDraftDrawing,
    ) {
      const { preview, rebuilding, picture } = status;
      const early = pendingSize(status);
      const result = early?.result ?? status.result;
      const draftRevision = rebuilding ?? result?.draftRevision;
      if (draftRevision === undefined) return null;
      const ready =
        preview?._tag === "ready" && preview.draftRevision === draftRevision ? preview : null;
      if (!ready && rebuilding !== null && !early) return null;
      const partly = result?.partly;
      const modelId = ready?.modelId ?? partly?.modelId ?? result?.modelId;
      const draft = yield* mirror.readDraft({ threadId });
      const tab = editedTab(draft);
      if (!tab || draft.revision !== draftRevision || (early && !sameJson(early.source, tab)))
        return null;
      const input = { threadId, baseModelId, tab, draftRevision };
      // The panel can finish an exact drawing while a local lookup is rebuilding the same edit.
      const saved = yield* assemblies.readDraftDrawing({
        ...input,
        ...(ready?.microversionId && { preview: ready.microversionId }),
      });
      if (!ready && saved?.exact) return yield* stillCurrent(threadId, saved);
      // Recheck the evidence even when the local file is already cached.
      const incomplete = result && CadLocalRebuilds.isIncompleteDrawing(result);
      if (!ready && incomplete) return null;
      const { assembly } = yield* assemblies.read({ threadId });
      if (
        assembly.ref.documentId !== tab.documentId ||
        assembly.ref.workspaceId !== tab.workspaceId ||
        assembly.ref.microversionId !== tab.microversionId
      )
        return null;
      const index = assembly.sources.findIndex(
        (one) =>
          one.documentId === tab.documentId &&
          one.elementId === tab.elementId &&
          one.microversionId === tab.microversionId &&
          one.versionId === null &&
          one.configuration === "default",
      );
      const visible = assembly.pieces.flatMap(({ state, shape }) =>
        state === "shown" && shape?.source === index ? [shape.partId] : [],
      );
      if (!visible.length) return null;
      // Moving a synced body can move its mated neighbours too. The body
      // drawing has no connector evidence, even if the file was cached.
      const { mates } = assembly;
      if (
        !ready &&
        partly?.bodyPreview &&
        partly.made.some(({ syncedPartId }) => syncedPartId) &&
        (!mates ||
          mates.features.length ||
          mates.patterns.length ||
          mates.notKnown.owners.length ||
          mates.notKnown.unread)
      )
        return "unmatched" as const;
      // A dependent operation can fail without identifying a doubtful solid.
      // Only request a preview for a tab actually shown on this robot.
      if (!ready && result?.stop && !partly?.level && sizeOnly(draft)) return "unmatched" as const;
      const cached =
        saved &&
        saved.partModelId === modelId &&
        saved.exact === !!ready &&
        saved.preview === ready?.microversionId
          ? saved
          : undefined;
      // The verdict can interrupt placement after it saves the exact drawing
      // but before this viewer sees it. Only the viewer still has the local poses.
      if (cached && (!ready || !local)) {
        if (!ready && cached.moved?.length && !partly?.level) return "unmatched" as const;
        return yield* stillCurrent(threadId, cached);
      }
      if (!modelId) return "unmatched" as const;
      // The saved part has no matching assembly file. The panel can open
      // Main now while we ask Onshape for the new placements.
      if (ready && !cached && onMiss) yield* onMiss;
      const header = (id: string) =>
        readModelHeader(cadModelPath(path, stateDir, id)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.catch(storageFailed),
        );
      const partIds = new Map<string, string>();
      const unchanged = new Set<string>();
      const changed = new Set<string>();
      const nextModel = yield* header(modelId);
      let moved: NonNullable<CadDraftDrawing["moved"]> = [];
      if (cached) {
        for (const { partId } of nextModel.parts) partIds.set(partId, partId);
      } else if (ready) {
        const original = yield* assemblies.shapeOf({ threadId, source: assembly.sources[index]! });
        const before = original && (yield* header(original).pipe(Effect.orElseSucceed(() => null)));
        const boxes = new Map(
          before
            ? before.parts.map(
                ({ partId, transform, mesh }) =>
                  [partId, boxAt(transform, before.meshes[mesh]!.bounds)] as const,
              )
            : [],
        );
        for (const { partId, transform, mesh } of nextModel.parts) {
          partIds.set(partId, partId);
          const old = boxes.get(partId);
          if (!old) continue;
          const box = boxAt(transform, nextModel.meshes[mesh]!.bounds);
          // A new tessellation can move a curved edge slightly without any edit.
          if (
            box.min.some((v, i) => Math.abs(v - old.min[i]!) > 0.0005) ||
            box.max.some((v, i) => Math.abs(v - old.max[i]!) > 0.0005)
          )
            changed.add(partId);
        }
      } else if (partly) {
        // The partial file contains the untouched synced bodies alongside the new solids.
        const made = new Set(partly.made.map(({ partId }) => partId));
        for (const { partId } of nextModel.parts) if (!made.has(partId)) unchanged.add(partId);
        const present = new Set(nextModel.parts.map(({ partId }) => partId));
        if (made.size !== partly.made.length || present.size !== nextModel.parts.length)
          return "unmatched" as const;
        for (const { partId, syncedPartId } of partly.made) {
          // A new feature can add a solid that has never been in this assembly.
          // Size previews still require every mapping, including for the solver.
          if (!syncedPartId && !partly.level && !sizeOnly(draft)) continue;
          if (
            !syncedPartId ||
            partIds.has(syncedPartId) ||
            !present.has(partId) ||
            unchanged.has(syncedPartId)
          )
            return "unmatched" as const;
          partIds.set(syncedPartId, partId);
        }
        // Ordinary feature edits without placement evidence keep their fixed drawing.
        if (assembly.pieces.length > 1 && (partly.level || partly.centers?.length)) {
          const solved = solvePositions(
            assembly,
            index,
            partly.made,
            partly.centers ?? [],
            partly.baseCenters ?? [],
          );
          // An empty doubtful list still permits the old fixed drawing. Moving
          // other parts also requires the worker to have checked skipped cuts.
          if (partly.level && !solved) return "unmatched" as const;
          if (solved?.length && !partly.level) return "unmatched" as const;
          moved = solved ?? [];
        }
      } else {
        if (!sameOutlines(draft.baseFeatures, draft.workingFeatures)) return "unmatched" as const;
        const synced = yield* models
          .read({ threadId, source: { _tag: "synced", base: tab } })
          .pipe(Effect.orElseSucceed(() => null));
        if (!synced) return "unmatched" as const;
        const bodies = draftBodies(
          nextModel,
          draft.workingFeatures.map((f) => f.featureId),
          draft.historySince,
        );
        const original = draftBodies(
          yield* header(synced.modelId),
          draft.baseFeatures.map((f) => f.featureId),
          draft.historySince,
        );
        for (const { part, partId } of original) {
          if (!part) continue;
          const matches = bodies.filter((b) => b.part?.madeBy === part.madeBy);
          // Even with the same count, two bodies can have traded places.
          if (
            matches.length !== 1 ||
            original.filter((b) => b.part?.madeBy === part.madeBy).length !== 1
          )
            continue;
          const [next] = matches;
          if (next) partIds.set(partId, next.partId);
        }
      }
      if (!ready && visible.some((id) => !partIds.has(id) && !unchanged.has(id)))
        return "unmatched" as const;
      if (!partIds.size) return null;
      const drawn =
        cached ??
        (yield* assemblies.drawDraft({
          ...input,
          modelId,
          partIds,
          changed,
          exact: ready !== null,
          ...(!ready && { local: { assembly, moved } }),
          ...(ready?.microversionId && { preview: ready.microversionId }),
        }));
      if (!drawn) return null;
      // A size picture is local to this subscription. Its poses are
      // absolute, since its original can predate the assembly being shown.
      const held =
        picture?.draftRevision === draftRevision &&
        picture.robot === assembly.ref.elementId &&
        sameJson(picture.source, tab) &&
        picture.partly?.level &&
        picture.positions
          ? picture
          : undefined;
      const current = cached ? local : saved;
      const previous = held ?? current;
      if (
        drawn.exact &&
        ready?.microversionId &&
        !ready.assemblyUnavailable &&
        // The robot can draw even if the download left out an uninstantiated part.
        ready.partIds?.length &&
        ready.partIds.length === partIds.size &&
        nextModel.parts.length === partIds.size &&
        ready.partIds.every((id) => partIds.has(id)) &&
        previous &&
        (held ||
          (current &&
            !current.exact &&
            partly?.level &&
            !incomplete &&
            current.partModelId === partly.modelId &&
            result?.draftRevision === draftRevision))
      ) {
        // The local solver also moves parent assemblies. Onshape lists only
        // visible parts, so compare those by occurrence, in assembly space.
        const positions = (drawing: CadDraftDrawing) =>
          new Map(drawing.moved?.map(({ id, place }) => [id, place]));
        const before = held
          ? new Map(held.positions?.map((piece) => [pieceId(piece.path), piece.transform]))
          : positions(current!);
        const after = positions(drawn);
        const moved = assembly.pieces.some((piece) => {
          if (piece.kind !== "part" || piece.state !== "shown") return false;
          const id = pieceId(piece.path);
          const a = held ? before.get(id) : (before.get(id) ?? piece.transform);
          const b = after.get(id) ?? piece.transform;
          return !a || !b || a.some((n, i) => Math.abs(n - b[i]!) > 1e-6);
        });
        return yield* stillCurrent(threadId, {
          ...drawn,
          comparison: { localModelId: previous.modelId, same: moved ? false : null },
        });
      }
      return yield* stillCurrent(threadId, drawn);
    },
    (effect, threadId) => drawing.withLock(threadId, effect),
  );

  const latestDraft: CadPlacedDrawing["Service"]["latestDraft"] = Effect.fn(
    "CadPlacedDrawing.latestDraft",
  )(function* ({ threadId }) {
    const status = Option.getOrNull(yield* assemblies.status({ threadId }).pipe(Stream.runHead));
    if (!status?.robot || status.isLoading) return null;
    const draft = yield* openDraft(threadId);
    if (!draft) return null;
    const tab = editedTab(draft);
    if (!tab) return null;
    const baseModelId = status.robot.modelId;
    const draftRevision = draft.revision;
    // A comparison can withdraw the worker's approval at the same revision.
    const lookup = assemblies
      .readDraftDrawing({ threadId, baseModelId, tab, draftRevision })
      .pipe(Effect.map((drawing) => (drawing?.exact || !sizeOnly(draft) ? drawing : null)));
    const current = yield* lookup;
    if (current) return yield* stillCurrent(threadId, current);
    const result = yield* rebuilt(threadId);
    if (!result) {
      const late = yield* lookup;
      return late && (yield* stillCurrent(threadId, late));
    }
    if (result.draftRevision !== draftRevision) return null;
    const answer = yield* drawDraft(threadId, baseModelId, { rebuilding: null, result });
    return answer === "unmatched" ? null : answer;
  });

  const withDraft: CadPlacedDrawing["Service"]["withDraft"] = (
    { threadId },
    results,
    previewFor,
  ) => {
    const base = assemblies.status({ threadId }).pipe(
      Stream.map((status) =>
        status && !status.isLoading ? (status.robot?.modelId ?? null) : null,
      ),
      Stream.catch(() => Stream.make(null)),
      Stream.changes,
    );
    let last: (DraftStatus & { drawing: CadDraftDrawing }) | undefined;
    // A picture may arrive before the feature verdict. Keep the comparison
    // only across updates for the same branch model and set of parts.
    const matches = (preview: BranchPreview | undefined) =>
      preview?._tag === "ready" &&
      !preview.assemblyUnavailable &&
      last?.preview?._tag === "ready" &&
      preview.draftRevision === last.drawing.draftRevision &&
      preview.batchId === last.preview.batchId &&
      preview.microversionId === last.drawing.preview &&
      preview.modelId === last.drawing.partModelId &&
      sameJson(preview.partIds, last.preview.partIds);
    const drawings = Stream.zipLatestAll(results, base).pipe(
      Stream.switchMap(([local, baseModelId]) => {
        const revision = local.rebuilding ?? local.result?.draftRevision;
        const exact = local.preview?._tag === "ready" && local.preview.draftRevision === revision;
        if (
          last &&
          (last.drawing.baseModelId !== baseModelId ||
            last.drawing.draftRevision !== revision ||
            (!last.drawing.exact &&
              (pendingSize(last) || last.result?.partly?.level) &&
              local.result?.stop &&
              !local.result.partly?.level))
        )
          last = undefined;
        // The original mesh can restart the worker, then the local result may no longer
        // ask for a preview. Keep the exact picture and its Send identity together.
        if (!local.preview && last?.drawing.exact && last.preview?._tag === "ready")
          return Stream.make({ ...local, drawing: last.drawing, preview: last.preview });
        const early = pendingSize(local);
        if (!baseModelId || (!exact && !early && (local.rebuilding !== null || !local.result))) {
          last = undefined;
          return Stream.make(local);
        }
        // Keep the local drawing on screen while the exact one is put together.
        const first = last ? { ...local, drawing: last.drawing } : local;
        // A large assembly can take another moment to put together. Emit the part immediately.
        const draw = (state: DraftStatus, onMiss?: Effect.Effect<unknown>) =>
          drawDraft(
            threadId,
            baseModelId,
            state,
            onMiss,
            last?.drawing.exact ? undefined : last?.drawing,
          ).pipe(
            Effect.catch((cause) =>
              Effect.logDebug("Could not draw a draft in its assembly.", { cause }).pipe(
                Effect.as(null),
              ),
            ),
          );
        const unavailable = (state: DraftStatus): DraftStatus =>
          state.preview?._tag === "ready"
            ? { ...state, preview: { ...state.preview, assemblyUnavailable: true } }
            : state;
        const show = (state: DraftStatus, answer: CadDraftDrawing) => {
          // Repeated status events read the cached drawing, which deliberately
          // carries no comparison. Keep it only for this viewer and preview.
          if (
            last?.drawing.comparison &&
            answer.exact &&
            answer.modelId === last.drawing.modelId &&
            state.preview &&
            matches(state.preview)
          ) {
            last = { ...last, preview: state.preview };
            return { ...state, drawing: last.drawing };
          }
          last = { ...state, drawing: answer };
          return last;
        };
        const placingDraft = !last && !exact && !!(early || local.result?.partly?.level);
        const initial: DraftStatus = placingDraft ? { ...first, placingDraft: true } : first;
        // Only the first exact drawing can hold up a cold open. Report
        // the cache miss within the same locked placement and subscription.
        const answers =
          exact && !last
            ? Stream.callback<Effect.Success<ReturnType<typeof draw>> | "placing">((queue) =>
                Effect.gen(function* () {
                  const answer = yield* draw(local, Queue.offer(queue, "placing"));
                  yield* Queue.offer(queue, answer);
                  yield* Queue.end(queue);
                }),
              )
            : Stream.fromEffect(draw(local));
        return Stream.make(initial).pipe(
          Stream.concat(
            answers.pipe(
              Stream.flatMap((answer): Stream.Stream<DraftStatus> => {
                if (answer === "placing") return Stream.make({ ...first, placingDraft: true });
                if (exact && (!answer || answer === "unmatched"))
                  return Stream.make(unavailable(first));
                if (answer && answer !== "unmatched") return Stream.make(show(local, answer));
                // If placement failed, the old robot can show the marks while a preview is requested.
                if (early || !answer || !previewFor || local.preview || revision === undefined)
                  return placingDraft ? Stream.make(first) : Stream.empty;
                return previewFor(threadId, revision).pipe(
                  Stream.flatMap((preview) => {
                    if (!preview) return Stream.make(first);
                    const next = { ...local, preview };
                    if (preview._tag !== "ready") return Stream.make(next);
                    return Stream.fromEffect(draw(next)).pipe(
                      Stream.map((exact) =>
                        exact && exact !== "unmatched" ? show(next, exact) : unavailable(next),
                      ),
                    );
                  }),
                );
              }),
            ),
          ),
        );
      }),
    );
    // Publish the exact drawing without waiting for the surface check. Only
    // this subscription keeps the comparison, across repeats of that drawing.
    return Stream.unwrap(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const finished = yield* SubscriptionRef.make<{
          drawing: CadDraftDrawing;
          checked: CadDraftDrawing;
        } | null>(null);
        let checking: CadDraftDrawing | undefined;
        const updates = drawings.pipe(
          Stream.map((state): DraftStatus => {
            const { drawing, preview, rebuilding } = state;
            if (!drawing?.comparison) return state;
            const early = pendingSize(state);
            const result = early?.result ?? state.result;
            const original = last && (pendingSize(last)?.result ?? last.result)?.partly;
            if (
              matches(preview) &&
              (checking === drawing ||
                (state.picture?.modelId === drawing.comparison.localModelId &&
                  state.picture.partly?.level) ||
                ((rebuilding === null || early) &&
                  result?.draftRevision === drawing.draftRevision &&
                  original &&
                  sameJson(result.partly, original)))
            )
              return state;
            const { comparison: _, ...exact } = drawing;
            return { ...state, drawing: exact };
          }),
          Stream.tap((state) => {
            const { drawing, result, preview, picture } = state;
            if (preview?._tag !== "ready" || preview.checking) return Effect.void;
            const comparison = drawing?.comparison;
            const partly = picture?.partly ?? pendingSize(state)?.result.partly ?? result?.partly;
            if (!drawing || !comparison || checking === drawing || !partly) return Effect.void;
            checking = drawing;
            const { comparison: _, ...exact } = drawing;
            return rebuilds
              .comparePreview({
                threadId,
                draftRevision: drawing.draftRevision,
                localModelId: partly.modelId,
                onshapeModelId: drawing.partModelId,
                positionsDiffer: comparison.same === false,
                made: partly.made,
              })
              .pipe(
                Effect.flatMap((answer) => {
                  if (checking !== drawing || comparison.same === false) return Effect.void;
                  const checked =
                    answer === null
                      ? exact
                      : { ...exact, comparison: { ...comparison, same: answer === "same" } };
                  return SubscriptionRef.set(finished, { drawing, checked });
                }),
                Effect.forkIn(scope),
              );
          }),
        );
        return Stream.zipLatestAll(updates, SubscriptionRef.changes(finished)).pipe(
          Stream.map(([{ picture: _picture, ...state }, done]) => {
            const shown =
              done && state.drawing === done.drawing ? { ...state, drawing: done.checked } : state;
            if (!shown.preview?.partIds) return shown;
            const { partIds: _, ...preview } = shown.preview;
            return { ...shown, preview };
          }),
        );
      }),
    );
  };

  const follow: CadPlacedDrawing["Service"]["follow"] = ({ threadId }) => {
    // A full disk passes, for example. Until then nobody else would try again.
    const again = <A>(changes: Stream.Stream<A, CadLocalError>) =>
      changes.pipe(
        Stream.tapError((error) => Effect.logWarning("Could not follow placed parts.", { error })),
        Stream.retry(Schedule.spaced("5 seconds")),
        // It tries for as long as somebody looks.
        Stream.orDie,
      );
    const placing = again(placed.status({ threadId }));
    /** Rebuilds the draft only while one of its parts is placed. */
    const results = placing.pipe(
      Stream.map((now) => now?.parts.some(isOfDraft) ?? false),
      Stream.changes,
      Stream.switchMap((isNeeded) =>
        isNeeded
          ? rebuilds.watch({ threadId }).pipe(Stream.map(({ result }) => result))
          : Stream.make(null),
      ),
    );
    /** A sync can bring another shape of an own part. */
    const syncs = again(assemblies.status({ threadId })).pipe(
      Stream.map((status) => status && [status.revision, status.isLoading]),
      Stream.changesWith(sameJson),
    );
    return Stream.zipLatestAll(placing, results, syncs).pipe(
      // Only the newest state matters, and a large robot takes a while to put together.
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.mapEffect(([now, result]) =>
        now === null
          ? Effect.void
          : drawAs(threadId, result).pipe(
              // Another assembly was opened meanwhile, which brings the next round.
              Effect.catch((cause) => Effect.logDebug("Could not draw placed parts.", { cause })),
            ),
      ),
      Stream.drain,
    );
  };

  return CadPlacedDrawing.of({
    inDraft,
    bodies,
    bodiesIn,
    bodiesAt,
    whereabouts,
    mateTargets,
    draw,
    latestDraft,
    withDraft,
    follow,
  });
});

export const layer = Layer.effect(CadPlacedDrawing, make);
