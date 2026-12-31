import { dot, minus, scaled, unit } from "../builtins/edges.ts";
import { edgePoints } from "../builtins/faceEdit.ts";
import { flatNormal, type Entity } from "../geometry/Model.ts";
import {
  curveKind,
  ShapeSet,
  subShapes,
  surfaceKind,
  xyz,
  type Oc,
  type Shape,
} from "../geometry/occt.ts";
import { readSavedPick, SavedPickError, type SavedValue } from "../geometry/SavedPick.ts";
import { FsMap, keyOf, untag } from "../runtime/Value.ts";
import {
  queryText,
  referenceKey,
  type FeatureListJson,
  type ParameterJson,
  type SketchReferences,
} from "./FeatureList.ts";
import { namesSetBy, type Rebuild } from "./PartStudio.ts";

/** A rebuild that left out what it couldn't build, with what it was given. */
export interface Rebuilt {
  readonly list: FeatureListJson;
  readonly references?: SketchReferences;
  readonly rebuild: Rebuild;
}

export interface Changes {
  /**
   * The features that did something else than before, by id: new and edited ones, those that found or
   * left other geometry or variables, and those left out that may have.
   */
  readonly features: ReadonlySet<string>;
  /** The same omissions in order, with unchanged direct inputs, ignoring only implicit custom reads. */
  readonly sameOmittedInputs: boolean;
  /** A changed variable or cutter can matter on unmatched parts even when the local result stayed the same. */
  readonly changedInputs: ReadonlySet<string>;
  /** A feature pattern can repeat operations whose scopes do not occur in its own picks. */
  readonly repeats: ReadonlySet<string>;
  /** Verified scopes of repeated cuts or complete solid copies in both rebuilds. */
  readonly repeatTargets: ReadonlyMap<
    string,
    { readonly parts: ReadonlySet<string>; readonly makers: ReadonlySet<string> }
  >;
  /** Finished solids of changed explicit cut targets. Absent if either path is uncertain. */
  readonly cutTargets: ReadonlyMap<string, ReadonlySet<string>>;
  /** The same tools with the same explicitly selected targets, before and after. */
  readonly sameCuts: ReadonlySet<string>;
  /** The solids and surfaces there were before that are no longer there as they were. */
  readonly gone: ReadonlySet<string>;
  /** Those there are now that weren't there as they are. */
  readonly made: ReadonlySet<string>;
  /** Equal final geometry, old body id to new. This alone does not establish identity. */
  readonly sameShape: ReadonlyMap<string, string>;
  /**
   * Which features each one refers to, by id, as they are now, or as they were for one that is gone or
   * suppressed. The same goes for what follows here. Null for one that takes all parts there
   * are, or refers to something that can't be read. Empty for one that says nothing of what it uses.
   */
  readonly uses: ReadonlyMap<string, ReadonlySet<string> | null>;
  /**
   * The same without the parts that a cut only cuts. What it does to one of those doesn't depend on the
   * others. Of one for which `uses` is null, what can be read.
   */
  readonly shapedBy: ReadonlyMap<string, ReadonlySet<string>>;
  /** Which features each cut names the parts by that it cuts. Empty for all others. */
  readonly targets: ReadonlyMap<string, ReadonlySet<string>>;
  /** What made the parts that the inputs of each left-out feature are on, before or now. */
  readonly on: ReadonlyMap<string, ReadonlySet<string>>;
}

type FeatureJson = FeatureListJson["features"][number];
type Model = Rebuild["models"][number];
type Print = (entity: Entity) => string;

const rounded = (values: readonly number[]) =>
  values.map((value) => (Math.round(value * 1e9) / 1e9 || 0).toString()).join(",");
const lines = (texts: Iterable<string>) => [...texts].toSorted().join("\n");

// Warm cuts can keep oriented shapes while assigning new IDs and metadata.
// A body's mate frame belongs to the entity, not its shape.
const measured = new WeakMap<Shape | Entity, string>();

/** Tells entities by where they are and which way they go. Two alike are the same, wherever they came from. */
const makePrints = (oc: Oc): Print => {
  /** Its size and middle, which any change along a freeform one moves, also between the points looked at. */
  const extentOf = (shape: Shape, kind: "Linear" | "Surface") => {
    const properties = new oc.GProp_GProps();
    if (kind === "Linear") oc.BRepGProp.LinearProperties(shape, properties, false, false);
    else oc.BRepGProp.SurfaceProperties(shape, properties, false, false);
    return `${properties.Mass().toPrecision(9)} ${rounded(xyz(properties.CentreOfMass()))}`;
  };
  const printed = ({ type, shape, frame }: Entity): string => {
    switch (type) {
      case "VERTEX":
        return rounded(xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(shape))));
      case "EDGE": {
        const kind = curveKind(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape)));
        const isPlain = kind === "Line" || kind === "Circle";
        // An odd number of steps, so that no two of them are across from each other on a closed curve.
        const count = kind === "Line" ? 2 : isPlain ? 8 : 100;
        const points = edgePoints(oc, shape, count).map(rounded);
        const extent = isPlain ? "" : extentOf(shape, "Linear");
        return `${kind} ${points.join(";")} ${extent}`;
      }
      case "FACE": {
        const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(shape), true);
        const kind = surfaceKind(surface);
        const side = String(shape.Orientation());
        // The edges say where a flat one is. A round one can bulge between the same edges.
        if (kind === "Plane") return `${kind} ${rounded(flatNormal(oc, shape) ?? [])}`;
        const [u, v] = [surface.FirstUParameter(), surface.FirstVParameter()];
        const [du, dv] = [surface.LastUParameter() - u, surface.LastVParameter() - v];
        const points = [0.2, 0.5, 0.7].flatMap((a) =>
          [0.2, 0.5, 0.7].map((b) => rounded(xyz(surface.Value(u + a * du, v + b * dv)))),
        );
        const isPlain = ["Cylinder", "Cone", "Sphere", "Torus"].includes(kind);
        const extent = isPlain ? "" : extentOf(shape, "Surface");
        return `${kind} ${side} ${points.join(";")} ${extent}`;
      }
      default:
        // A mate connector's axes. Any other body is what its faces and edges are.
        return frame
          ? [frame, ...(frame.other ? [frame.other] : [])]
              .flatMap(({ xAxis, zAxis }) => [xAxis, zAxis])
              .concat([frame.origin])
              .map(rounded)
              .join(";")
          : "";
    }
  };
  return (entity) => {
    const key = entity.type === "BODY" ? entity : entity.shape;
    const geometry = measured.get(key) ?? printed(entity);
    measured.set(key, geometry);
    return `${entity.construction ? "construction " : ""}${entity.type} ${geometry}`;
  };
};

// A cut may keep the body's id and replace only some of its faces.
// Check all immutable members in order, without keeping their shapes alive.
function bodyPrint(describe: (own: readonly Entity[], print: Print) => string) {
  const saved = new WeakMap<
    Entity,
    { order: WeakMap<Entity, number>; size: number; text: string }
  >();
  return (own: readonly Entity[], print: Print) => {
    const known = saved.get(own[0]!);
    if (known?.size === own.length && own.every((e, i) => known.order.get(e) === i))
      return known.text;
    const text = describe(own, print);
    const order = new WeakMap<Entity, number>();
    own.forEach((e, i) => order.set(e, i));
    saved.set(own[0]!, { order, size: own.length, text });
    return text;
  };
}

const wholeBody = bodyPrint((own, print) => lines(own.map(print)));
const booleanInput = bodyPrint((own, print) =>
  JSON.stringify(own.map((e) => [e.createdBy, e.alsoCreatedBy, print(e)])),
);

/** Whether it's a solid or a surface, and no sketch or plane. */
export const isPart = ({ type, bodyType, construction, sketch }: Entity) =>
  type === "BODY" &&
  (bodyType === "SOLID" || bodyType === "SHEET") &&
  !construction &&
  sketch === null;

/**
 * What came out otherwise in `after` than in `before`, two rebuilds of one part by the same studio or by two.
 * It's told by what each feature did, not by what it could depend on: one that uses a sketch of which only
 * another line moved did the same again. Of a feature that was left out, only what it's given is known. So it
 * counts as changed when any of that is another, or something else that was left out may have worked on it.
 */
export function changesBetween(before: Rebuilt, after: Rebuilt): Changes {
  return compare(prepareComparison(before, after), after);
}

const framesOf = ({ models }: Rebuild) =>
  [...models[0]!.geometry.entities.values()].flatMap(({ createdBy: [id] }) => id ?? []);

const printsOf = ({ oc }: Rebuild) => {
  if (oc === null) throw new Error("Comparing two rebuilds needs geometry.");
  return makePrints(oc);
};

// Short names for texts, so that one that holds those before it doesn't grow with every one.
const nameIn = (names: Map<string, number>) => (text: string) => {
  const name = names.get(text) ?? names.size;
  names.set(text, name);
  return name;
};

/** Everything needed from the original, without holding on to the kernel or any of its shapes. */
export function prepareComparison(before: Rebuilt, after?: Rebuilt) {
  const { rebuild } = before;
  const print = printsOf(rebuild);
  const ids = new Set([
    ...rebuild.features.map((one) => one.featureId),
    ...(after?.rebuild.features.map((one) => one.featureId) ?? []),
    ...framesOf(after?.rebuild ?? rebuild),
  ]);
  const names = new Map<string, number>();
  const mentions = new Set<string>();
  const was = read(before, ids, print, nameIn(names), mentions);
  const effects = rebuild.features.map(({ status }, index) => ({
    status,
    did: was.features[index]!.isOut ? "" : did(rebuild, index, print),
  }));
  return { was, names, mentions, effects, bodies: bodiesIn(rebuild, print) };
}

type Prepared = ReturnType<typeof prepareComparison>;

/** A newly introduced id can change the meaning of an old pick. Then read both lists together again. */
export function changesSince(before: Prepared, after: Rebuilt): Changes | null {
  for (const { featureId } of after.rebuild.features)
    if (
      !before.was.at.has(featureId) &&
      [...before.mentions].some((text) => text === featureId || text.startsWith(featureId + "."))
    )
      return null;
  return compare(before, after);
}

function compare({ was, effects, bodies, names }: Prepared, after: Rebuilt): Changes {
  const print = printsOf(after.rebuild);
  const ids = new Set([
    ...was.at.keys(),
    ...after.rebuild.features.map((one) => one.featureId),
    ...framesOf(after.rebuild),
  ]);
  const is = read(after, ids, print, nameIn(new Map(names)));

  const omitted = (one: Read) => one.isOut;
  const left = was.features.filter(omitted);
  const right = is.features.filter(omitted);
  const sameOmittedInputs =
    left.length === right.length &&
    left.every((one, i) => {
      const other = right[i]!;
      return one.id === other.id && one.text === other.text && one.direct === other.direct;
    });
  const cutTargets = new Map<string, ReadonlySet<string>>();
  const sameCuts = new Set<string>();
  const changedInputs = new Set<string>();
  const repeats = new Set<string>();
  const repeatTargets = new Map<string, NonNullable<Read["copies"]>>();
  const features = new Set<string>();
  is.features.forEach((one, index) => {
    const at = was.at.get(one.id);
    const old = at === undefined ? undefined : was.features[at]!;
    if (at === undefined || !old || one.text !== old.text) return features.add(one.id);
    if (one.repeated?.length) {
      repeats.add(one.id);
      if (one.copies && one.copies.key === old.copies?.key) repeatTargets.set(one.id, one.copies);
      if (one.repeated.some((id) => features.has(id) || changedInputs.has(id)))
        changedInputs.add(one.id);
    }
    if (one.direct === null || one.direct !== old.direct) changedInputs.add(one.id);
    if (one.scope && old.scope) {
      const a = old.scope.targets;
      const b = one.scope.targets;
      const targets = new Set([...a.keys(), ...b.keys()]);
      if (old.scope.tool === one.scope.tool) {
        if (targets.size === a.size && targets.size === b.size) sameCuts.add(one.id);
        for (const id of targets) if (a.get(id) === b.get(id)) targets.delete(id);
      }
      // Scope and tool comparisons above concern the bodies at the cut. Only
      // the later check against synced parts needs their finished identities.
      const finished = new Set<string>();
      for (const id of targets) {
        const before = old.scope.finished.get(id);
        const after = one.scope.finished.get(id);
        if (!before || before.path !== after?.path) break;
        finished.add(before.id);
      }
      if (finished.size === targets.size) cutTargets.set(one.id, finished);
      if (targets.size) changedInputs.add(one.id);
    }
    if (one.isOut !== old.isOut || one.lost !== old.lost) return features.add(one.id);
    if (one.isOut) {
      // What it does isn't seen, so neither is that something is made before it now and not after.
      const earlier = is.features.slice(0, index).filter(({ id }) => was.at.has(id));
      const wasEarlier = was.features.slice(0, at).filter(({ id }) => is.at.has(id));
      const isInPlace =
        earlier.length === wasEarlier.length && earlier.every(({ id }) => was.at.get(id)! < at);
      return isInPlace && one.found === old.found ? undefined : features.add(one.id);
    }
    const effect = effects[at]!;
    const isSame =
      after.rebuild.features[index]!.status === effect.status &&
      did(after.rebuild, index, print) === effect.did;
    return isSame ? undefined : features.add(one.id);
  });
  for (const id of was.at.keys()) if (!is.at.has(id)) features.add(id);
  const all = [...was.features.filter(({ id }) => !is.at.has(id)), ...is.features];

  const [then, now] = [new Map(bodies), bodiesIn(after.rebuild, print)];
  const sameShape = new Map<string, string>();
  // Two can be alike. Then the one that was made in the same way is the same one.
  for (const isTwin of [
    (one: Body, other: Body) => one.shape === other.shape && one.way === other.way,
    (one: Body, other: Body) => one.shape === other.shape,
  ])
    for (const [id, one] of then) {
      const twin = [...now].find(([, other]) => isTwin(one, other));
      if (!twin) continue;
      sameShape.set(id, twin[0]);
      then.delete(id);
      now.delete(twin[0]);
    }
  return {
    features,
    sameOmittedInputs,
    changedInputs,
    repeats,
    repeatTargets,
    cutTargets,
    sameCuts,
    gone: new Set(then.keys()),
    made: new Set(now.keys()),
    sameShape,
    uses: new Map(all.map((one) => [one.id, one.uses])),
    shapedBy: new Map(all.map((one) => [one.id, one.shapedBy])),
    targets: new Map(all.map((one) => [one.id, one.targets])),
    on: new Map(
      all.map((one) => {
        const old = was.features[was.at.get(one.id) ?? -1];
        return [one.id, new Set([...one.on, ...(old?.on ?? [])])];
      }),
    ),
  };
}

/** Everything a feature is given to find geometry with. A pick that can't be read is null. */
function picksOf(
  feature: FeatureJson,
  references: SketchReferences | undefined,
  ids: ReadonlySet<string>,
  mentions?: Set<string>,
) {
  const picks: (string | null)[] = [];
  // Only the top-level standard feature gives these picks their geometric meaning.
  const unbounded = new Map<number, "axis" | "plane">();
  const valueOf = (id: string) => feature.parameters.find((p) => p.parameterId === id)?.value;
  /** The ones of `picks` that a cut only cuts. */
  const cut = new Set<number>();
  const isCut = feature.parameters.some(
    (one) => one.parameterId === "operationType" && one.value === "REMOVE",
  );
  /** Features it's given as such: a pattern's, or one whose id a custom feature takes as a text. */
  const given: string[] = [];
  const visit = (
    parameters: readonly ParameterJson[],
    reference?: (id: string) => string | undefined,
  ) => {
    for (const parameter of parameters) {
      const known = reference?.(parameter.parameterId);
      if (
        !feature.namespace &&
        parameters === feature.parameters &&
        parameter.queries?.length === 1
      ) {
        if (feature.featureType === "circularPattern" && parameter.parameterId === "axis")
          unbounded.set(picks.length, "axis");
        if (
          feature.featureType === "splitPart" &&
          valueOf("splitType") === "PART" &&
          feature.parameters.every((p) => p.parameterId !== "useTrimmed" || p.value === false) &&
          parameter.parameterId === "tool"
        )
          unbounded.set(picks.length, "plane");
      }
      const isTarget = isCut && !feature.namespace && parameter.parameterId === "booleanScope";
      if (isTarget) for (const at of (parameter.queries ?? []).keys()) cut.add(picks.length + at);
      if (known !== undefined) picks.push(known);
      else picks.push(...(parameter.queries ?? []).map(queryText));
      given.push(...(parameter.featureIds ?? []));
      if (typeof parameter.value === "string" && parameter.enumName === undefined) {
        mentions?.add(parameter.value);
        if (ids.has(parameter.value)) given.push(parameter.value);
      }
      for (const item of parameter.items ?? []) visit(item.parameters);
    }
  };
  for (const one of [...(feature.subFeatures ?? []), feature]) {
    visit(one.parameters);
    for (const { parameters = [] } of one.entities ?? []) visit(parameters);
    for (const { entityId, parameters } of one.constraints ?? [])
      visit(parameters, (id) => references?.get(referenceKey(one.featureId, entityId, id)));
  }
  return { picks, given, cut, unbounded };
}

/** Queries that find nothing but what the features named in them made. */
const NAMING = new Set(
  "qCreatedBy makeId makeQuery sketchEntityQuery qCompressed qSketchRegion qUnion qIntersection qSubtraction qOwnedByBody qOwnerBody qCapEntity qNonCapEntity qEntityFilter qBodyType qGeometry qContainsPoint qClosestTo qFarthestAlong qNthElement qLargest qSmallest qConstructionFilter qSketchFilter".split(
    " ",
  ),
);
/** The first part of each id in a saved pick, which is a feature's. */
const idsIn = (pick: SavedValue): string[] => {
  if (typeof pick !== "object") return [];
  switch (pick.kind) {
    case "parts":
      return pick.parts.slice(0, 1);
    case "array":
      return pick.items.flatMap(idsIn);
    case "map":
      return [...pick.entries.values()].flatMap(idsIn);
    case "tagged":
      return idsIn(pick.value);
  }
};
/** Which of `ids` a pick names. Null when it can find something else, too, or can't be read. */
function namedIn(
  pick: string,
  ids: ReadonlySet<string>,
  mentions?: Set<string>,
): readonly string[] | null {
  for (const [, name] of pick.matchAll(/\b(q[A-Z]\w*|make\w+|sketchEntityQuery)\s*\(/g))
    if (!NAMING.has(name!)) return null;
  const found: string[] = [];
  let isRead = true;
  const rest = pick.replaceAll(/qCompressed\s*\([^"]*("(?:[^"\\]|\\.)*")/g, (_, packed: string) => {
    try {
      found.push(...idsIn(readSavedPick(JSON.parse(packed))));
    } catch (error) {
      if (!(error instanceof SavedPickError || error instanceof SyntaxError)) throw error;
      isRead = false;
    }
    return "";
  });
  for (const [, text] of rest.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    // An operation's id begins with its feature's. Other texts, such as a sketch curve's name, aren't ids.
    mentions?.add(text!);
    const id = [...ids].find((one) => text === one || text!.startsWith(`${one}.`));
    if (id !== undefined) found.push(id);
  }
  // What it was made with can be deleted since. The rest still says which part it's on.
  if (mentions) for (const id of found) mentions.add(id);
  const known = found.filter((id) => ids.has(id));
  return isRead && known.length > 0 ? known : null;
}

// Rotations use the directed line, not how far a sketch drew it. Likewise a
// construction plane splits through the entire part, regardless of its display size.
function unboundedPick(oc: Oc, entity: Entity, use: "axis" | "plane") {
  if (use === "axis" && entity.type === "EDGE" && entity.sketch) {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape));
    if (curveKind(curve) !== "Line") return;
    const { Point, D1 } = curve.EvalD1(curve.FirstParameter());
    const direction = unit(xyz(D1));
    const point = xyz(Point);
    // The point closest to the origin stays fixed when either end slides along the line.
    const nearest = minus(point, scaled(direction, dot(point, direction)));
    return ["axis", rounded(nearest), rounded(direction), String(entity.shape.Orientation())];
  }
  if (use === "plane" && entity.type === "FACE" && entity.construction && !entity.sketch) {
    const normal = flatNormal(oc, entity.shape);
    if (!normal) return;
    const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(entity.shape), true);
    const origin = xyz(surface.Plane().Location());
    return ["plane", rounded(normal), rounded([dot(normal, origin)])];
  }
}

// Compare tools and targets where the kernel actually used them, including
// reapplications after an intervening move or a new value for a variable.
// A through cut or miss can hide a different tool in the final shape.
function booleansOf(model: Model, id: string, print: Print, nameOf: (text: string) => number) {
  return [...model.operations.values()].flatMap((op) => {
    if (op.id[0] !== id || !op.booleanInputs) return [];
    const groups = Map.groupBy(op.before.entities.values(), (entity) => entity.body);
    const body = (key: string) => nameOf(booleanInput(groups.get(key)!, print));
    return [
      {
        id: op.id,
        tools: op.booleanInputs.tools.map(body),
        targets: op.booleanInputs.targets.map((key) => [key, body(key)] as const),
      },
    ];
  });
}

// A later additive extrude can keep the new material's id. Follow only
// continuations that consumed the old solid, never copies or cutting tools.
// Even a discarded split sibling leaves a record in continued.
function finishedParts(
  rebuild: Rebuild,
  byId: ReadonlyMap<string, FeatureJson>,
  nameOf: (text: string) => number,
) {
  const { models, features, geometry } = rebuild;
  const next = new Map<string, string[]>();
  for (const [child, parents] of geometry!.continued)
    for (const parent of parents) next.set(parent, [...(next.get(parent) ?? []), child]);

  return (index: number, id: string) => {
    const path = [];
    while (index < models.length) {
      const at = models[index]!.geometry;
      const body = at.entities.get(id);
      if (!body || !isPart(body) || body.bodyType !== "SOLID") return;
      path.push([id, body.createdBy, body.alsoCreatedBy]);
      // A split before the cut already has separately selectable pieces.
      const [child, other] = (next.get(id) ?? []).filter(
        (key) => !at.continued.get(key)?.includes(id),
      );
      if (other) return;
      if (child === undefined) {
        const final = geometry!.entities.get(id);
        if (final && isPart(final) && final.bodyType === "SOLID")
          return { id, path: nameOf(JSON.stringify(path)) };
        return;
      }
      while (index < features.length && models[index + 1]!.geometry.entities.has(id)) index++;
      const step = features[index];
      if (!step) return;
      const feature = byId.get(step.featureId);
      if (
        feature?.featureType !== "extrude" ||
        feature.namespace ||
        !feature.parameters.some((p) => p.parameterId === "operationType" && p.value === "ADD")
      )
        return;
      const before = models[index]!.geometry.continued;
      const parents = models[index + 1]!.geometry.continued.get(child);
      if (before.get(child)?.includes(id) || !parents?.includes(id)) return;
      path.push([step.featureId, parents]);
      id = child;
      index++;
    }
  };
}

// An explicit extrude cuts each target separately. The same tool on an
// identical target is independent of what happens to the other targets.
function cutInputs(
  rebuild: Rebuild,
  index: number,
  operations: ReturnType<typeof booleansOf>,
  finishedPart: ReturnType<typeof finishedParts>,
  scope: readonly (string | null)[],
  nameOf: (text: string) => number,
) {
  const [op] = operations;
  if (operations.length !== 1 || !op?.tools.length) return;
  const targets = new Map(op.targets);
  const selected = new Set<string>();
  for (const pick of scope) {
    const found = pick && rebuild.find(index, pick);
    if (!found?.length) return;
    for (const key of found) {
      if (!targets.has(key)) return;
      selected.add(key);
    }
  }
  if (selected.size !== targets.size) return;
  const finished = new Map([...selected].map((id) => [id, finishedPart(index, id)]));
  return { targets, finished, tool: nameOf(JSON.stringify(op.tools)) };
}

// The standard pattern can catch a failed seed and carry on. Require one
// actual cut per seed in every entered instance, including those with no
// surviving operations. Even targets a tool missed have to be accounted for.
function repeatedCutsOf(
  instances: readonly (readonly string[])[],
  seeds: readonly string[],
  operations: ReturnType<typeof booleansOf>,
  cuts: ReadonlyMap<string, Read>,
  nameOf: (text: string) => number,
) {
  if (!instances.length || !seeds.length || operations.length !== instances.length * seeds.length)
    return;
  const expected = new Set(
    instances.flatMap((instance) => seeds.map((seed) => JSON.stringify([...instance, seed]))),
  );
  const parts = new Set<string>();
  const makers = new Set<string>();
  const paths = [];
  for (const op of operations) {
    const seed = cuts.get(op.id[2] ?? "");
    if (
      op.id.length !== 4 ||
      !expected.delete(JSON.stringify(op.id.slice(0, 3))) ||
      !op.tools.length ||
      !seed?.scope ||
      !seed.targets.size ||
      seed.direct === null
    )
      return;
    const { finished } = seed.scope;
    if (op.targets.length !== finished.size || !finished.size) return;
    const seen = new Set<string>();
    for (const [id] of op.targets) {
      const target = finished.get(id);
      if (!target || seen.has(id)) return;
      seen.add(id);
      parts.add(target.id);
      paths.push([op.id, id, target.path]);
    }
    for (const maker of seed.targets) makers.add(maker);
  }
  return { parts, makers, key: nameOf(JSON.stringify([paths, [...makers]])) };
}

// A non-reapplied circular pattern can either copy a whole part or modify
// an existing solid. Accept only one new extrusion and one distinct, intact
// copy per requested instance. Even an unchanged seed must match at sync.
function solidCopiesOf(
  rebuild: Rebuild,
  index: number,
  seed: FeatureJson,
  finishedPart: ReturnType<typeof finishedParts>,
  nameOf: (text: string) => number,
) {
  const step = rebuild.features[index]!;
  if (
    step.status !== "OK" ||
    seed.namespace ||
    seed.featureType !== "extrude" ||
    !seed.parameters.some((p) => p.parameterId === "operationType" && p.value === "NEW") ||
    rebuild.features[index - 1]?.featureId !== seed.featureId
  )
    return;
  const before = rebuild.models[index]!.geometry;
  const model = rebuild.models[index + 1]!;
  const after = model.geometry;
  const [op, extra] = [...model.operations.values()].filter((one) => one.id[0] === step.featureId);
  if (!op || extra || op.builtin !== "opPattern") return;
  const definition = untag(op.definition);
  if (!(definition instanceof FsMap)) return;
  const names = untag(definition.getField("instanceNames"));
  if (!Array.isArray(names) || !names.length || !names.every((name) => typeof name === "string"))
    return;
  const pending = new Set<string>(names);
  if (pending.size !== names.length) return;
  const [source, other] = [...before.entities.values()].filter(
    (e) => e.type === "BODY" && e.createdBy[0] === seed.featureId,
  );
  if (!source || other || !isPart(source) || source.bodyType !== "SOLID") return;
  for (const [id, entity] of before.entities) if (after.entities.get(id) !== entity) return;
  const parts = new Set([source.id]);
  for (const body of after.entities.values()) {
    if (body.type !== "BODY" || before.entities.has(body.id)) continue;
    const origins = after.origins.get(body.id);
    const origin = origins?.[0];
    if (
      !isPart(body) ||
      body.bodyType !== "SOLID" ||
      origins?.length !== 1 ||
      origin?.kind !== "COPY" ||
      origin.from.length !== 1 ||
      origin.from[0] !== source.id ||
      body.createdBy.length !== op.id.length + 1 ||
      !op.id.every((id, i) => body.createdBy[i] === id) ||
      !pending.delete(body.createdBy[op.id.length]!)
    )
      return;
    parts.add(body.id);
  }
  if (pending.size) return;
  // A later cut may change a copy. It must still be one solid with the
  // same identity, not a surviving half of a split.
  const paths = [];
  for (const id of parts) {
    const finished = finishedPart(index + 1, id);
    if (finished?.id !== id) return;
    paths.push(finished.path);
  }
  const makers = new Set([seed.featureId, step.featureId]);
  return { parts, makers, key: nameOf(JSON.stringify(["copies", paths])) };
}

/** What the comparison needs of a feature. */
interface Read {
  readonly id: string;
  /** All it's given, but for its name. */
  readonly text: string;
  readonly isOut: boolean;
  readonly uses: ReadonlySet<string> | null;
  readonly shapedBy: ReadonlySet<string>;
  readonly targets: ReadonlySet<string>;
  readonly on: ReadonlySet<string>;
  /** For one that was left out: what it had to work with, and what may have worked on that before it. */
  readonly found: string;
  readonly direct: number | null;
  readonly repeated?: readonly string[];
  /** For one that repeats others: the sizes they use that aren't known any more, as they were. */
  readonly lost?: number;
  readonly scope?: ReturnType<typeof cutInputs>;
  readonly copies?: ReturnType<typeof repeatedCutsOf>;
}

// A boolean step defaults to all modifiable solids unless the feature
// explicitly selects its scope. This also applies when a pattern runs it again.
function takesAll(parameters: readonly ParameterJson[]) {
  const scope = parameters.find((p) => p.parameterId === "defaultScope")?.value;
  const operation = parameters.find((p) => p.parameterId === "operationType");
  return (
    operation?.value !== "NEW" &&
    (scope === true || (scope !== false && operation?.enumName === "NewBodyOperationType"))
  );
}

function read(
  { list, references, rebuild }: Rebuilt,
  ids: ReadonlySet<string>,
  print: Print,
  nameOf: (text: string) => number,
  mentions?: Set<string>,
) {
  const byId = new Map(list.features.map((feature) => [feature.featureId, feature]));
  const leftOut = new Set(rebuild.leftOut);
  const finishedPart = finishedParts(rebuild, byId, nameOf);
  const cuts = new Map<string, Read>();
  // Native edges can have several wrappers. Identify each once, but let
  // each model decide which entity (if any) currently represents it.
  const native = new ShapeSet<Shape>(rebuild.oc!);
  const known = new Map<Shape, Shape>();
  const edgeKey = (shape: Shape) => {
    const key = known.get(shape);
    if (key) return key;
    const same = native.get(shape);
    if (!same) native.set(shape, shape);
    known.set(shape, same ?? shape);
    return same ?? shape;
  };
  const before: { one: Read; parts: ReadonlySet<string>; isSketch: boolean }[] = [];
  /** What these features are given, and all that they repeat in turn. What they are called is no input. */
  const inputsOf = (ids: readonly string[]) => {
    const all = new Set(ids);
    const inputs: unknown[] = [];
    for (const id of all) {
      const { name: _, ...given } = byId.get(id) ?? { name: "", parameters: [] };
      inputs.push(given);
      for (const { featureIds = [] } of given.parameters)
        for (const one of featureIds) all.add(one);
    }
    return inputs;
  };
  /**
   * By name, the last feature that was left out and may have set it, and what it was before that. It
   * may not have, or Onshape rolls it back when it fails. Then what uses the name depends on that value.
   */
  const unset = new Map<string, { readonly by: Read; readonly was: string | number }>();
  const features = rebuild.features.map(({ featureId: id }, index): Read => {
    const { name: _, ...feature } = byId.get(id)!;
    const {
      picks,
      given: features,
      cut,
      unbounded,
    } = picksOf(byId.get(id)!, references, ids, mentions);
    const text = JSON.stringify([feature, picks]);
    const valueOf = (key: string) =>
      feature.parameters.find((one) => one.parameterId === key)?.value;
    const named = picks.map((pick) => (pick === null ? null : namedIn(pick, ids, mentions)));
    const isKnown = !takesAll(feature.parameters) && named.every((one) => one !== null);
    const uses = isKnown ? new Set([...named.flatMap((one) => one!), ...features]) : null;
    uses?.delete(id);
    const shapedBy = new Set([
      ...named.flatMap((one, at) => (cut.has(at) ? [] : (one ?? []))),
      ...features,
    ]);
    const targets = new Set(named.flatMap((one, at) => (cut.has(at) ? (one ?? []) : [])));
    const isOut = leftOut.has(id);
    const on = new Set<string>();
    const model = rebuild.models[index]!;
    // A pattern evaluates the seed functions again in its own context. Read
    // their inputs even for a copy that failed and left no operations behind.
    const reapply = valueOf("fullFeaturePattern") ?? feature.featureType === "mirror";
    const reapplied = !isOut && reapply ? features.map((key) => byId.get(key)) : [];
    const repeated = reapply ? inputsOf(features) : [];
    const inputsHere = repeated.length ? JSON.stringify([text, repeated]) : text;
    const keys = new Set([...inputsHere.matchAll(/#([A-Za-z_]\w*)/g)].map((match) => match[1]!));
    const explicit = [...keys].map((key) => [key, keyOf(model.getVariable(key))]);
    // Std repeats what it can and leaves out the rest without a word. So a size that isn't known any more
    // doesn't show in what came out.
    const lost = [...(repeated.length ? keys : [])].flatMap((key) => {
      const last = unset.get(key);
      return last && !variablesOf(model).has(key)
        ? [[key, last.by.text, last.by.found, last.was]]
        : [];
    });
    if (!isOut && !picks.length && !features.length) {
      return {
        id,
        text,
        isOut,
        uses,
        shapedBy,
        targets,
        on,
        direct: nameOf(JSON.stringify(explicit)),
        found: "",
      };
    }
    // An import brings parts of another document. Any other that says nothing may use anything.
    const isSilent =
      uses?.size === 0 && (Boolean(feature.namespace) || feature.featureType !== "importDerived");
    const { entities, continued, lineage } = model.geometry;
    /** The parts it works on, with all they came from: one that was cut in two, or the one that was copied. */
    const parts = new Set<string>();
    const cameFrom = (body: string) => {
      if (parts.has(body)) return;
      parts.add(body);
      for (const earlier of [...(continued.get(body) ?? []), ...(lineage.get(body) ?? [])])
        cameFrom(earlier);
    };
    let groups: Map<string, Entity[]> | undefined;
    const whole = (id: string) => {
      groups ??= Map.groupBy(entities.values(), ({ body }) => body);
      return nameOf(wholeBody(groups.get(id)!, print));
    };
    let edges: Map<Shape, Entity> | undefined;
    const outline = (face: Entity) => {
      if (!edges) {
        edges = new Map();
        for (const one of entities.values())
          if (one.type === "EDGE") edges.set(edgeKey(one.shape), one);
      }
      return subShapes(rebuild.oc!, face.shape, "EDGE").flatMap((edge) => {
        const key = native.get(edge);
        return key ? (edges!.get(key) ?? []) : [];
      });
    };
    /** Just what one input finds: a face with its outline, a body with all of it, a connector's axes. */
    const exactly = (entity: Entity) => {
      const body = entities.get(entity.body);
      const more =
        entity.type === "BODY"
          ? whole(entity.id)
          : entity.type === "FACE"
            ? lines(outline(entity).map(print))
            : "";
      return [print(entity), body?.frame ? print(body) : "", more];
    };
    /** That, and the whole of each part it's on. */
    const seenFrom = (found: readonly Entity[]) => {
      const partsSeen = new Set(
        found.flatMap((entity) => {
          const body = entities.get(entity.body);
          return body && isPart(body) ? [body.id] : [];
        }),
      );
      if (isOut)
        for (const id of partsSeen) {
          cameFrom(id);
          const { createdBy, alsoCreatedBy = [] } = entities.get(id)!;
          // One that says nothing can look at all of them, and isn't on any.
          if (!isSilent)
            for (const [maker] of [createdBy, ...alsoCreatedBy])
              if (maker !== undefined) on.add(maker);
        }
      return [found.map(exactly), [...partsSeen].map(whole)];
    };
    const madeBy = (makers: ReadonlySet<string>) =>
      [...entities.values()].filter(({ createdBy, alsoCreatedBy = [] }) =>
        [createdBy, ...alsoCreatedBy].some(([maker]) => maker !== undefined && makers.has(maker)),
      );
    // One by one, since it matters which input finds what.
    // Compare the geometry a pick actually sees. A later move or cut can
    // change that geometry without changing the feature named in the pick.
    let resolved = true;
    const seen = [
      seenFrom(
        isOut && (uses === null || isSilent)
          ? [...entities.values()].filter(({ type }) => type === "BODY")
          : features.length
            ? madeBy(new Set(features))
            : [],
      ),
      ...picks.map((pick, at) => {
        if (!isOut && cut.has(at)) return "";
        const found =
          pick === null ? null : rebuild.find(index, pick)?.map((one) => entities.get(one)!);
        if (!found?.length) resolved = false;
        if (pick === null) return "";
        const use = unbounded.get(at);
        if (use && found?.length === 1) {
          const input = unboundedPick(rebuild.oc!, found[0]!, use);
          if (input) return input;
        }
        // Of one that finds nothing certain, all that the features it names have made.
        return seenFrom(found ?? (isOut ? madeBy(new Set(namedIn(pick, ids))) : []));
      }),
    ];
    if (!isOut) {
      for (const seed of reapplied) {
        if (!seed || seed.namespace || takesAll(seed.parameters)) {
          resolved = false;
          break;
        }
        const inputs = picksOf(seed, references, ids, mentions);
        if (inputs.given.length) resolved = false;
        for (const pick of inputs.picks) {
          const found = pick === null ? null : rebuild.find(index, pick);
          if (!found?.length) resolved = false;
          else seen.push(seenFrom(found.map((key) => entities.get(key)!)));
        }
      }
      const operations = booleansOf(rebuild.models[index + 1]!, id, print, nameOf);
      const scope =
        cut.size && uses && feature.featureType === "extrude"
          ? cutInputs(
              rebuild,
              index,
              operations,
              finishedPart,
              [...cut].map((at) => picks[at]!),
              nameOf,
            )
          : undefined;
      let copies: Read["copies"];
      if (
        resolved &&
        uses &&
        !feature.namespace &&
        feature.featureType === "circularPattern" &&
        valueOf("patternType") === "FEATURE"
      ) {
        if (reapply === true) {
          copies = repeatedCutsOf(
            rebuild.models[index + 1]!.instancesOf(id),
            features,
            operations,
            cuts,
            nameOf,
          );
        } else if (reapply === false && features.length === 1) {
          const seed = byId.get(features[0]!);
          if (seed) copies = solidCopiesOf(rebuild, index, seed, finishedPart, nameOf);
        }
      }
      const direct = resolved
        ? nameOf(JSON.stringify([explicit, seen, scope ? [] : operations]))
        : null;
      const one = {
        id,
        text,
        isOut,
        uses,
        shapedBy,
        targets,
        on,
        direct,
        found: "",
        ...(scope && { scope }),
        ...(copies && { copies }),
        ...(features.length && { repeated: features }),
        ...(lost.length && { lost: nameOf(JSON.stringify(lost)) }),
      };
      if (scope && valueOf("defaultScope") === false && valueOf("operationType") === "REMOVE")
        cuts.set(id, one);
      return one;
    }

    const reads = (name: string) => uses === null || isSilent || keys.has(name);
    const variables = variablesOf(model);
    const values = [...variables].flatMap(([key, value]) =>
      reads(key) ? [`${key}=${value}`] : [],
    );
    // One without a value is what the feature that would have set it was given.
    const missing = [...unset].flatMap(([key, { by, was }]) =>
      !variables.has(key) && reads(key) ? [[key, by.text, by.found, was] as const] : [],
    );
    // One that uses something that was left out works on the part that was worked on by that, or on what
    // that would have made, which is told by its id. A sketch is only looked at.
    for (const { one, parts: theirs, isSketch } of before)
      if (uses?.has(one.id) && !isSketch) for (const part of [one.id, ...theirs]) parts.add(part);
    const earlier = before.filter(
      ({ one, parts: theirs }) =>
        uses === null ||
        one.uses === null ||
        uses.has(one.id) ||
        // What says nothing may use anything, also what others that say nothing have made. That one of those
        // works on a part isn't known.
        isSilent ||
        [...theirs].some((part) => parts.has(part)),
    );
    // Compare every failed feature separately as well. Only an opaque custom feature
    // with no picks can have its implicit scan of the studio set aside for a preview.
    const inputs = nameOf(JSON.stringify([seen, lines(values), missing]));
    const direct =
      feature.namespace && isSilent && !picks.length && !features.length
        ? nameOf(JSON.stringify([explicit, missing.filter(([key]) => keys.has(key))]))
        : inputs;
    const found = JSON.stringify([inputs, earlier.map(({ one }) => [one.text, one.found])]);
    const one = {
      id,
      text,
      isOut,
      uses,
      shapedBy,
      targets,
      on,
      direct,
      found: String(nameOf(found)),
    };
    before.push({ one, parts, isSketch: feature.btType.startsWith("BTMSketch") });
    for (const name of namesSetBy(byId.get(id)!)) {
      const last = unset.get(name);
      const was =
        variables.get(name) ??
        nameOf(JSON.stringify(last ? [last.by.text, last.by.found, last.was] : null));
      unset.set(name, { by: one, was });
    }
    return one;
  });
  return { features, at: new Map(features.map(({ id }, index) => [id, index])) };
}

const variablesOf = (model: Model) =>
  new Map(
    model
      .variables()
      .entries()
      .map(([name, value]) => [String(name), keyOf(value)] as const),
  );

// A retained execution may be from a later edit. Reuse only its description,
// then compare it with the original as usual.
const described = new WeakMap<object, string>();

/** What a feature made or changed, and which feature each of it is by: two can change places. */
const did = ({ features, models }: Rebuild, index: number, print: Print) => {
  const { execution } = features[index]!;
  const saved = execution && described.get(execution);
  if (saved !== undefined) return saved;
  const before = models[index]!;
  const after = models[index + 1]!;
  const values = variablesOf(after);
  // One that is set to the value it had is set all the same.
  const set = after
    .variablesWithDescriptions()
    .entries()
    .flatMap(([name, entry]) =>
      before.variablesWithDescriptions().get(name) === entry
        ? []
        : [`${String(name)}=${values.get(String(name))}`],
    );
  const [old, now] = [before.geometry.entities, after.geometry.entities];
  const said = (one: Entity) => `${one.createdBy.join(".")} ${print(one)}`;
  const changes = [...set];
  if (old !== now) {
    for (const one of now.values()) if (old.get(one.id) !== one) changes.push(`+${said(one)}`);
    for (const one of old.values()) if (!now.has(one.id)) changes.push(`-${said(one)}`);
  }
  const text = lines(changes);
  if (execution) described.set(execution, text);
  return text;
};

interface Body {
  readonly shape: string;
  readonly way: string;
}
/** Each solid and surface there is at the end, by its id. */
const bodiesIn = ({ geometry }: Rebuild, print: Print) => {
  const parts = Map.groupBy(geometry?.entities.values() ?? [], ({ body }) => body);
  return new Map(
    [...parts].flatMap(([id, own]) => {
      const body = own.find((one) => one.id === id);
      if (!body || !isPart(body)) return [];
      const shape = lines([body.bodyType, ...own.map(print)]);
      return [[id, { shape, way: body.createdBy.join(".") } satisfies Body] as const];
    }),
  );
};
