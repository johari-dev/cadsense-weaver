import type { OnshapeFeature } from "@t3tools/contracts";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { type Formula, minus, plain, plus, readFormula, times } from "./formula.ts";
import type { CadEdit } from "./tools.ts";

type Json = Schema.Json;
/** What a step does. `replace` writes a feature anew, which an edit of the agent's cannot: that only adds. */
export type StepEdit =
  | CadEdit
  | { readonly action: "replace"; readonly featureId: string; readonly feature: JsonObject };

const text = (parameterId: string, value: string) => ({
  btType: "BTMParameterString-149",
  parameterId,
  value,
});
const choice = (parameterId: string, enumName: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
const size = (parameterId: string, { text: expression }: Formula) => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression,
});
const flag = (parameterId: string, value: boolean) => ({
  btType: "BTMParameterBoolean-144",
  parameterId,
  value,
});
const pick = (parameterId: string, query: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${query};` }],
});
const areasOf = (sketchId: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId: "entities",
  queries: [
    { btType: "BTMIndividualSketchRegionQuery-140", featureId: sketchId, filterInnerLoops: true },
  ],
});
const featureOf = (
  featureId: string,
  featureType: string,
  name: string,
  parameters: ReadonlyArray<Json>,
): JsonObject => ({
  btType: "BTMFeature-134",
  featureId,
  featureType,
  name,
  namespace: "",
  suppressed: false,
  parameters,
});
const ORIGIN = 'qCreatedBy(makeId("Origin"), EntityType.VERTEX)';

type Axis = "x" | "y";
interface Spot {
  readonly x: Formula;
  readonly y: Formula;
}
/** One place in an outline, and the name of a point there that a constraint can use. */
interface Node extends Spot {
  readonly name: string;
}
interface Outline {
  readonly entities: ReadonlyArray<JsonObject>;
  readonly nodes: ReadonlyArray<Node>;
  /** Pairs of nodes that a line or an arc joins, and how a constraint names that. */
  readonly sides: ReadonlyArray<{
    readonly from: number;
    readonly to: number;
    readonly of: ReadonlyArray<string>;
  }>;
  /** Without those that say where it is. One that is a size has a name, for the step that sets it. */
  readonly constraints: ReadonlyArray<Constraint>;
  /** Whose places are given from the origin. The others follow from the sizes. Default: all nodes. */
  readonly placed?: ReadonlyArray<number>;
}
interface Constraint {
  readonly called?: string;
  readonly constraintType: string;
  readonly parameters: ReadonlyArray<Json>;
}
const METERS = 1e-3;
const local = (...names: ReadonlyArray<string>) =>
  names.map((name, at) => text(at === 0 ? "localFirst" : "localSecond", name));
const isSame = (a: Formula, b: Formula) =>
  a.text === b.text || (a.isPlain && b.isPlain && Math.abs(a.mm - b.mm) < 1e-6);

const segment = (id: string, from: Spot, to: Spot, isConstruction = false): JsonObject => {
  const [dx, dy] = [to.x.mm - from.x.mm, to.y.mm - from.y.mm];
  const length = Math.hypot(dx, dy);
  if (length < 1e-4) throw new Error(`two corners of ${id.replace(/\.\d+$/, "")} are the same`);
  return {
    btType: "BTMSketchCurveSegment-155",
    entityId: id,
    startPointId: `${id}.start`,
    endPointId: `${id}.end`,
    isConstruction,
    startParam: 0,
    endParam: length * METERS,
    geometry: {
      btType: "BTCurveGeometryLine-117",
      pntX: from.x.mm * METERS,
      pntY: from.y.mm * METERS,
      dirX: dx / length,
      dirY: dy / length,
    },
  };
};
const circle = (id: string, center: Spot, radius: number) => ({
  btType: "BTCurveGeometryCircle-115",
  radius: radius * METERS,
  xCenter: center.x.mm * METERS,
  yCenter: center.y.mm * METERS,
  clockwise: false,
  id,
});

const polygon = (id: string, spots: ReadonlyArray<Spot>): Outline => {
  const side = (at: number) => `${id}.${at + 1}`;
  const next = (at: number) => (at + 1) % spots.length;
  return {
    entities: spots.map((spot, at) => segment(side(at), spot, spots[next(at)]!)),
    nodes: spots.map((spot, at) => ({ ...spot, name: `${side(at)}.start` })),
    sides: spots.map((_, at) => ({ from: at, to: next(at), of: [side(at)] })),
    constraints: spots.map((_, at) => ({
      constraintType: "COINCIDENT",
      parameters: local(`${side(at)}.end`, `${side(next(at))}.start`),
    })),
  };
};

const rectangle = (id: string, corner: Spot, wide: Formula, high: Formula): Outline => {
  const [right, top] = [plus(corner.x, wide), plus(corner.y, high)];
  const outline = polygon(id, [
    corner,
    { x: right, y: corner.y },
    { x: right, y: top },
    { x: corner.x, y: top },
  ]);
  const side = (called: string, name: string, formula: Formula): Constraint => ({
    called,
    constraintType: "LENGTH",
    parameters: [...local(name), size("length", formula)],
  });
  return {
    ...outline,
    constraints: [
      ...outline.constraints,
      side("width", `${id}.1`, wide),
      side("height", `${id}.2`, high),
    ],
    placed: [0],
  };
};

const circles = (id: string, first: Spot, diameter: Formula, count: number, around: Spot) => {
  const [dx, dy] = [minus(first.x, around.x), minus(first.y, around.y)];
  const all = Array.from({ length: count }, (_, at) => {
    const angle = (2 * Math.PI * at) / count;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)].map((one) => Number(one.toFixed(12)));
    const spot: Spot =
      at === 0
        ? first
        : {
            x: plus(around.x, minus(times(dx, cos!), times(dy, sin!))),
            y: plus(around.y, plus(times(dx, sin!), times(dy, cos!))),
          };
    return { spot, name: count === 1 ? id : `${id}.${at + 1}` };
  });
  return {
    entities: all.map(({ spot, name }) => {
      const { id: _, ...geometry } = circle(name, spot, diameter.mm / 2);
      return {
        btType: "BTMSketchCurve-4",
        entityId: name,
        centerId: `${name}.center`,
        isConstruction: false,
        geometry: { ...geometry, xDir: 1, yDir: 0 },
      };
    }),
    nodes: all.map(({ spot, name }) => ({ ...spot, name: `${name}.center` })),
    sides: [],
    constraints: all.map(({ name }, at) => ({
      called: at === 0 ? "diameter" : `diameter${at + 1}`,
      constraintType: "DIAMETER",
      parameters: [...local(name), size("length", diameter)],
    })),
  } satisfies Outline;
};

/** Two sides and two round ends around the middles `from` and `to`. */
const slot = (id: string, from: Spot, to: Spot, width: Formula): Outline => {
  const [dx, dy] = [to.x.mm - from.x.mm, to.y.mm - from.y.mm];
  const length = Math.hypot(dx, dy);
  if (length < 1e-4) throw new Error(`both ends of ${id} are the same`);
  const [u, v, radius] = [dx / length, dy / length, width.mm / 2];
  const beside = ({ x, y }: Spot, way: number): Spot => ({
    x: plain(x.mm - way * v * radius),
    y: plain(y.mm + way * u * radius),
  });
  const end = (name: string, middle: Spot, xDir: number, yDir: number): JsonObject => {
    const { id: _, ...geometry } = circle(name, middle, radius);
    return {
      btType: "BTMSketchCurveSegment-155",
      entityId: name,
      startPointId: `${name}.start`,
      endPointId: `${name}.end`,
      isConstruction: false,
      startParam: 0,
      endParam: Math.PI,
      geometry: { ...geometry, xDir, yDir },
    };
  };
  const [side, far, back, near] = [1, 2, 3, 4].map((at) => `${id}.${at}`) as [
    string,
    string,
    string,
    string,
  ];
  const ring = [side, far, back, near];
  const pairs = ring.map((one, at) => [one, ring[(at + 1) % 4]!] as const);
  return {
    entities: [
      segment(side, beside(from, -1), beside(to, -1)),
      end(far, to, v, -u),
      segment(back, beside(to, 1), beside(from, 1)),
      end(near, from, -v, u),
    ],
    nodes: [
      { ...from, name: `${near}.center` },
      { ...to, name: `${far}.center` },
    ],
    sides: [{ from: 0, to: 1, of: [`${near}.center`, `${far}.center`] }],
    constraints: [
      ...pairs.flatMap(([one, other]) => [
        { constraintType: "COINCIDENT", parameters: local(`${one}.end`, `${other}.start`) },
        { constraintType: "TANGENT", parameters: local(one, other) },
      ]),
      { constraintType: "EQUAL", parameters: local(far, near) },
      {
        called: "width",
        constraintType: "DIAMETER",
        parameters: [...local(far), size("length", width)],
      },
    ],
  };
};

/**
 * Fully defines an outline, and nothing twice: a level or upright side ties two places in one direction, and
 * what is still free after all of them gets one distance from the origin.
 */
const constraintsOf = (
  id: string,
  { nodes, sides, constraints, placed }: Outline,
): ReadonlyArray<Json> => {
  const groups: Record<Axis, Array<Set<number>>> = {
    x: nodes.map((_, at) => new Set([at])),
    y: nodes.map((_, at) => new Set([at])),
  };
  const level = sides.flatMap(({ from, to, of }): ReadonlyArray<Constraint> =>
    (["y", "x"] as const).flatMap((axis) => {
      const [one, other] = [groups[axis][from]!, groups[axis][to]!];
      // Two that are only equal by chance have to stay free of each other.
      if (one === other || !isSame(nodes[from]![axis], nodes[to]![axis])) return [];
      const both = new Set([...one, ...other]);
      for (const at of both) groups[axis][at] = both;
      return [
        { constraintType: axis === "y" ? "HORIZONTAL" : "VERTICAL", parameters: local(...of) },
      ];
    }),
  );
  const places = (["x", "y"] as const).flatMap((axis) =>
    [...new Set(placed?.map((at) => groups[axis][at]!) ?? groups[axis])].map(
      (group, at): Constraint => {
        const node = nodes[[...group][0]!]!;
        const place = node[axis];
        const [first] = local(node.name);
        if (place.isPlain && Math.abs(place.mm) < 1e-6)
          return {
            constraintType: axis === "x" ? "VERTICAL" : "HORIZONTAL",
            parameters: [first!, pick("externalSecond", ORIGIN)],
          };
        // Onshape measures from the point to the origin, and the size itself is never negative.
        const isBehind = place.mm < 0;
        return {
          called: at === 0 ? axis : `${axis}${at + 1}`,
          constraintType: "DISTANCE",
          parameters: [
            first!,
            pick("externalSecond", ORIGIN),
            choice("direction", "DimensionDirection", axis === "x" ? "HORIZONTAL" : "VERTICAL"),
            choice("alignment", "DimensionAlignment", isBehind ? "ALIGNED" : "ANTI_ALIGNED"),
            size("length", isBehind ? minus(plain(0), place) : place),
          ],
        };
      },
    ),
  );
  return [...constraints, ...level, ...places].map(({ called, ...one }, at) => ({
    btType: "BTMSketchConstraint-2",
    entityId: `${id}.${called ?? `c${at + 1}`}`,
    ...one,
  }));
};

const objects = (value: Json | undefined): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];
const belongsTo = (id: string) => (name: Json | undefined) =>
  typeof name === "string" && (name === id || name.startsWith(`${id}.`));
/** Whether a constraint names something of the outline. */
const isAbout = (id: string, constraint: JsonObject) =>
  ["localFirst", "localSecond"].some((one) =>
    belongsTo(id)(inputsOf(constraint.parameters).get(one)?.value),
  );

const PLANES: Readonly<Record<string, readonly [number, number, number]>> = {
  Top: [0, 0, 1],
  Front: [0, -1, 0],
  Right: [1, 0, 0],
};
type Direction = readonly [number, number, number];
const turned = ([x, y, z]: Direction): Direction => [0 - x, 0 - y, 0 - z];

/** What later steps have to know of a feature: which way its sketch looks, or its extrusion goes. */
const directionsOf = (features: ReadonlyArray<OnshapeFeature>) => {
  const directions = new Map<string, Direction>();
  const planeOf = (query: string): Direction | undefined => {
    const [, id] = /makeId\("([^"]+)"\)/.exec(query) ?? [];
    if (id === undefined) return undefined;
    const known = PLANES[id] ?? directions.get(id);
    return known !== undefined && query.includes("CapType.START") ? turned(known) : known;
  };
  const note = (feature: JsonObject) => {
    const inputs = inputsOf(feature.parameters);
    const [query] = objects(
      inputs.get(feature.featureType === "newSketch" ? "sketchPlane" : "entities")?.queries,
    );
    const from =
      feature.featureType === "newSketch"
        ? planeOf(String(query?.queryString ?? ""))
        : feature.featureType === "extrude"
          ? directions.get(String(query?.featureId))
          : undefined;
    const id = String(feature.featureId);
    if (from === undefined) directions.delete(id);
    else directions.set(id, inputs.get("oppositeDirection")?.value === true ? turned(from) : from);
  };
  features.forEach(note);
  return { directions, note };
};

/** Formulas without their spaces, since a space also ends a point: `#w / 2,25`. In `10,10 -5,3` it does end one. */
const closeUp = (line: string) =>
  line.replace(/\s+([-+*/])\s+/g, "$1").replace(/(\d)\s+(mm|cm|m|in|ft)\b/g, "$1$2");
const words = (line: string) => line.match(/\S+/g) ?? [];
/** `"A name"` at the end of a step, for people. */
const NAMED = /\s+"([^"]+)"\s*$/;

/**
 * Turns short steps, one in each line, into edits of the draft. `lengths` gives the variables in meters as they
 * are with the features so far. Fails with the number of the line and what is wrong in it, for the agent.
 */
export const readSteps = (
  source: string,
  before: ReadonlyArray<OnshapeFeature>,
  lengthsOf: (features: ReadonlyArray<OnshapeFeature>) => ReadonlyMap<string, number>,
): Result.Result<ReadonlyArray<StepEdit>, string> => {
  const edits: Array<StepEdit> = [];
  const features = new Map<string, JsonObject>(before.map((one) => [one.featureId, { ...one }]));
  const { directions, note } = directionsOf(before);
  const lengths = new Map(lengthsOf(before));

  const add = (feature: JsonObject) => {
    const id = String(feature.featureId);
    if (features.has(id) || PLANES[id] !== undefined || id === "Origin")
      throw new Error(`the name ${id} is taken`);
    features.set(id, feature);
    note(feature);
    edits.push({ action: "add", feature });
  };
  /** Writes a feature anew, in the step that added it when that is one of these. */
  const write = (feature: JsonObject) => {
    const id = String(feature.featureId);
    features.set(id, feature);
    note(feature);
    const at = edits.findLastIndex((one) =>
      one.action === "add"
        ? one.feature.featureId === id
        : one.action === "replace" && one.featureId === id,
    );
    const old = edits[at];
    if (old?.action === "add") edits[at] = { ...old, feature };
    else if (old?.action === "replace") edits[at] = { ...old, feature };
    else edits.push({ action: "replace", featureId: id, feature });
  };
  const existing = (id: string, type?: string) => {
    const feature = features.get(id);
    if (feature === undefined || (type !== undefined && feature.featureType !== type)) {
      const kind = type === "newSketch" ? "sketch" : type;
      const some = [...features.values()].flatMap((one) =>
        type === undefined || one.featureType === type ? [String(one.featureId)] : [],
      );
      throw new Error(
        `there is no ${kind ?? "step"} ${id}${some.length === 0 ? "" : `. There is ${some.slice(-8).join(", ")}`}`,
      );
    }
    return feature;
  };
  const length = (one: string) => readFormula(one, lengths);
  const spot = (one: string): Spot => {
    const [x, y, ...more] = one.split(",");
    if (!x || !y || more.length > 0)
      throw new Error(`"${one}" is no point. Write it as 10,20 or #width / 2,20`);
    return { x: length(x), y: length(y) };
  };

  const outlineOf = (line: string): readonly [string, Outline] => {
    const [, kind = "", id = "", rest = ""] = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line) ?? [];
    const read = (): Outline | undefined => {
      switch (kind) {
        case "rect": {
          const found = /^(center\s+)?(\S+)\s+(.+?)\s+x\s+(.+)$/.exec(
            rest.replace(/(\d)x(?=[\d#])/, "$1 x "),
          );
          if (found === null) return undefined;
          const [at, wide, high] = [spot(found[2]!), length(found[3]!), length(found[4]!)];
          if (wide.mm <= 0 || high.mm <= 0) throw new Error(`${id} has no size`);
          const corner =
            found[1] === undefined
              ? at
              : { x: minus(at.x, times(wide, 0.5)), y: minus(at.y, times(high, 0.5)) };
          return rectangle(id, corner, wide, high);
        }
        case "circle": {
          const found = /^(\S+)\s+d\s*(.+?)(?:\s+x\s*(\d+)\s+around\s+(\S+))?$/.exec(rest);
          if (found === null) return undefined;
          const [diameter, count] = [length(found[2]!), Number(found[3] ?? 1)];
          if (diameter.mm <= 0) throw new Error(`${id} has no size`);
          if (count < 1 || count > 100) throw new Error(`${count} circles are not possible`);
          return circles(id, spot(found[1]!), diameter, count, spot(found[4] ?? "0,0"));
        }
        case "poly": {
          const corners = words(rest).map(spot);
          if (corners.length < 3) throw new Error(`${id} needs three corners or more`);
          return polygon(id, corners);
        }
        case "slot": {
          const found = /^(\S+)\s+(\S+)\s+w\s*(.+)$/.exec(rest);
          return found === null
            ? undefined
            : slot(id, spot(found[1]!), spot(found[2]!), length(found[3]!));
        }
        default:
          return undefined;
      }
    };
    const outline = read();
    if (outline === undefined)
      throw new Error(
        `"${line}" is not understood. An outline is rect r 0,0 60 x 40, circle c 10,20 d 8, poly p 0,0 40,0 0,30 or slot g 10,10 50,10 w 8`,
      );
    return [id, outline];
  };
  /** The sketch with the outline drawn, instead of the old one of that name if it is meant to change. */
  const drawIn = (sketch: JsonObject, line: string, isChange: boolean): JsonObject => {
    const [id, outline] = outlineOf(line);
    const [entities, constraints] = [objects(sketch.entities), objects(sketch.constraints)];
    const isOld = (one: JsonObject) => belongsTo(id)(one.entityId);
    const names = () =>
      [...new Set(entities.map(({ entityId }) => String(entityId).replace(/\.\d+$/, "")))].join(
        ", ",
      );
    if (!isChange && entities.some(isOld)) throw new Error(`the sketch already has ${id}`);
    if (isChange && !entities.some(isOld))
      throw new Error(`the sketch has no ${id}. It has ${names()}`);
    // A size that somebody else gave it would pull the new drawing back.
    const others = constraints.filter((one) => isAbout(id, one) && !isOld(one));
    const sizes = others.flatMap((one) => {
      const { expression } = inputsOf(one.parameters).get("length") ?? {};
      return typeof expression === "string" ? [`${String(one.entityId)} = ${expression}`] : [];
    });
    if (isChange && others.length > 0)
      throw new Error(
        `${id} is held by constraints that no step drew${sizes.length === 0 ? "" : `, with the sizes ${sizes.join(", ")}. Set one of those: set ${String(sketch.featureId)} ${sizes[0]!.split(" ")[0]} 12`}`,
      );
    const place = isChange ? entities.findIndex(isOld) : entities.length;
    const rest = entities.filter((one) => !isOld(one));
    return {
      ...sketch,
      entities: [...rest.slice(0, place), ...outline.entities, ...rest.slice(place)],
      constraints: [...constraints.filter((one) => !isOld(one)), ...constraintsOf(id, outline)],
    };
  };

  const faceOf = (name: string) => {
    if (PLANES[name] !== undefined) return `qCreatedBy(makeId("${name}"), EntityType.FACE)`;
    const [, id = "", end] = /^(.+)\.(top|bottom)$/.exec(name) ?? [];
    if (end !== undefined) {
      existing(id, "extrude");
      return `qCapEntity(makeId("${id}"), CapType.${end === "top" ? "END" : "START"}, EntityType.FACE)`;
    }
    if (features.get(name)?.featureType === "cPlane")
      return `qCreatedBy(makeId("${name}"), EntityType.FACE)`;
    throw new Error(
      `there is no face ${name}. Use Top, Front, Right, or plate.top and plate.bottom of an extrude called plate`,
    );
  };
  const edgesOf = (name: string) => {
    const [, id = "", which] = /^(.+)\.(along|top|bottom|all)$/.exec(name) ?? [];
    if (which === undefined)
      throw new Error(
        `there are no edges ${name}. Use plate.along, plate.top, plate.bottom or plate.all of a step called plate`,
      );
    existing(id);
    if (which === "all") return `qCreatedBy(makeId("${id}"), EntityType.EDGE)`;
    existing(id, "extrude");
    if (which !== "along")
      return `qLoopEdges(qCapEntity(makeId("${id}"), CapType.${which === "top" ? "END" : "START"}, EntityType.FACE))`;
    const direction = directions.get(id);
    if (direction === undefined)
      throw new Error(`nobody knows here which way ${id} goes. Use raw with a query of your own`);
    return `qParallelEdges(qCreatedBy(makeId("${id}"), EntityType.EDGE), vector(${direction.join(", ")}))`;
  };

  const extrude = (id: string, sketchId: string, rest: string, name: string) => {
    const sketch = existing(sketchId, "newSketch");
    const plane = String(
      objects(inputsOf(sketch.parameters).get("sketchPlane")?.queries)[0]?.queryString ?? "",
    );
    const ways = new Set<string>();
    const depth = words(rest)
      .filter((word) =>
        ["new", "add", "cut", "back", "both", "through"].includes(word)
          ? (ways.add(word), false)
          : true,
      )
      .join(" ");
    if ((depth === "") !== ways.has("through"))
      throw new Error(`${id} needs either a depth or through`);
    // From a face, a cut goes into the part, and everything else away from it.
    const isBack = (ways.has("cut") && plane.includes("qCapEntity")) !== ways.has("back");
    const deep = depth === "" ? null : length(depth);
    if (deep !== null && deep.mm <= 0) throw new Error(`${id} has no depth`);
    add(
      featureOf(id, "extrude", name, [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice(
          "operationType",
          "NewBodyOperationType",
          ways.has("cut") ? "REMOVE" : ways.has("add") ? "ADD" : "NEW",
        ),
        areasOf(sketchId),
        choice("endBound", "BoundingType", deep === null ? "THROUGH_ALL" : "BLIND"),
        ...(deep === null ? [] : [size("depth", deep)]),
        flag("oppositeDirection", isBack),
        flag("symmetric", ways.has("both")),
        flag("defaultScope", true),
      ]),
    );
  };

  const revolve = (id: string, sketchId: string, axis: string, way: string, name: string) => {
    const sketch = existing(sketchId, "newSketch");
    const line = `axis${axis}`;
    if (!objects(sketch.entities).some(({ entityId }) => entityId === line)) {
      const zero = plain(0);
      const end = axis === "X" ? { x: plain(10), y: zero } : { x: zero, y: plain(10) };
      const held = [
        {
          constraintType: "COINCIDENT",
          parameters: [...local(`${line}.start`), pick("externalSecond", ORIGIN)],
        },
        { constraintType: axis === "X" ? "HORIZONTAL" : "VERTICAL", parameters: local(line) },
        { constraintType: "LENGTH", parameters: [...local(line), size("length", plain(10))] },
      ];
      write({
        ...sketch,
        entities: [...objects(sketch.entities), segment(line, { x: zero, y: zero }, end, true)],
        constraints: [
          ...objects(sketch.constraints),
          ...held.map((one, at) => ({
            btType: "BTMSketchConstraint-2",
            entityId: `${line}.c${at + 1}`,
            ...one,
          })),
        ],
      });
    }
    add(
      featureOf(id, "revolve", name, [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice(
          "operationType",
          "NewBodyOperationType",
          way === "cut" ? "REMOVE" : way === "add" ? "ADD" : "NEW",
        ),
        areasOf(sketchId),
        pick("axis", `sketchEntityQuery(makeId("${sketchId}"), EntityType.EDGE, "${line}")`),
        choice("revolveType", "RevolveType", "FULL"),
        flag("defaultScope", true),
      ]),
    );
  };

  const setVariable = (name: string, value: string) => {
    const formula = length(value);
    const old = [...features.values()].find(
      (one) =>
        one.featureType === "assignVariable" &&
        inputsOf(one.parameters).get("name")?.value === name,
    );
    if (old === undefined) {
      if (lengths.has(name))
        throw new Error(`#${name} is in a Variable Studio. Use edits with set_variable for it`);
      add(
        featureOf(`var_${name}`, "assignVariable", `#${name}`, [
          choice("mode", "VariableMode", "ASSIGNED"),
          choice("variableType", "VariableType", "LENGTH"),
          text("name", name),
          size("lengthValue", formula),
        ]),
      );
    } else setSize(String(old.featureId), "lengthValue", formula);
    lengths.set(name, formula.mm * METERS);
  };
  const withSize = (holder: JsonObject, id: string, formula: Formula): JsonObject | null => {
    let isFound = false;
    const parameters = objects(holder.parameters).map((one) =>
      one.parameterId === id && typeof one.expression === "string"
        ? ((isFound = true), { ...one, expression: formula.text })
        : one,
    );
    return isFound ? { ...holder, parameters } : null;
  };
  const setSize = (id: string, which: string, formula: Formula) => {
    const feature = existing(id);
    const own = withSize(feature, which, formula);
    if (own !== null) return write(own);
    const constraints = objects(feature.constraints);
    const at = constraints.findIndex(({ entityId }) => entityId === which);
    const held = constraints[at] && withSize(constraints[at], "length", formula);
    if (held) return write({ ...feature, constraints: constraints.with(at, held) });
    const [outline = ""] = which.split(".");
    if (
      which.includes(".") &&
      objects(feature.entities).some((one) => belongsTo(outline)(one.entityId))
    )
      throw new Error(
        `${outline} has no size ${which} yet. Draw it anew instead: change ${id}, and in the next line, indented, the whole outline ${outline} as it is to be`,
      );
    const all = [
      ...objects(feature.parameters).flatMap((one) =>
        typeof one.expression === "string" ? [String(one.parameterId)] : [],
      ),
      ...constraints.flatMap((one) =>
        inputsOf(one.parameters).has("length") ? [String(one.entityId)] : [],
      ),
    ];
    throw new Error(
      `${id} has no size ${which}${all.length === 0 ? "" : `. It has ${all.slice(0, 12).join(", ")}`}`,
    );
  };

  const lines = source.split("\n");
  let sketchId: string | null = null;
  let isChange = false;
  for (let at = 0; at < lines.length; at++) {
    const start = at;
    const line = lines[at]!.replace(/(^|\s)\/\/.*$/, "").trimEnd();
    if (line.trim() === "") continue;
    try {
      if (/^\s/.test(line) && sketchId !== null) {
        write(drawIn(existing(sketchId), closeUp(line.trim()), isChange));
        continue;
      }
      sketchId = null;
      const step = line.trim();
      const people = NAMED.exec(step)?.[1];
      const short = step.replace(NAMED, "");
      const variable = /^#(\w+)\s*=\s*(.+)$/.exec(step);
      if (variable !== null) {
        setVariable(variable[1]!, variable[2]!);
        continue;
      }
      const [kind, id = "", ...rest] = words(short);
      const named = people ?? id;
      if (kind === "raw") {
        let json = step.slice(3).trim();
        let feature: Json | undefined;
        for (;;) {
          const read = Result.try(() => JSON.parse(json) as Json);
          if (Result.isSuccess(read)) {
            feature = read.success;
            break;
          }
          if (++at >= lines.length) throw new Error("the JSON after raw does not end");
          json += `\n${lines[at]!}`;
        }
        if (
          !isObject(feature) ||
          typeof feature.featureId !== "string" ||
          typeof feature.featureType !== "string"
        )
          throw new Error("raw needs a feature with featureId and featureType");
        add(feature);
      } else if (kind === "sketch" && rest[0] === "on" && rest.length === 2) {
        add({
          ...featureOf(id, "newSketch", named, [pick("sketchPlane", faceOf(rest[1]!))]),
          btType: "BTMSketch-151",
          entities: [],
          constraints: [],
        });
        [sketchId, isChange] = [id, false];
      } else if (kind === "change" && rest.length === 0) {
        existing(id, "newSketch");
        [sketchId, isChange] = [id, true];
      } else if (kind === "extrude" && rest.length >= 2) {
        extrude(id, rest[0]!, rest.slice(1).join(" "), named);
      } else if (
        kind === "revolve" &&
        rest[1] === "around" &&
        /^[XY]$/.test(rest[2] ?? "") &&
        ["new", "add", "cut", undefined].includes(rest[3])
      ) {
        revolve(id, rest[0]!, rest[2]!, rest[3] ?? "new", named);
      } else if ((kind === "fillet" || kind === "chamfer") && rest.length >= 2) {
        const amount = length(rest.slice(0, -1).join(" "));
        const edges = pick("entities", edgesOf(rest.at(-1)!));
        add(
          featureOf(
            id,
            kind,
            named,
            kind === "fillet"
              ? [
                  edges,
                  choice("filletType", "FilletType", "EDGE"),
                  size("radius", amount),
                  flag("tangentPropagation", true),
                ]
              : [
                  edges,
                  choice("chamferType", "ChamferType", "EQUAL_OFFSETS"),
                  size("width", amount),
                  flag("tangentPropagation", true),
                ],
          ),
        );
      } else if (kind === "delete" && rest.length === 0) {
        existing(id);
        features.delete(id);
        edits.push({ action: "delete", featureId: id });
      } else if (kind === "set" && rest.length >= 2) {
        setSize(id, rest[0]!, length(rest.slice(1).join(" ")));
      } else if (kind === "name" && (people !== undefined || rest.length > 0)) {
        existing(id);
        const color = rest.find((word) => /^#[\da-f]{6}$/i.test(word));
        const [, nameInside] = /"([^"]+)"/.exec(step) ?? [];
        if (nameInside === undefined && color === undefined)
          throw new Error('write name plate "Side plate" #336699');
        edits.push({
          action: "set_part",
          featureId: id,
          ...(nameInside !== undefined && { name: nameInside }),
          ...(color !== undefined && { color }),
        });
      } else throw new Error(`"${step.slice(0, 80)}" is not understood`);
    } catch (error) {
      return Result.fail(
        `Step ${start + 1}: ${error instanceof Error ? error.message : String(error)}.`,
      );
    }
  }
  return edits.length === 0 ? Result.fail("There are no steps.") : Result.succeed(edits);
};
