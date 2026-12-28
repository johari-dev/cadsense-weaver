import {
  type CadAssembly,
  type CadVariableStudio,
  type CadAssemblyPiece,
  type CadMates,
  type CadPlacedOn,
  type CadPartStudioRef,
  type CadShapeSource,
  OnshapeDocumentId,
  OnshapeElementId,
  CadRequestError,
  type OnshapeError,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  OnshapeVersionId,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PartStudioReads from "../mirror/PartStudioReads.ts";
import { type OnshapeBridge, unusableAnswer } from "../OnshapeBridge.ts";
import {
  type MateOwner,
  MatesOfAssembly,
  matesOf,
  MatesOfOccurrence,
  withStates,
} from "../mates/readMates.ts";

/** Where something is defined. A piece that lost its place in Onshape can have anything in here. */
const Reference = Schema.Struct({
  documentId: OnshapeDocumentId,
  documentMicroversion: OnshapeMicroversionId,
  documentVersion: Schema.optionalKey(Schema.NullOr(OnshapeVersionId)),
  elementId: OnshapeElementId,
  configuration: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fullConfiguration: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
/** Kept with every field, because its reference is only read where it is needed. */
const Instance = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.optionalKey(Schema.NullOr(Schema.String)),
    type: Schema.String,
    suppressed: Schema.Boolean,
    partId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
type Instance = typeof Instance.Type;
const Instances = Schema.Array(Instance);
const Definition = Schema.Struct({
  rootAssembly: Schema.Struct({
    ...Reference.fields,
    ...MatesOfAssembly,
    instances: Instances,
    occurrences: Schema.Array(
      Schema.Struct({
        path: Schema.Array(Schema.String),
        // Read piece by piece, because one that is missing must not cost the others.
        transform: Schema.optionalKey(Schema.Unknown),
        hidden: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
        ...MatesOfOccurrence,
      }),
    ),
  }),
  subAssemblies: Schema.Array(
    Schema.Struct({ ...Reference.fields, ...MatesOfAssembly, instances: Instances }),
  ),
});
const decodeDefinition = Schema.decodeUnknownEffect(Definition);
const decodeReference = Schema.decodeUnknownOption(Reference);
const decodePlace = Schema.decodeUnknownOption(
  Schema.Array(Schema.Finite).check(Schema.isMinLength(16), Schema.isMaxLength(16)),
);
const decodeTabs = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      elementType: Schema.optionalKey(Schema.String),
      /** Of the tab alone. The one of the document changes with every change to any tab. */
      microversionId: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const decodeVersion = Schema.decodeUnknownOption(OnshapeMicroversionId);
/** The version of each tab of the assembly's own document, by its id. Empty when Onshape does not list them. */
export type TabVersions = ReadonlyMap<string, OnshapeMicroversionId>;

const sourceOf = (reference: typeof Reference.Type): CadShapeSource => ({
  documentId: reference.documentId,
  elementId: reference.elementId,
  microversionId: reference.documentMicroversion,
  versionId: reference.documentVersion ?? null,
  configuration: reference.fullConfiguration || reference.configuration || "default",
});
/** Which assembly it is, whatever its version. */
export const placeOf = ({ ref }: Pick<CadAssembly, "ref">): CadPlacedOn => ({
  documentId: ref.documentId,
  workspaceId: ref.workspaceId,
  elementId: ref.elementId,
});
/** The same for two sources that have the same shapes. */
export const keyOf = (source: CadShapeSource) =>
  [
    source.documentId,
    source.elementId,
    source.microversionId,
    source.versionId,
    source.configuration,
  ].join(" ");

const TOLERANCE = 1e-6;
/** Onshape writes a place row by row. Null for one that also scales or mirrors, which cannot be drawn. */
const columnsOf = (transform: unknown) => {
  const rows = Option.getOrNull(decodePlace(transform));
  if (rows === null) return null;
  const column = (at: number) => [rows[at]!, rows[4 + at]!, rows[8 + at]!, rows[12 + at]!] as const;
  const [x, y, z, place] = [column(0), column(1), column(2), column(3)];
  const dot = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
    a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const cross = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  const isRigid =
    // All of length one and at right angles, and the third where a right hand has it.
    [
      dot(x, x) - 1,
      dot(y, y) - 1,
      dot(z, z) - 1,
      dot(x, y),
      dot(x, z),
      dot(y, z),
      dot(cross, z) - 1,
    ].every((error) => Math.abs(error) < TOLERANCE) &&
    [x[3], y[3], z[3], place[3] - 1].every((error) => Math.abs(error) < TOLERANCE);
  return isRigid ? [...x, ...y, ...z, ...place] : null;
};

/** The sources and the pieces, in the order of Onshape's own tree, and what holds them if that was asked for. */
const piecesOf = ({ rootAssembly, subAssemblies }: typeof Definition.Type, withMates: boolean) => {
  const groups = new Map(subAssemblies.map((group) => [keyOf(sourceOf(group)), group] as const));
  const places = new Map(rootAssembly.occurrences.map((place) => [pieceId(place.path), place]));
  /** Everything that has a place, or has something in it that does. */
  const isPlaced = new Set(
    rootAssembly.occurrences.flatMap(({ path }) =>
      path.map((_, depth) => pieceId(path.slice(0, depth + 1))),
    ),
  );
  const sources = new Map<string, { readonly source: CadShapeSource; readonly at: number }>();
  const pieces: Array<CadAssemblyPiece> = [];
  const owners: Array<MateOwner> = [{ path: [], definition: rootAssembly }];

  /** The shape of a part, null when Onshape does not say which one. */
  const shapeOf = (instance: Instance) => {
    const reference = Option.getOrNull(decodeReference(instance));
    if (reference === null || !instance.partId) return null;
    const source = sourceOf(reference);
    const known = sources.get(keyOf(source)) ?? { source, at: sources.size };
    sources.set(keyOf(source), known);
    return { source: known.at, partId: instance.partId };
  };
  const add = (instance: Instance, above: ReadonlyArray<string>, isAboveHidden: boolean) => {
    const path = [...above, instance.id];
    const place = places.get(pieceId(path));
    const transform = columnsOf(place?.transform);
    const isHidden = place?.hidden ?? false;
    const reference = instance.type === "Assembly" ? decodeReference(instance) : Option.none();
    const inside = Option.getOrUndefined(
      Option.map(reference, (group) => groups.get(keyOf(sourceOf(group)))),
    );
    const isPart = instance.type === "Part";
    const shape = isPart && !instance.suppressed ? shapeOf(instance) : null;
    // What is in a group has its own place, so the group can do without.
    const canOpen = inside !== undefined && isPlaced.has(pieceId(path));
    const isKnown = isPart ? transform !== null && shape !== null : canOpen;
    const state = instance.suppressed
      ? "suppressed"
      : isPart && instance.partId === ""
        ? "lost"
        : !isKnown
          ? "unreadable"
          : isHidden || isAboveHidden
            ? "hidden"
            : "shown";
    pieces.push({
      path,
      name: instance.name ?? "",
      kind: instance.type === "Assembly" ? "group" : "part",
      state,
      isHidden,
      transform,
      shape,
    });
    if (instance.type === "Assembly" && !instance.suppressed)
      owners.push({ path, definition: canOpen ? inside : null });
    // Only as deep as Onshape gives places for, so this ends even if a group were inside itself.
    if (!canOpen || instance.suppressed) return;
    for (const one of inside.instances) add(one, path, isHidden || isAboveHidden);
  };
  for (const instance of rootAssembly.instances) add(instance, [], false);
  const placeOf = (path: ReadonlyArray<string>) => columnsOf(places.get(pieceId(path))?.transform);
  const atTop = rootAssembly.instances.flatMap(({ id, suppressed }) => (suppressed ? [] : [[id]]));
  return {
    sources: Array.from(sources.values(), ({ source }) => source),
    pieces,
    ...(withMates && { mates: matesOf(owners, rootAssembly.occurrences, atTop, placeOf) }),
  };
};

interface AssemblyRead {
  readonly bridge: OnshapeBridge["Service"];
  readonly tab: Omit<CadPartStudioRef, "microversionId">;
  readonly accountId: OnshapeUserId;
}
const notUnderstood = (cause: Schema.SchemaError) =>
  Effect.logError("Onshape described an assembly in a way we do not understand.", {
    cause,
  }).pipe(
    Effect.andThen(
      Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
    ),
  );

const get = Effect.fnUntraced(function* (
  { bridge, accountId }: AssemblyRead,
  path: string,
  query?: Record<string, string>,
) {
  const { status, body } = yield* bridge.call({
    route: "read",
    method: "GET",
    path,
    accountId,
    ...(query && { query }),
  });
  if (status === 200) return body;
  // Missing, private and of another kind all mean that the link does not lead to an assembly.
  if (status >= 400 && status < 500)
    return yield* new CadRequestError({ reason: "not-an-assembly" });
  return yield* unusableAnswer(status);
});

/**
 * What an assembly has as it is in a workspace now, and which version that is. A piece that cannot be read
 * is in it all the same and says so, because one of them must not cost the whole robot.
 */
export const readPieces = Effect.fn("readPieces")(function* (
  input: AssemblyRead,
  /** They come in the same answer, which is larger with them. */
  withMates = false,
): Effect.fn.Return<
  Pick<CadAssembly, "sources" | "pieces" | "mates"> & {
    readonly microversionId: OnshapeMicroversionId;
  },
  OnshapeError | CadRequestError
> {
  const { documentId, workspaceId, elementId } = input.tab;
  const definition = yield* get(
    input,
    `/assemblies/d/${documentId}/w/${workspaceId}/e/${elementId}`,
    withMates ? { includeMateFeatures: "true" } : undefined,
  ).pipe(Effect.flatMap(decodeDefinition), Effect.catchTags({ SchemaError: notUnderstood }));
  return {
    microversionId: definition.rootAssembly.documentMicroversion,
    ...piecesOf(definition, withMates),
  };
});

/** A mate can move any part. Use the same immutable version as the preview mesh. */
export const previewPositions = Effect.fn("previewPositions")(function* (
  input: AssemblyRead,
  assembly: CadAssembly,
  preview: OnshapeMicroversionId,
) {
  const { documentId, elementId, microversionId } = assembly.ref;
  const path = `/assemblies/d/${documentId}/m/${preview}/e/${elementId}`;
  const definition = yield* get(input, path, { includeMateFeatures: "true" }).pipe(
    Effect.catchTags({ OnshapeTooLargeError: () => get(input, path) }),
    Effect.flatMap(decodeDefinition),
    Effect.catchTags({ SchemaError: notUnderstood }),
  );
  const root = definition.rootAssembly;
  if (
    root.documentId !== documentId ||
    root.elementId !== elementId ||
    root.documentMicroversion !== preview
  )
    return null;
  const next = piecesOf(definition, true);
  const visible = (piece: CadAssemblyPiece) => piece.kind === "part" && piece.state === "shown";
  const before = assembly.pieces.filter(visible);
  const after = next.pieces.filter(visible);
  const byPath = new Map(after.map((piece) => [pieceId(piece.path), piece]));
  if (before.length !== after.length || byPath.size !== after.length) return null;
  const moved = [];
  for (const piece of before) {
    const id = pieceId(piece.path);
    const other = byPath.get(id);
    if (
      !other?.transform ||
      !piece.transform ||
      !piece.shape ||
      !other.shape ||
      piece.shape.partId !== other.shape.partId
    )
      return null;
    const from = assembly.sources[piece.shape.source]!;
    const to = next.sources[other.shape.source]!;
    const follows =
      from.documentId === documentId &&
      from.versionId === null &&
      from.microversionId === microversionId;
    if (keyOf(follows ? { ...from, microversionId: preview } : from) !== keyOf(to)) return null;
    if (other.transform.some((n, i) => Math.abs(n - piece.transform![i]!) > TOLERANCE))
      moved.push({ id, place: other.transform });
  }
  // The definition supplies positions but omits inactive and broken mate
  // states. Read those once, without holding up the preview drawing.
  const nextWithStates = readStates(input, preview, next.mates).pipe(
    Effect.map((mates) => ({ ...next, ...(mates && { mates }) })),
  );
  return { moved, nextWithStates };
});

/** The pieces in an answer about an assembly that somebody has already. */
export const readDefinition = (answer: unknown) =>
  decodeDefinition(answer).pipe(
    Effect.map((definition) => piecesOf(definition, false)),
    Effect.catchTags({ SchemaError: notUnderstood }),
  );

/** The tabs of its document at one version of it, with the version of each tab alone. */
export const readTabs = Effect.fn("readTabs")(function* (
  input: AssemblyRead,
  microversionId: OnshapeMicroversionId,
) {
  const tabs = yield* get(
    input,
    `/documents/d/${input.tab.documentId}/m/${microversionId}/elements`,
  ).pipe(Effect.flatMap(decodeTabs), Effect.catchTags({ SchemaError: notUnderstood }));
  const versions: TabVersions = new Map(
    tabs.flatMap(({ id, microversionId: own }) =>
      Option.toArray(decodeVersion(own)).map((version) => [id, version] as const),
    ),
  );
  return { tabs, versions };
});

/** The mates with what only their own list says: which of them work. One more call, and only with any at the top. */
const readStates = Effect.fnUntraced(function* (
  input: AssemblyRead,
  microversionId: OnshapeMicroversionId,
  mates: CadMates | undefined,
) {
  if (mates === undefined || !mates.features.some(({ owner }) => owner.length === 0)) return mates;
  const { documentId, elementId } = input.tab;
  return yield* get(
    input,
    `/assemblies/d/${documentId}/m/${microversionId}/e/${elementId}/features`,
  ).pipe(
    Effect.map((list) => withStates(mates, list, microversionId)),
    // Nobody should wait long for the assembly because of this.
    Effect.timeout("10 seconds"),
    // Then nobody knows which of them work, and the rest is as good as before.
    Effect.catch((error) =>
      Effect.logWarning("Onshape did not say how the mates of an assembly are.", { error }).pipe(
        Effect.as(mates),
      ),
    ),
  );
});

/** Tabs whose changes give no Part Studio another shape: one that took something from an assembly keeps it as it was then. */
const SHAPES_NOTHING = new Set(["ASSEMBLY", "BILLOFMATERIALS"]);
/**
 * One text for all that a Part Studio of this document can have something from: every other tab, each at its version. What
 * is from another document is at a fixed version, which is in the tab itself. So while this and the version of a tab
 * stay the same, its shape does too, whatever the tab uses. Null when a version is not known, or when the list
 * lacks a tab that the assembly has parts from, and so can lack others.
 */
const surroundingsOf = (
  { tabs, versions }: Effect.Success<ReturnType<typeof readTabs>>,
  documentId: OnshapeDocumentId,
  sources: CadAssembly["sources"],
) => {
  const isComplete = sources.every(
    (source) =>
      source.documentId !== documentId ||
      source.versionId !== null ||
      versions.has(source.elementId),
  );
  const others = tabs.filter(({ elementType }) => !SHAPES_NOTHING.has(elementType ?? ""));
  return isComplete && others.length > 0 && others.every(({ id }) => versions.has(id))
    ? others
        .map(({ id }) => `${id} ${versions.get(id)}`)
        .toSorted()
        .join()
    : null;
};

/** Keep the document's shared sizes with the assembly. Messages never need to ask Onshape.
 * Tables are read from the workspace, so discard them if it moved since we read the assembly.
 */
const sharedSizes = Effect.fn("sharedSizes")(function* (
  { bridge, tab, accountId }: AssemblyRead,
  tabs: Effect.Success<ReturnType<typeof readTabs>>["tabs"],
  version: OnshapeMicroversionId,
) {
  const studios = tabs.filter(({ elementType }) => elementType === "VARIABLESTUDIO");
  if (!studios.length) return { studios: [], incomplete: !tabs.length };
  const reads = PartStudioReads.make(bridge, tab, accountId);
  const found = yield* Effect.forEach(
    studios,
    ({ id, name }) =>
      reads.ownTable(OnshapeElementId.make(id)).pipe(
        Effect.map((table) => table && { ...table, name }),
        Effect.orElseSucceed(() => null),
      ),
    { concurrency: 4 },
  );
  if ((yield* reads.microversion) !== version) return { studios: [], incomplete: true };
  return { studios: found.filter((table) => table !== null), incomplete: found.includes(null) };
});

/** Shared by early shape reads and the full load, from the same pinned list. */
export interface AssemblyTabs {
  readonly versions: TabVersions;
  readonly surroundings: string | null;
}

/**
 * An assembly as it is in a workspace now, with its name, and the versions of the tabs it was read with. It is
 * at least as new as `askedAt`.
 */
export const readAssembly = Effect.fn("readAssembly")(function* (
  input: AssemblyRead,
  startShapes?: (
    pieces: Pick<CadAssembly, "sources" | "pieces" | "ref">,
    tabs: Effect.Effect<AssemblyTabs>,
  ) => Effect.Effect<void>,
): Effect.fn.Return<
  {
    readonly assembly: CadAssembly;
    readonly tabVersions: TabVersions;
    readonly readStudios: Effect.Effect<{
      readonly studios: ReadonlyArray<CadVariableStudio>;
      readonly incomplete: boolean;
    }>;
    /** As in `surroundingsOf`. */
    readonly surroundings: string | null;
    readonly askedAt: DateTime.Utc;
  },
  OnshapeError | CadRequestError
> {
  const { tab } = input;
  const askedAt = yield* DateTime.now;
  const { microversionId, mates, ...found } = yield* readPieces(input, true).pipe(
    // Such as too large an answer. The robot is worth more than what holds it.
    Effect.catchTags({ OnshapeTooLargeError: () => readPieces(input) }),
  );
  const ref = { ...tab, microversionId };
  const list = yield* Effect.cached(
    readTabs(input, microversionId).pipe(
      // Only for its name and to read less, which is not worth losing the robot for.
      Effect.catch((error) =>
        Effect.logWarning("Onshape did not list the tabs of an assembly.", { error }).pipe(
          Effect.as({ tabs: [], versions: new Map() }),
        ),
      ),
      Effect.map((list) => ({
        ...list,
        surroundings: surroundingsOf(list, tab.documentId, found.sources),
      })),
    ),
  );
  const [{ tabs, versions, surroundings }, known] = yield* Effect.all(
    [
      list,
      readStates(input, microversionId, mates),
      startShapes ? startShapes({ ...found, ref }, list) : Effect.void,
    ],
    { concurrency: 3 },
  );
  return {
    assembly: {
      formatVersion: 1,
      name: tabs.find(({ id }) => id === tab.elementId)?.name ?? "Assembly",
      ref,
      ...found,
      ...(known && { mates: known }),
    },
    readStudios: sharedSizes(input, tabs, microversionId).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ studios: [], incomplete: true })),
    ),
    tabVersions: versions,
    surroundings,
    askedAt,
  };
});
