import { stateAfter, type OperationRecord } from "../runtime/ModelContext.ts";
import { FsMap, untag } from "../runtime/Value.ts";
import type { Entity, GeometryState, Origin } from "./Model.ts";
import { writeSavedPick, type SavedValue } from "./SavedPick.ts";

/** A query that names an entity here and in Onshape, or why there's none to trust. */
export type WrittenPick = { readonly query: string } | { readonly refused: string };

/** What {@link writePick} reads besides the geometry. */
export interface PickSource {
  readonly state: GeometryState;
  /** The record of operation `id`, if it ran (see `ModelContext.operation`). */
  readonly operation: (id: readonly string[]) => OperationRecord | undefined;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- thrown and caught inside this synchronous module.
class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

const map = (entries: Readonly<Record<string, SavedValue | undefined>>): SavedValue => ({
  kind: "map",
  entries: new Map(
    Object.entries(entries)
      .flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const]))
      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
  ),
});
const array = (items: readonly SavedValue[]): SavedValue => ({ kind: "array", items });
const tagged = (tag: string, value: SavedValue): SavedValue => ({ kind: "tagged", tag, value });

/** std's `makeQuery` map as Onshape saves it. Ids are saved from the feature's own on. */
const made = (
  queryType: string,
  type: Entity["type"],
  operation: readonly string[],
  more: Readonly<Record<string, SavedValue | undefined>> = {},
): SavedValue =>
  tagged(
    "Query",
    map({
      ...more,
      entityType: tagged("EntityType", type),
      historyType: "CREATION",
      operationId: tagged("Id", array([{ kind: "parts", parts: operation }])),
      queryType,
    }),
  );

/**
 * Writes the query Onshape would save for a picked `entity`, so that a pick made on a local rebuild
 * names the same thing there. It follows how the entity was made (see PickQuery.ts, which reads
 * these), so it still finds it once sizes change.
 *
 * Only kinds of picks Onshape has been seen to write are written, in exactly its form: the default
 * and other planes; a sketch's curves and points; the ends, sides and edges an extrude or revolve
 * made from sketch curves; and the edges its boolean left where it met a part. The rest is refused:
 * what a later feature cut in pieces or merged, copies, and blends. The caller must still resolve
 * the query and see that it finds `entity` and nothing else.
 */
export function writePick(source: PickSource, entity: Entity): WrittenPick {
  try {
    return { query: written(source, entity) };
  } catch (error) {
    if (error instanceof Refused) return { refused: error.message };
    throw error;
  }
}

function written(source: PickSource, entity: Entity): string {
  const { state } = source;
  // Planes and the origin, named by their feature: what the panel's own picks of them hold too.
  if (entity.construction && entity.type !== "EDGE" && !entity.sketch) {
    const [featureId, ...inside] = entity.createdBy;
    if (featureId === undefined || inside.length) return refuse("It isn't a feature's own plane.");
    return `qCreatedBy(makeId(${JSON.stringify(featureId)}), EntityType.${entity.type})`;
  }
  return `qCompressed(1.0,${JSON.stringify(writeSavedPick(described({ ...source, state }, entity)))},id)`;
}

/** How Onshape describes `entity` in a saved pick. */
function described(source: PickSource, entity: Entity): SavedValue {
  const { state } = source;
  if (entity.sketch) {
    const { sketchId, entityId } = entity.sketch;
    if (entityId === null) return refuse("Sketch regions can't be named by a pick yet.");
    const parts = entityId.split(".");
    return made("SKETCH_ENTITY", entity.type, [...sketchId, "wireOp"], {
      sketchEntityId: parts.length > 1 ? { kind: "parts", parts } : entityId,
    });
  }
  const origins = state.origins.get(entity.id) ?? [];
  // An edge drawn on the part's own face is where the two meet, too, and that's its name after.
  const meeting = origins.filter(({ kind }) => kind === "INTERSECT");
  const origin = meeting[0] ?? origins[0];
  if (!origin) return refuse("It isn't known how this was made.");
  // Cut in pieces or merged with something: Onshape tells those apart by more than how they began.
  if (state.continued.get(entity.id)?.length)
    return refuse("A later feature cut or merged this, so a pick can't name it for certain.");
  for (const [id, parents] of state.continued)
    if (parents.includes(entity.id) && state.entities.has(id))
      return refuse("A later feature cut or merged this, so a pick can't name it for certain.");
  const { operation } = origin;
  const boolean = [...operation, "boolean"];
  if (origin.kind === "INTERSECT") {
    if (meeting.length > 1 || entity.type !== "EDGE")
      return refuse("This edge was made more than once.");
    return met(source, origin);
  }
  const raw = swept(source, entity, origin);
  // What a feature adds to a part keeps its name. What its cut leaves is a copy of the tool's.
  return cuts(source.operation(boolean))
    ? made("COPY", entity.type, [...boolean, "opBoolean"], { derivedFrom: raw })
    : raw;
}

const cuts = (record: OperationRecord | undefined) => {
  const definition = record?.builtin === "opBoolean" ? untag(record.definition) : undefined;
  return definition instanceof FsMap && untag(definition.getField("operationType")) !== "UNION";
};

const SWEEPS = new Set(["opExtrude", "opRevolve"]);

/** A face or edge an extrude or revolve made, by the sketch curves it's from. */
function swept(source: PickSource, entity: Entity, origin: Origin): SavedValue {
  const { kind, operation, from } = origin;
  const builtin = source.operation(operation)?.builtin;
  if (builtin === undefined || !SWEEPS.has(builtin) || entity.type === "VERTEX")
    return refuse("Only what an extrude or revolve made can be named by a pick yet.");
  if (kind !== "SWEPT" && kind !== "START" && kind !== "END")
    return refuse("Copies, fillets and chamfers can't be named by a pick yet.");
  const cap = kind !== "SWEPT";
  return made(`${cap ? "CAP" : "SWEPT"}_${entity.type}`, entity.type, [...operation, builtin], {
    disambiguationData: array([
      map({
        disambiguationType: "ORIGINAL_DEPENDENCY",
        originals: array(curvesOf(source.state, from).map((curve) => described(source, curve))),
      }),
    ]),
    isStart: cap ? kind === "START" : undefined,
  });
}

/** The sketch curves `ids` were made from in the end, in the order they were drawn. */
function curvesOf(state: GeometryState, ids: readonly string[]): Entity[] {
  const curves = new Map<string, Entity>();
  const seen = new Set<string>();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const entity = state.entities.get(id);
    if (entity?.sketch && entity.sketch.entityId !== null) {
      curves.set(id, entity);
      continue;
    }
    const from = (state.origins.get(id) ?? []).flatMap((origin) => origin.from);
    if (from.length === 0) refuse("It isn't made from sketch curves alone.");
    queue.push(...from);
  }
  return [...curves.values()].toSorted((a, b) => a.order - b.order);
}

/** The edge a feature's boolean made where a face of the part met one of the feature's own. */
function met(source: PickSource, { operation, from }: Origin): SavedValue {
  if (source.operation(operation)?.builtin !== "opBoolean" || operation.at(-1) !== "boolean")
    return refuse("Only edges an extrude or revolve left can be named by a pick yet.");
  const own = operation.slice(0, -1).join(".");
  const after = stateAfter(source.state, operation);
  if (!after || from.length !== 2) return refuse("It isn't known how this edge was made.");
  const sides = from.map((id) => {
    const origins = after.origins.get(id) ?? [];
    const face = after.entities.get(id);
    if (!face || !origins[0]) return refuse("It isn't known which faces this edge lay between.");
    if (after.continued.get(id)?.length)
      return refuse("This edge lies on a face a feature cut or merged.");
    const tool = origins[0].operation.join(".") === own;
    // As they were before the boolean: the feature's own face isn't carried on by it yet.
    return {
      tool,
      face: tool ? swept(source, face, origins[0]) : described({ ...source, state: after }, face),
    };
  });
  const [part, feature] = sides.toSorted((a, b) => Number(a.tool) - Number(b.tool));
  if (part!.tool || !feature!.tool) return refuse("This edge isn't between a part and a feature.");
  return made("INTERSECT", "EDGE", [...operation, "opBoolean"], {
    derivedFrom: array([part!.face, feature!.face]),
  });
}
