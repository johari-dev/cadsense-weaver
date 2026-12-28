import { creatorOf, stateAfter, stateBefore } from "../runtime/ModelContext.ts";
import { FsMap, keyOf, untag, type FsArray, type FsValue } from "../runtime/Value.ts";
import { ordered, type Entity, type EntityType, type GeometryState, type Origin } from "./Model.ts";
import { evaluateQuery, type QueryEnv } from "./Query.ts";
import { curveKind, ShapeSet, subShapes, xyz, type Oc, type Shape } from "./occt.ts";

type Curve = InstanceType<Oc["BRepAdaptor_Curve"]>;

/**
 * Resolves the queries Onshape saves for picked geometry (std's `makeQuery` maps, read back by
 * `@unpackQuery`). Each names an entity by how it was made: the operation, the way it was made
 * (`SWEPT_FACE`), and what from (the sketch curves, or the entities before the operation).
 *
 * Here an entity's way of being made is its `Origin`, and `GeometryState.continued` says what became
 * of it since. A pick must come out as exactly one entity (or the pieces of one, see
 * `isOneEdge`). When none or several fit, or it says
 * something about the entity this doesn't understand, the run stops: the nearest candidate could be
 * the wrong face.
 */
export function evaluatePick(env: QueryEnv, query: FsMap): Entity[] {
  const operation = query.getField("operationId");
  if (typeof operation !== "object") return resolvePick(env, query);
  const inState = answers.get(env.state) ?? new WeakMap<object, Map<string, Answer>>();
  answers.set(env.state, inState);
  const ofPick = inState.get(operation) ?? new Map<string, Answer>();
  inState.set(operation, ofPick);
  // Where nothing can be asked of the model, what depends on that isn't checked.
  const asks = [env.named, env.picked, env.oriented, env.frameOf, env.narrowed, env.acceptsOutline]
    .map(Boolean)
    .join();
  const key = `${asks}\n${contentOf(query)}`;
  const known = ofPick.get(key);
  if (known?.located.every(([id, found]) => env.locate(id).join("\n") === found))
    return [...known.found];
  const located: [readonly string[], string][] = [];
  let isOfState = true;
  // Anything else the model is asked could have another answer the next time.
  const asked =
    <Args extends unknown[], Result>(ask: ((...args: Args) => Result) | undefined) =>
    (...args: Args): Result => {
      isOfState = false;
      return ask!(...args);
    };
  const found = resolvePick(
    {
      ...env,
      locate: (id) => {
        const place = env.locate(id);
        located.push([id, place.join("\n")]);
        return place;
      },
      ...(env.named && { named: asked(env.named) }),
      ...(env.picked && { picked: asked(env.picked) }),
      ...(env.oriented && { oriented: asked(env.oriented) }),
      ...(env.frameOf && { frameOf: asked(env.frameOf) }),
      ...(env.acceptsOutline && { acceptsOutline: asked(env.acceptsOutline) }),
    },
    query,
  );
  if (isOfState) ofPick.set(key, { found, located });
  return [...found];
}

/**
 * What picks came to, by the state they were asked in, which never changes. std asks for the same one many
 * times over. An id in it can mean another feature inside a pattern (see `QueryEnv.locate`), so an answer
 * holds only where each still means the same. Every unpacked pick has an id object of its own, and its
 * answers go with it.
 */
interface Answer {
  readonly found: readonly Entity[];
  readonly located: readonly (readonly [id: readonly string[], place: string])[];
}
const answers = new WeakMap<GeometryState, WeakMap<object, Map<string, Answer>>>();

const identities = new WeakMap<object, number>();
let lastIdentity = 0;
/** A pick's fields. Values in it never change, so the same one is told by being the same object. */
const contentOf = (query: FsMap) =>
  JSON.stringify(
    query.entries().map(([key, value]) => {
      if (typeof value !== "object") return [keyOf(key), keyOf(value)];
      const identity = identities.get(value) ?? ++lastIdentity;
      identities.set(value, identity);
      return [keyOf(key), identity];
    }),
  );

function resolvePick(env: QueryEnv, query: FsMap): Entity[] {
  checkFields(env, query);
  // Sketch curves and points are named outright, so std's own query for them finds the one.
  if (text(query, "queryType") === "SKETCH_ENTITY") {
    const found = named(env, query, [query.set("savedPick", undefined)]);
    return found.length === 1 ? found : uncertain(env, query, found.length);
  }
  const made = madeAs(env, query);
  // Several made alike are ambiguous even when one is left: the picked one may be the one that's
  // gone. A piece of something else made isn't another one.
  const since = stateAfter(env.state, parts(env, query));
  const separate = made.filter(
    (id) => !made.some((other) => other !== id && descends(env.state, id, other, since)),
  );
  const now = new Map<string, Entity>();
  let allThere = true;
  for (const id of separate) {
    const pieces = becameOf(env.state, id, since);
    if (!pieces.length) allThere = false;
    for (const entity of pieces) now.set(entity.id, entity);
  }
  const count = Math.max(now.size, separate.length > 1 ? separate.length : 0);
  return count === 1 || (allThere && isOneEdge(env, [...now.values()]))
    ? [...now.values()]
    : uncertain(env, query, count);
}

const uncertain = (env: QueryEnv, query: FsMap, count: number): never =>
  env.unsupported(
    `A saved pick (${describe(env, query)}) fits ${count === 0 ? "nothing" : `${count} entities`} in the local model, so it can't be resolved with certainty.`,
  );

/** The fields read here, by query type, besides the ones every pick has. */
const FIELDS: Readonly<Record<string, readonly string[]>> = {
  SWEPT_BODY: ["disambiguationData"],
  SWEPT_FACE: ["disambiguationData"],
  SWEPT_EDGE: ["disambiguationData"],
  CAP_FACE: ["disambiguationData", "isStart"],
  CAP_EDGE: ["disambiguationData", "isStart"],
  CAP_VERTEX: ["disambiguationData", "isStart"],
  SKETCH_ENTITY: ["sketchEntityId"],
  DUMMY: [],
  IMPRINT: ["disambiguationData", "derivedFrom"],
  INTERSECT: ["disambiguationData", "derivedFrom"],
  COPY: ["disambiguationData", "derivedFrom", "instanceName"],
  SPLIT: ["disambiguationData", "derivedFrom"],
  BLEND_FACE: ["disambiguationData"],
  BLEND_EDGE: ["blendedFrom", "blendedInto"],
  MERGE: ["derivedFrom", "fromTools"],
};
const COMMON_FIELDS = ["entityType", "historyType", "operationId", "queryType", "savedPick"];
/** Stops at a pick that says something about its entity this doesn't read. */
function checkFields(env: QueryEnv, query: FsMap): void {
  // A feature that was changed to another kind makes other things under the same id.
  const named =
    list(query.getField("operationId"))
      .map((part) => String(untag(part)))
      .at(-1) ?? "";
  const ran = /^op[A-Z]/.test(named) ? creatorOf(env.state, parts(env, query))?.builtin : undefined;
  if (ran !== undefined && ran !== named)
    env.unsupported(
      `A saved pick (${describe(env, query)}) names an operation that didn't run in the local model.`,
    );
  const known = FIELDS[text(query, "queryType")];
  // An unknown type has its own message (see `madeAs`).
  const unread = known
    ? query.entries().flatMap(([key]) => {
        const field = String(untag(key));
        return known.includes(field) || COMMON_FIELDS.includes(field) ? [] : [field];
      })
    : [];
  if (unread.length || text(query, "historyType") !== "CREATION")
    env.unsupported(
      `A saved pick (${describe(env, query)}) told apart by ${unread.join(" and ") || "its history"} is not supported locally yet.`,
    );
}

/**
 * Whether `edges` are one edge in Onshape: pieces of one circle, each running on into the next where
 * nothing else meets them. OpenCascade cuts a circle where its parameter wraps; Onshape's kernel
 * doesn't.
 */
function isOneEdge({ oc, state }: QueryEnv, edges: readonly Entity[]): boolean {
  const [first] = edges;
  if (first?.type !== "EDGE" || edges.some((edge) => edge.body !== first.body)) return false;
  const circles = edges.map((edge) => {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge.shape));
    if (curveKind(curve) !== "Circle") return null;
    const circle = curve.Circle();
    const [center, axis] = [xyz(circle.Location()), xyz(circle.Axis().Direction())];
    return { center, axis, radius: circle.Radius() };
  });
  const [one] = circles;
  const same = (a: readonly number[], b: readonly number[]) =>
    Math.hypot(...a.map((c, i) => c - b[i]!)) < 1e-9;
  if (
    !circles.every(
      (circle) =>
        one &&
        circle &&
        same(circle.center, one.center) &&
        Math.abs(circle.radius - one.radius) < 1e-9 &&
        (same(circle.axis, one.axis) ||
          same(
            circle.axis,
            one.axis.map((c) => -c),
          )),
    )
  )
    return false;
  const around = ordered(state, (edge) => edge.type === "EDGE" && edge.body === first.body).map(
    (edge) => ({ edge, corners: subShapes(oc, edge.shape, "VERTEX") }),
  );
  /** The one edge that `edge` runs on into at `corner`, if only the two meet there. */
  const next = (edge: Entity, corner: Shape) => {
    const others = around.filter(
      (other) => other.edge.id !== edge.id && other.corners.some((c) => c.IsSame(corner)),
    );
    return others.length === 1 ? others[0]!.edge.id : null;
  };
  const wanted = new Set(edges.map((edge) => edge.id));
  const reached = new Set([first.id]);
  const queue = [first];
  while (queue.length) {
    const edge = queue.pop()!;
    for (const corner of subShapes(oc, edge.shape, "VERTEX")) {
      const id = next(edge, corner);
      if (id === null || !wanted.has(id) || reached.has(id)) continue;
      reached.add(id);
      queue.push(state.entities.get(id)!);
    }
  }
  return reached.size === wanted.size;
}

const text = (query: FsMap, field: string): string => String(untag(query.getField(field)));
const typeOf = (query: FsMap) => text(query, "entityType") as EntityType;
/**
 * The operation's id here. Onshape makes entities under the id an operation was given plus the
 * operation's own name (`opExtrude`, `planeOp`), which picks include and std's ids don't.
 */
const parts = (env: QueryEnv, query: FsMap) => {
  const id = env.locate(
    (untag(query.getField("operationId")) as FsArray).map((part) => String(untag(part))),
  );
  return /^(op[A-Z]\w*|planeOp|pointOp)$/.test(id.at(-1) ?? "") ? id.slice(0, -1) : id;
};
const list = (value: FsValue): readonly FsValue[] => {
  const items = untag(value);
  return Array.isArray(items) ? items : items === undefined ? [] : [items];
};
const describe = (env: QueryEnv, query: FsMap) =>
  `${text(query, "queryType")} ${typeOf(query)} of ${parts(env, query).join(".")}`;
const mapOf = (env: QueryEnv, value: FsValue): FsMap => {
  const map = untag(value);
  return map instanceof FsMap ? map : env.unsupported("A saved pick holds something unexpected.");
};

/** A pick's `disambiguationData`, by type. Anything not read here stops the run. */
interface Disambiguation {
  /** `ORIGINAL_DEPENDENCY`: the sketch curves (or other entities) it all came from. */
  readonly originals: readonly FsValue[] | null;
  /** `TOPOLOGY`: entities it touches. */
  readonly touching: readonly FsValue[];
}
function disambiguation(env: QueryEnv, query: FsMap): Disambiguation {
  let originals: readonly FsValue[] | null = null;
  const touching: FsValue[] = [];
  for (const item of list(query.getField("disambiguationData"))) {
    const data = mapOf(env, item);
    const type = text(data, "disambiguationType");
    if (type === "ORIGINAL_DEPENDENCY" && !originals) originals = list(data.getField("originals"));
    else if (type === "TOPOLOGY") touching.push(...list(data.getField("entities")));
    else
      return env.unsupported(
        `A saved pick (${describe(env, query)}) told apart by ${type} is not supported locally yet.`,
      );
  }
  return { originals, touching };
}

/** Which origin a query type names; `isStart` picks the cap. */
function originKind(env: QueryEnv, query: FsMap): Origin["kind"] | null {
  switch (text(query, "queryType")) {
    case "SWEPT_BODY":
    case "SWEPT_FACE":
    case "SWEPT_EDGE":
      return "SWEPT";
    case "BLEND_FACE":
      return "BLEND";
    case "CAP_FACE":
    case "CAP_EDGE":
    case "CAP_VERTEX": {
      const isStart = untag(query.getField("isStart"));
      if (typeof isStart !== "boolean")
        return env.unsupported(
          `A saved pick (${describe(env, query)}) doesn't say which end it's on.`,
        );
      return isStart ? "START" : "END";
    }
    default:
      return null;
  }
}

/** The sketch curves (or other first entities) `ids` were made from in the end. */
function rootsOf(state: GeometryState, ids: Iterable<string>): Set<string> {
  const roots = new Set<string>();
  const seen = new Set<string>();
  const queue = [...ids];
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    // Where a boolean set an edge on another body, Onshape names it by the faces that met there.
    const origin = state.origins.get(id)?.at(-1);
    if (origin) queue.push(...origin.from);
    else roots.add(id);
  }
  return roots;
}
/** The entities a pick is described by, every one of which must be there. */
const named = (env: QueryEnv, query: FsMap, items: readonly FsValue[]): Entity[] =>
  items.flatMap((item) => {
    const found = evaluateQuery(env, item);
    return found.length
      ? found
      : env.unsupported(
          `A saved pick (${describe(env, query)}) refers to something that isn't there.`,
        );
  });
const idsOf = (entities: readonly Entity[]) => entities.map((entity) => entity.id);
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * An outline can start with three separate arcs of one circle. Onshape takes
 * the first and last three edges, then lists that first curve just once.
 * Only use this name when the whole sketch made one solid. A selection of
 * individual regions could name a different combination by the same curves.
 */
function namedByArcs(
  env: QueryEnv,
  query: FsMap,
  outline: readonly string[],
  wanted: ReadonlySet<string>,
) {
  const operation = creatorOf(env.state, parts(env, query));
  if (operation?.builtin !== "opExtrude") return false;
  const definition = untag(operation.definition);
  if (!(definition instanceof FsMap)) return false;
  const entities = untag(definition.getField("entities"));
  if (!(entities instanceof FsMap) || text(entities, "queryType") !== "UNION") return false;
  const [only, ...others] = list(entities.getField("subqueries"));
  const regions = untag(only);
  if (
    others.length ||
    !(regions instanceof FsMap) ||
    text(regions, "queryType") !== "SKETCH_REGION"
  )
    return false;

  // Ignore artificial breaks, including the seam of a circle. Only the two
  // ends of each uninterrupted arc occur an odd number of times.
  const ends = new Map<Entity, Shape[]>();
  const { before } = operation;
  for (const id of outline) {
    const edge = before.entities.get(id);
    const [imprint, more] = before.origins.get(id) ?? [];
    if (!edge || more || imprint?.kind !== "IMPRINT" || imprint.unsure || imprint.from.length !== 1)
      return false;
    const curve = before.entities.get(imprint.from[0]!);
    if (!curve?.sketch?.entityId || curve.type !== "EDGE") return false;
    const points = ends.get(curve) ?? [];
    for (const vertex of subShapes(env.oc, edge.shape, "VERTEX")) {
      const index = points.findIndex((point) => point.IsSame(vertex));
      if (index < 0) points.push(vertex);
      else points.splice(index, 1);
    }
    ends.set(curve, points);
  }
  const ordered = [...ends.keys()].sort((a, b) => a.order - b.order);
  const first = ordered[0];
  const matches =
    ordered.length > 4 &&
    first !== undefined &&
    ends.get(first)!.length >= 6 &&
    curveKind(new env.oc.BRepAdaptor_Curve(env.oc.TopoDS.Edge(first.shape))) === "Circle" &&
    ordered.every((curve) => keyOf(curve.sketch!.sketchId) === keyOf(first.sketch!.sketchId)) &&
    wanted.has(first.id) &&
    ordered.slice(-3).every((curve) => ends.get(curve)!.length === 2 && wanted.has(curve.id));
  if (!matches) return false;
  const name = operation.id.join(".");
  const signature = ordered.map((curve) => [
    curve.sketch!.sketchId,
    curve.sketch!.entityId,
    ends.get(curve)!.length,
  ]);
  return env.acceptsOutline?.(name, JSON.stringify(signature)) === true;
}

/**
 * The six curves that Onshape names a list of six or more curves of one sketch by: its first three and its
 * last three, as the sketch has them. So it shortened names of 7, 8, 9, 10 and 13 curves in a part of 2026;
 * one saved by an earlier version names all 16. Null for a shorter list, or one of several sketches.
 */
function shortened(state: GeometryState, all: ReadonlySet<string>) {
  if (all.size < 6) return null;
  const placed = [...all].map((id) => {
    const curve = state.entities.get(id);
    return { id, order: curve?.order ?? Number.NaN, sketch: curve?.createdBy[0] };
  });
  if (placed.some(({ order, sketch }) => Number.isNaN(order) || sketch !== placed[0]!.sketch))
    return null;
  const inOrder = placed.toSorted((a, b) => a.order - b.order);
  const [first, last] = [inOrder.slice(0, 3), inOrder.slice(-3)];
  return {
    named: new Set([...first, ...last].map(({ id }) => id)),
    /** Whether a curve can be one that such a name leaves out. */
    mayLeaveOut: (order: number) => order > first[2]!.order && order < last[0]!.order,
  };
}

/**
 * Whether the shortened name of what was made from the edges `outline` can also be the name of something
 * beside it in its sketch, or in another one, whatever regions that is made of together. Then it's not
 * known which of the two was picked. `env` is the model it was made in: a sketch drawn later can't tell. The same with a hole more or less in it doesn't count.
 */
function mayBeAnother(
  env: QueryEnv,
  outline: readonly string[],
  name: NonNullable<ReturnType<typeof shortened>>,
): boolean {
  // The same for every state after it.
  const inState = others.get(env.state) ?? new Map<string, boolean>();
  others.set(env.state, inState);
  const key = [...outline, "", ...name.named].join("\n");
  const known = inState.get(key) ?? findAnother(env, outline, name);
  inState.set(key, known);
  return known;
}
const others = new WeakMap<GeometryState, Map<string, boolean>>();

function findAnother(
  { oc, state }: QueryEnv,
  outline: readonly string[],
  { named, mayLeaveOut }: NonNullable<ReturnType<typeof shortened>>,
): boolean {
  const drawn = new Map<string, Entity[]>();
  for (const entity of state.entities.values()) {
    const [sketch] = entity.createdBy;
    if (entity.sketch !== null && sketch !== undefined)
      drawn.set(sketch, [...(drawn.get(sketch) ?? []), entity]);
  }
  const outer = new ShapeSet<true>(oc);
  for (const id of outline) {
    const edge = state.entities.get(id);
    if (!edge) return true;
    outer.set(edge.shape, true);
  }
  const home = state.entities.get([...named][0]!)!.createdBy[0];
  let isFound = false;
  const isOneIn = (entities: readonly Entity[]) => {
    const curves = new ShapeSet<ReadonlySet<string>>(oc);
    for (const { id, type, shape } of entities)
      if (type === "EDGE") curves.set(shape, rootsOf(state, [id]));
    const regions = entities.flatMap(({ type, shape }) =>
      type === "FACE" ? [subShapes(oc, shape, "EDGE")] : [],
    );
    /** Whether an edge can be on the outside of something with this name. */
    const mayBound = (edge: Shape) =>
      [...(curves.get(edge) ?? [])].every((id) => {
        const curve = state.entities.get(id);
        return (
          named.has(id) ||
          curve === undefined ||
          curve.createdBy[0] !== home ||
          mayLeaveOut(curve.order)
        );
      });
    const users = new ShapeSet<number[]>(oc);
    regions.forEach((edges, i) => {
      for (const edge of edges) users.set(edge, [...(users.get(edge) ?? []), i]);
    });
    /** The regions next to region `at`, with the edge between; null for what's outside of all. */
    const beside = (at: number) =>
      regions[at]!.map((edge) => ({
        edge,
        other: users.get(edge)!.find((one) => one !== at) ?? null,
      }));

    // Its own regions are those that an odd number of its edges lie between and the outside.
    const isOwn = new Map<number, boolean>();
    const toSee = regions.flatMap((_, i) =>
      beside(i).some(({ other }) => other === null) ? [i] : [],
    );
    for (const i of toSee)
      isOwn.set(i, outer.has(beside(i).find(({ other }) => other === null)!.edge));
    while (toSee.length) {
      const at = toSee.pop()!;
      for (const { edge, other } of beside(at)) {
        const is = isOwn.get(at)! !== outer.has(edge);
        if (other === null ? is : isOwn.has(other) && isOwn.get(other) !== is) return true;
        if (other === null || isOwn.has(other)) continue;
        isOwn.set(other, is);
        toSee.push(other);
      }
    }
    if ([...isOwn.values()].includes(true)) isFound = true;

    // Regions with an edge between them that can't be on the outside only go together.
    const groupOf = new Map<number, number>();
    const groups: { regions: number[]; isOpen: boolean }[] = [];
    regions.forEach((_, start) => {
      if (groupOf.has(start)) return;
      const group = { regions: [] as number[], isOpen: false };
      const queue = [start];
      while (queue.length) {
        const at = queue.pop()!;
        if (groupOf.has(at)) continue;
        groupOf.set(at, groups.length);
        group.regions.push(at);
        for (const { edge, other } of beside(at)) {
          if (mayBound(edge)) continue;
          if (other === null) group.isOpen = true;
          else queue.push(other);
        }
      }
      groups.push(group);
    });
    const closed = groups.filter(({ isOpen }) => !isOpen);
    const own = closed.filter((group) => group.regions.some((at) => isOwn.get(at)));
    const others = closed.filter((group) => !own.includes(group));
    const canHaveName = (some: typeof closed) => {
      const around = new Set(
        some.flatMap((group) =>
          group.regions.flatMap((at) =>
            regions[at]!.flatMap((edge) => [...(curves.get(edge) ?? [])]),
          ),
        ),
      );
      return [...named].every((id) => around.has(id));
    };
    return own.length === 0
      ? canHaveName(others)
      : own.some((left) => canHaveName([...others, ...own.filter((one) => one !== left)]));
  };
  return [...drawn.values()].some(isOneIn) || !isFound;
}

// Several picks can name different pieces of the same operation. Only the
// original ids depend on this immutable map. Resolve their descendants anew.
const madeIds = new WeakMap<GeometryState["origins"], Map<string, readonly string[]>>();

/** Ids of every entity of `type` that `operation` made as `kind`, gone or not. */
function madeBy(state: GeometryState, operation: string, kind: Origin["kind"], type: EntityType) {
  let index = madeIds.get(state.origins);
  if (!index) {
    index = new Map();
    madeIds.set(state.origins, index);
  }
  const key = JSON.stringify([operation, kind, type]);
  const cached = index.get(key);
  if (cached) return cached;
  const found: string[] = [];
  for (const [id, origins] of state.origins)
    for (const origin of origins)
      if (
        origin.kind === kind &&
        origin.type === type &&
        origin.operation.join(".") === operation
      ) {
        found.push(id);
        break;
      }
  index.set(key, found);
  return found;
}

/** The ids of the entities a saved pick names, as its operation made them. */
function madeAs(env: QueryEnv, query: FsMap): readonly string[] {
  const kind = text(query, "queryType");
  const type = typeOf(query);
  const operation = parts(env, query).join(".");
  const origin = originKind(env, query);
  if (origin) {
    const { originals, touching } = disambiguation(env, query);
    if (touching.length)
      return env.unsupported(
        `A saved pick (${describe(env, query)}) told apart by what it touches is not supported locally yet.`,
      );
    const made = madeBy(env.state, operation, origin, type);
    if (!originals) return made;
    const wanted = rootsOf(env.state, idsOf(named(env, query, originals)));
    // By what this operation made it from: a boolean since may have said more about it.
    const from = (id: string) =>
      env.state.origins
        .get(id)!
        .flatMap((made) =>
          made.kind === origin && made.operation.join(".") === operation ? made.from : [],
        );
    const exact = made.filter((id) => sameSet(rootsOf(env.state, from(id)), wanted));
    if (type === "BODY" && origin === "SWEPT" && wanted.size === 4) {
      // A split can leave an exact four-curve match for a previously shortened name.
      if (exact.length) return env.acceptsOutline?.(operation, undefined) === false ? [] : exact;
      return made.length === 1 && namedByArcs(env, query, from(made[0]!), wanted) ? made : [];
    }
    // A face at an end is bounded as the body is. Others, and edges, aren't named by an outline.
    const isOutlined = type === "BODY" || (type === "FACE" && ["START", "END"].includes(origin));
    if (!isOutlined || wanted.size !== 6) return exact;
    const names = new Map(
      made.flatMap((id) => {
        const name = shortened(env.state, rootsOf(env.state, from(id)));
        return name && sameSet(name.named, wanted) ? [[id, name] as const] : [];
      }),
    );
    const fitting = [...new Set([...exact, ...names.keys()])];
    if (fitting.length === 0) return [];
    // Each has to be sure, also of several: they can be pieces of one, and all but one of them gone.
    const { before } = around(env, query);
    const isSure = (id: string) => {
      const name = names.get(id);
      return name === undefined || !mayBeAnother(before, from(id), name);
    };
    return fitting.every(isSure) ? fitting : [];
  }
  switch (kind) {
    case "DUMMY":
      return ordered(
        env.state,
        (entity) => entity.type === type && entity.createdBy.join(".") === operation,
      ).map((entity) => entity.id);
    case "IMPRINT":
      return imprinted(env, query);
    case "COPY":
    case "SPLIT":
      return copied(env, query);
    case "MERGE":
      return merged(env, query);
    case "BLEND_EDGE":
      return blendEdge(env, query);
    case "INTERSECT":
      // A sketch's curves cross at its regions' corners; elsewhere it's an edge between faces.
      return type === "VERTEX" && operation.endsWith(".imprint")
        ? imprinted(env, query)
        : between(env, query);
    default:
      return env.unsupported(
        `A saved pick made by ${kind} (${describe(env, query)}) is not supported locally yet.`,
      );
  }
}

/**
 * What `id` was before (see `GeometryState.continued`), counting only what happened after `since`: a
 * split's piece may keep the whole's id, which the others came from, but not from the piece.
 */
const parentsOf = (state: GeometryState, id: string, since?: GeometryState) => {
  const before = since?.continued.get(id);
  return (state.continued.get(id) ?? []).filter((parent) => !before?.includes(parent));
};

/** Whether `id` is what became of `earlier`, over any number of operations after `since`. */
function descends(
  state: GeometryState,
  id: string,
  earlier: string,
  since?: GeometryState,
): boolean {
  const seen = new Set<string>();
  const queue = [...parentsOf(state, id, since)];
  while (queue.length) {
    const next = queue.pop()!;
    if (next === earlier) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...parentsOf(state, next, since));
  }
  return false;
}

// Most picks stay one entity. Index the immutable history once so they need no scan of
// the studio. Walk through removed pieces too, but only along links added after the pick.
const children = new WeakMap<GeometryState["continued"], Map<string, string[]>>();
function becameOf(state: GeometryState, id: string, since?: GeometryState): Entity[] {
  let byParent = children.get(state.continued);
  if (!byParent) {
    byParent = new Map();
    for (const [child, parents] of state.continued)
      for (const parent of parents) {
        const list = byParent.get(parent);
        if (list) list.push(child);
        else byParent.set(parent, [child]);
      }
    children.set(state.continued, byParent);
  }
  const found = new Set([id]);
  for (const parent of found)
    for (const child of byParent.get(parent) ?? [])
      if (!since?.continued.get(child)?.includes(parent)) found.add(child);
  if (found.size > 1) return ordered(state, (entity) => found.has(entity.id));
  const current = state.entities.get(id);
  return current ? [current] : [];
}

/** The model just before and just after a pick's operation ran. */
function around(env: QueryEnv, query: FsMap): { before: QueryEnv; after: QueryEnv } {
  const id = parts(env, query);
  const [before, after] = [stateBefore(env.state, id), stateAfter(env.state, id)];
  return before && after
    ? { before: { ...env, state: before }, after: { ...env, state: after } }
    : env.unsupported(
        `A saved pick (${describe(env, query)}) names an operation that didn't run in the local model.`,
      );
}

/** One entity a pick refers to, or the pieces of one edge (see `isOneEdge`): never empty. */
type Whole = readonly [Entity, ...Entity[]];

/**
 * The entity a pick refers to inside another (what it derives from, or touches): as it was before
 * the pick's operation, or if that operation made it too, as it was after.
 */
function inner(env: QueryEnv, query: FsMap, item: FsValue): Whole {
  const { before, after } = around(env, query);
  const held = mapOf(env, item);
  const same = parts(env, held).join(".") === parts(env, query).join(".");
  // A pick stops at several, unless they're pieces of one edge.
  const [found, ...pieces] = evaluateQuery(same ? after : before, held);
  return found
    ? [found, ...pieces]
    : env.unsupported(
        `A saved pick (${describe(env, query)}) refers to something that isn't there.`,
      );
}

/** The model on either side of an operation. */
type Around = ReturnType<typeof around>;

/** Whether entity `id`, as an operation left it, is `earlier` or what the operation made of it. */
const cameFrom = ({ before, after }: Around, id: string, earlier: Whole) => {
  const parents = parentsOf(after.state, id, before.state);
  return earlier.some((piece) => id === piece.id || parents.includes(piece.id));
};

/** Whether `entity` holds, bounds or meets, along an edge or at a vertex, what became of `earlier`. */
function touches(step: Around, entity: Entity, earlier: Whole): boolean {
  const { oc, state } = step.after;
  const others = [...state.entities.values()].filter(
    (other) =>
      other.type === earlier[0].type && other.id !== entity.id && cameFrom(step, other.id, earlier),
  );
  if (entity.type === "BODY") return others.some((other) => other.body === entity.id);
  const kind = entity.type === "FACE" ? "EDGE" : "VERTEX";
  const own = entity.type === "VERTEX" ? [entity.shape] : subShapes(oc, entity.shape, kind);
  return others.some((other) =>
    (other.type === kind ? [other.shape] : subShapes(oc, other.shape, kind)).some((part) =>
      own.some((mine) => mine.IsSame(part)),
    ),
  );
}

/** Of the entities `ids` an operation left, the ones that touch everything the pick says. */
function touchingAll(env: QueryEnv, query: FsMap, ids: readonly string[]): string[] {
  const { originals, touching } = disambiguation(env, query);
  if (originals)
    return env.unsupported(
      `A saved pick (${describe(env, query)}) told apart by what it came from is not supported locally yet.`,
    );
  if (touching.length === 0) return [...ids];
  const step = around(env, query);
  const neighbors = touching.map((item) => inner(env, query, item));
  return ids.filter((id) => {
    const entity = step.after.state.entities.get(id);
    return entity && neighbors.every((neighbor) => touches(step, entity, neighbor));
  });
}

/**
 * `COPY`: what became of an entity in an operation that took its body in (a boolean's tool), or with
 * an `instanceName`, the copy a pattern made of it. `SPLIT`: a piece an operation cut it into.
 */
function copied(env: QueryEnv, query: FsMap): string[] {
  const step = around(env, query);
  const { after } = step;
  const seed =
    text(query, "queryType") === "SPLIT"
      ? splitFrom(env, query, step)
      : inner(env, query, query.getField("derivedFrom"));
  const name = query.getField("instanceName");
  const instance = [...parts(env, query), String(untag(name))].join(".");
  const isCopy = (id: string) =>
    (after.state.origins.get(id) ?? []).some(
      (origin) =>
        origin.kind === "COPY" &&
        origin.operation.join(".") === instance &&
        seed.some((piece) => origin.from.includes(piece.id)),
    );
  const found = ordered(
    after.state,
    (entity) =>
      entity.type === typeOf(query) &&
      (name === undefined ? cameFrom(step, entity.id, seed) : isCopy(entity.id)),
  );
  return touchingAll(
    env,
    query,
    found.map((entity) => entity.id),
  );
}

/** Entities as the edges Onshape has: pieces that run on into each other together, others alone. */
function wholes(env: QueryEnv, entities: readonly Entity[]): Whole[] {
  const groups = entities.map((entity): Whole => [entity]);
  for (let i = 0; i < groups.length; i++)
    for (let j = i + 1; j < groups.length; j++)
      if (isOneEdge(env, [...groups[i]!, ...groups[j]!])) {
        groups[i] = [...groups[i]!, ...groups[j]!];
        groups.splice(j, 1);
        j = i;
      }
  return groups;
}

/**
 * What a `SPLIT` pick's operation cut into pieces. That can itself be one of the pieces an earlier
 * operation left, told apart only by `ORDER`, a number Onshape doesn't explain. Then it's the one
 * this operation did cut, if it cut no other.
 */
function splitFrom(env: QueryEnv, query: FsMap, step: Around): Whole {
  const item = query.getField("derivedFrom");
  const held = mapOf(env, item);
  const said = list(held.getField("disambiguationData"));
  const rest = said.filter((data) => text(mapOf(env, data), "disambiguationType") !== "ORDER");
  if (text(held, "queryType") !== "SPLIT" || rest.length === said.length)
    return inner(env, query, item);
  checkFields(env, held);
  const { state } = step.before;
  const since = stateAfter(state, parts(env, held));
  const pieces = madeAs(step.before, held.set("disambiguationData", rest)).flatMap((id) =>
    becameOf(state, id, since),
  );
  const [cut, ...others] = wholes(step.before, pieces).filter((piece) => {
    const left = ordered(step.after.state, (entity) => cameFrom(step, entity.id, piece));
    return wholes(step.after, left).length > 1;
  });
  return cut && !others.length
    ? cut
    : env.unsupported(
        `A saved pick (${describe(env, held)}) told apart only by its ORDER can't be resolved with certainty.`,
      );
}

/** `INTERSECT`: the edge an operation made where two faces met. */
function between(env: QueryEnv, query: FsMap): string[] {
  const sides = list(query.getField("derivedFrom"));
  if (typeOf(query) !== "EDGE" || sides.length !== 2)
    return env.unsupported(
      `A saved pick (${describe(env, query)}) of more than an edge between two faces is not supported locally yet.`,
    );
  const step = around(env, query);
  const { after } = step;
  const operation = parts(env, query).join(".");
  const [p, q] = [inner(env, query, sides[0]), inner(env, query, sides[1])];
  const made = madeBy(after.state, operation, "INTERSECT", "EDGE").filter((id) => {
    const [a, b] = after.state.origins
      .get(id)!
      .find((origin) => origin.kind === "INTERSECT" && origin.operation.join(".") === operation)!
      .from as [string, string];
    const meets = (one: Whole, other: Whole) => cameFrom(step, a, one) && cameFrom(step, b, other);
    return meets(p, q) || meets(q, p);
  });
  return touchingAll(env, query, made);
}

/** `MERGE`: what several entities, of a boolean's targets and tools, became together. */
function merged(env: QueryEnv, query: FsMap): string[] {
  const step = around(env, query);
  const { before, after } = step;
  const parents = [
    ...list(query.getField("derivedFrom")),
    ...list(query.getField("fromTools")),
  ].map((item) => inner(env, query, item));
  if (parents.length < 2)
    return env.unsupported(
      `A saved pick (${describe(env, query)}) of one entity merged isn't known.`,
    );
  return touchingAll(
    env,
    query,
    ordered(
      after.state,
      (entity) =>
        entity.type === typeOf(query) &&
        parents.every((parent) => cameFrom(step, entity.id, parent)) &&
        // Something else merged in too would make it another entity than the one named.
        parentsOf(after.state, entity.id, before.state).every((id) =>
          parents.some((parent) => parent.some((piece) => piece.id === id)),
        ),
    ).map((entity) => entity.id),
  );
}

/** `BLEND_EDGE`: where the face a fillet or chamfer put in place of an edge meets another face. */
function blendEdge(env: QueryEnv, query: FsMap): string[] {
  const step = around(env, query);
  const { after } = step;
  const operation = parts(env, query).join(".");
  const edges = list(query.getField("blendedFrom"))
    .map((item) => inner(env, query, item))
    .filter(([entity]) => entity.type === "EDGE");
  const [into, ...others] = list(query.getField("blendedInto")).map((item) =>
    inner(env, query, item),
  );
  const [edge] = edges;
  if (!edge || edges.length > 1 || into?.[0].type !== "FACE" || others.length)
    return env.unsupported(
      `A saved pick (${describe(env, query)}) of anything but one edge's blend meeting one face is not supported locally yet.`,
    );
  const blends = new Set(
    madeBy(after.state, operation, "BLEND", "FACE").filter((id) =>
      after.state.origins
        .get(id)!
        .some((origin) => edge.some((piece) => origin.from.includes(piece.id))),
    ),
  );
  const made = madeBy(after.state, operation, "INTERSECT", "EDGE").filter((id) => {
    const [a, b] = after.state.origins.get(id)!.at(-1)!.from as [string, string];
    const meets = (one: string, other: string) => blends.has(one) && cameFrom(step, other, into);
    return meets(a, b) || meets(b, a);
  });
  return touchingAll(env, query, made);
}

/**
 * `IMPRINT`: a region of a sketch, or an edge of one. A region is told apart by the edges along it,
 * each with 1 when the region is on the left of its curve (as drawn) or -1 on the right; an edge by
 * the curve it's a piece of and the vertices it starts (-1) or ends (1) at.
 */
function imprinted(env: QueryEnv, query: FsMap): string[] {
  const operation = parts(env, query);
  if (operation.at(-1) !== "imprint")
    return env.unsupported(`A saved pick (${describe(env, query)}) is not supported locally yet.`);
  const sketch = operation.slice(0, -1).join(".");
  const { originals, touching } = disambiguation(env, query);
  if (originals)
    return env.unsupported(
      `A saved pick (${describe(env, query)}) of a region by its curves is not supported locally yet.`,
    );
  const sided = touching.map((item) => {
    const [entity, sense] = list(item);
    const side = untag(sense);
    if (side !== 1 && side !== -1)
      return env.unsupported(
        `A saved pick (${describe(env, query)}) without sides can't be resolved.`,
      );
    const held = mapOf(env, entity);
    checkFields(env, held);
    return { made: madeAs(env, held), curves: curvesOf(env, held), side };
  });
  const candidates = madeBy(env.state, sketch, "IMPRINT", typeOf(query)).flatMap(
    (id) => env.state.entities.get(id) ?? [],
  );
  // Which side of a clockwise curve counts as its left isn't known.
  const along = sided.flatMap(({ made }) => [...rootsOf(env.state, made)]);
  if (along.some((id) => env.state.entities.get(id)?.sketch?.clockwise))
    return env.unsupported(
      `A saved pick (${describe(env, query)}) beside a clockwise curve is not supported locally yet.`,
    );
  const shapesOf = (ids: readonly string[]) =>
    ids.flatMap((id) => env.state.entities.get(id)?.shape ?? []);
  if (typeOf(query) === "FACE") {
    if (sided.length === 0 || query.getField("derivedFrom") !== undefined)
      return env.unsupported(
        `A saved pick (${describe(env, query)}) that doesn't name its region by its edges is not supported locally yet.`,
      );
    return candidates
      .filter((region) =>
        sided.every(({ made, curves: [curve], side }) =>
          subShapes(
            env.oc,
            region.shape.Oriented(env.oc.TopAbs_Orientation.TopAbs_FORWARD),
            "EDGE",
          ).some(
            (edge) =>
              shapesOf(made).some((shape) => shape.IsSame(edge)) &&
              (String(edge.Orientation()) === "TopAbs_REVERSED" ? -1 : 1) *
                sense(env, edge, curve!) ===
                side,
          ),
        ),
      )
      .map((region) => region.id);
  }
  const curves = curvesOf(env, query);
  const made = candidates.filter((entity) => {
    const from = env.state.origins.get(entity.id)![0]!.from;
    return curves.length > 0 && curves.every((curve) => from.includes(curve));
  });
  if (typeOf(query) !== "EDGE") {
    if (sided.length)
      return env.unsupported(
        `A saved pick (${describe(env, query)}) told apart by what it touches is not supported locally yet.`,
      );
    return made.map((entity) => entity.id);
  }
  return made
    .filter((edge) =>
      sided.every(({ made: vertices, side }) => {
        const curve = new env.oc.BRepAdaptor_Curve(env.oc.TopoDS.Edge(edge.shape));
        const atStart = side * sense(env, edge.shape, curves[0]!) === -1;
        const at = xyz(curve.Value(atStart ? curve.FirstParameter() : curve.LastParameter()));
        return shapesOf(vertices).some((vertex) => {
          const point = xyz(env.oc.BRep_Tool.Pnt(env.oc.TopoDS.Vertex(vertex)));
          return Math.hypot(at[0] - point[0], at[1] - point[1], at[2] - point[2]) < 1e-8;
        });
      }),
    )
    .map((edge) => edge.id);
}

/** The curves a part of a sketch's regions was cut from. */
const curvesOf = (env: QueryEnv, query: FsMap): string[] =>
  idsOf(named(env, query, list(query.getField("derivedFrom"))));

/**
 * 1 where `edge`, cut from the curve entity `from`, runs the way that curve was drawn, or -1. Of
 * curves lying on each other, only one can have given the edge its own direction.
 */
function sense(env: QueryEnv, edge: Shape, from: string): 1 | -1 {
  const { oc } = env;
  const drawn = env.state.entities.get(from);
  // Which way Onshape takes the edge of a sketch's face isn't known.
  if (drawn?.type !== "EDGE" || typeof drawn.sketch?.entityId !== "string")
    return env.unsupported(
      "A saved pick of a region by something other than its sketch's curves is not supported locally yet.",
    );
  const [piece, whole] = [edge, drawn.shape].map(
    (shape) => new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape)),
  ) as [Curve, Curve];
  const [first, last] = [piece.FirstParameter(), piece.LastParameter()];
  // The middle, or another place when the middle is at an end of `drawn`, where a circle starts.
  for (const part of [0.5, 0.37]) {
    const at = piece.EvalD1(first + (last - first) * part);
    const nearest = new oc.BRepExtrema_DistShapeShape();
    nearest.LoadS1(new oc.BRepBuilderAPI_MakeVertex(at.Point).Vertex());
    nearest.LoadS2(drawn.shape);
    nearest.Perform(new oc.Message_ProgressRange());
    if (!nearest.IsDone() || nearest.Value() > 1e-7) break;
    if (String(nearest.SupportOnShape2(1).ShapeType()) !== "TopAbs_EDGE") continue;
    const there = whole.EvalD1(nearest.ParOnEdgeS2(1).t);
    return at.D1.Dot(there.D1) > 0 ? 1 : -1;
  }
  return env.unsupported("Which way a picked region's curve runs can't be settled locally.");
}
