import {
  type CadAssembly,
  type CadAssemblyPiece,
  type CadPartStudioRef,
  type CadShapeSource,
  OnshapeDocumentId,
  OnshapeElementId,
  type OnshapeError,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  OnshapeVersionId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OnshapeBridge } from "../OnshapeBridge.ts";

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
    instances: Instances,
    occurrences: Schema.Array(
      Schema.Struct({
        path: Schema.Array(Schema.String),
        transform: Schema.Array(Schema.Finite),
        hidden: Schema.Boolean,
      }),
    ),
  }),
  subAssemblies: Schema.Array(Schema.Struct({ ...Reference.fields, instances: Instances })),
});
const decodeDefinition = Schema.decodeUnknownEffect(Definition);
const decodeReference = Schema.decodeUnknownOption(Reference);
const decodeTabs = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
);

const sourceOf = (reference: typeof Reference.Type): CadShapeSource => ({
  documentId: reference.documentId,
  elementId: reference.elementId,
  microversionId: reference.documentMicroversion,
  versionId: reference.documentVersion ?? null,
  configuration: reference.fullConfiguration || reference.configuration || "default",
});
const keyOf = (source: CadShapeSource) =>
  [
    source.documentId,
    source.elementId,
    source.microversionId,
    source.versionId,
    source.configuration,
  ].join(" ");

const TOLERANCE = 1e-6;
/** Onshape writes a place row by row. Null for one that also scales or mirrors, which cannot be drawn. */
const columnsOf = (rows: ReadonlyArray<number>) => {
  if (rows.length !== 16) return null;
  const column = (at: number) => [rows[at]!, rows[4 + at]!, rows[8 + at]!, rows[12 + at]!] as const;
  const [x, y, z, place] = [column(0), column(1), column(2), column(3)];
  const dot = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
    a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const cross = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  const isRigid =
    // The first two at right angles and of length one, and the third where a right hand has it.
    [dot(x, x) - 1, dot(y, y) - 1, dot(x, y), dot(z, z) - 1, dot(cross, z) - 1].every(
      (error) => Math.abs(error) < TOLERANCE,
    ) && [x[3], y[3], z[3], place[3] - 1].every((error) => Math.abs(error) < TOLERANCE);
  return isRigid ? [...x, ...y, ...z, ...place] : null;
};

/** `path` as text. Onshape's ids have no spaces. */
const pathKey = (path: ReadonlyArray<string>) => path.join(" ");

/** The sources and the pieces, in the order of Onshape's own tree. */
const piecesOf = ({ rootAssembly, subAssemblies }: typeof Definition.Type) => {
  const groups = new Map(
    subAssemblies.map((group) => [keyOf(sourceOf(group)), group.instances] as const),
  );
  const places = new Map(rootAssembly.occurrences.map((place) => [pathKey(place.path), place]));
  const sources = new Map<string, { readonly source: CadShapeSource; readonly at: number }>();
  const pieces: Array<CadAssemblyPiece> = [];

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
    const place = places.get(pathKey(path));
    const transform = place === undefined ? null : columnsOf(place.transform);
    const isHidden = isAboveHidden || (place?.hidden ?? false);
    const reference = instance.type === "Assembly" ? decodeReference(instance) : Option.none();
    const inside = Option.getOrUndefined(
      Option.map(reference, (group) => groups.get(keyOf(sourceOf(group)))),
    );
    const isPart = instance.type === "Part";
    const shape = isPart && !instance.suppressed ? shapeOf(instance) : null;
    const isKnown = transform !== null && (isPart ? shape !== null : inside !== undefined);
    const state = instance.suppressed
      ? "suppressed"
      : isPart && instance.partId === ""
        ? "lost"
        : !isKnown
          ? "unreadable"
          : isHidden
            ? "hidden"
            : "shown";
    pieces.push({
      path,
      name: instance.name ?? "",
      kind: instance.type === "Assembly" ? "group" : "part",
      state,
      transform,
      shape,
    });
    // Only as deep as Onshape gives places for, so this ends even if a group were inside itself.
    if (inside === undefined || instance.suppressed || place === undefined) return;
    for (const one of inside) add(one, path, isHidden);
  };
  for (const instance of rootAssembly.instances) add(instance, [], false);
  return { sources: Array.from(sources.values(), ({ source }) => source), pieces };
};

/**
 * Reads an assembly as it is in a workspace now. The answer says which version that is. A piece that
 * cannot be read is in it all the same and says so, because one of them must not cost the whole robot.
 */
export const readAssembly = Effect.fn("readAssembly")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly tab: Omit<CadPartStudioRef, "microversionId">;
  readonly accountId: OnshapeUserId;
}): Effect.fn.Return<CadAssembly, OnshapeError> {
  const { bridge, accountId, tab } = input;
  const { documentId, workspaceId, elementId } = tab;
  const get = Effect.fnUntraced(function* (path: string) {
    const { status, body } = yield* bridge.call({ route: "read", method: "GET", path, accountId });
    return status === 200 ? body : yield* new OnshapeUnavailableError({ maybeSent: true });
  });
  const notUnderstood = (cause: Schema.SchemaError) =>
    Effect.logError("Onshape described an assembly in a way we do not understand.", {
      cause,
    }).pipe(Effect.andThen(Effect.fail(new OnshapeUnavailableError({ maybeSent: true }))));
  const definition = yield* get(`/assemblies/d/${documentId}/w/${workspaceId}/e/${elementId}`).pipe(
    Effect.flatMap(decodeDefinition),
    Effect.catchTags({ SchemaError: notUnderstood }),
  );
  const microversionId = definition.rootAssembly.documentMicroversion;
  const tabs = yield* get(`/documents/d/${documentId}/m/${microversionId}/elements`).pipe(
    Effect.flatMap(decodeTabs),
    Effect.catchTags({ SchemaError: notUnderstood }),
  );
  return {
    formatVersion: 1,
    name: tabs.find(({ id }) => id === elementId)?.name ?? "Assembly",
    ref: { ...tab, microversionId },
    ...piecesOf(definition),
  };
});
