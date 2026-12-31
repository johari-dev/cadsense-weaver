import type { CadDraft, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { changeableStudioOf, VARIABLE_REFERENCE } from "@t3tools/shared/cadVariables";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import { quantityOf } from "./expression.ts";
import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { type Formula, minus, plain, plus, readFormula, times } from "./formula.ts";
import { quantityType } from "./requiredInputs.ts";
import { missingLength } from "./sketchDimensions.ts";
import type { CadEdit } from "./tools.ts";

type Json = Schema.Json;
/** What the steps of one call may be called. A dot would make `r.x` an outline and a place of another one. */
const NAME = /^[\w-]+$/;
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

/** `at` is its lower left corner, or its middle, which is held as Onshape's own rectangle around a middle does it. */
const rectangle = (
  id: string,
  at: Spot,
  wide: Formula,
  high: Formula,
  isCentered: boolean,
): Outline => {
  if (wide.mm <= 0 || high.mm <= 0) throw new Error(`${id} has no size`);
  const corner = isCentered
    ? { x: minus(at.x, times(wide, 0.5)), y: minus(at.y, times(high, 0.5)) }
    : at;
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
  const constraints = [
    ...outline.constraints,
    side("width", `${id}.1`, wide),
    side("height", `${id}.2`, high),
  ];
  if (!isCentered) return { ...outline, constraints, placed: [0] };
  const middle = `${id}.middle`;
  return {
    entities: [
      ...outline.entities,
      {
        btType: "BTMSketchPoint-158",
        entityId: middle,
        isConstruction: true,
        isUserPoint: true,
        x: at.x.mm * METERS,
        y: at.y.mm * METERS,
      },
    ],
    nodes: [...outline.nodes, { ...at, name: middle }],
    sides: outline.sides,
    constraints: [
      ...constraints,
      {
        constraintType: "MIDPOINT",
        parameters: [
          text("localMidpoint", middle),
          text("localEntity1", `${id}.1.start`),
          text("localEntity2", `${id}.3.start`),
        ],
      },
    ],
    placed: [4],
  };
};

const circles = (id: string, first: Spot, diameter: Formula, count: number, around: Spot) => {
  const [dx, dy] = [minus(first.x, around.x), minus(first.y, around.y)];
  const spots = Array.from({ length: count }, (_, at): Spot => {
    const angle = (2 * Math.PI * at) / count;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)].map((one) => Number(one.toFixed(12)));
    return at === 0
      ? first
      : {
          x: plus(around.x, minus(times(dx, cos!), times(dy, sin!))),
          y: plus(around.y, plus(times(dx, sin!), times(dy, cos!))),
        };
  });
  return circlesAt(
    id,
    spots,
    spots.map(() => diameter),
  );
};
const circlesAt = (id: string, spots: ReadonlyArray<Spot>, diameters: ReadonlyArray<Formula>) => {
  if (diameters.some(({ mm }) => mm <= 0)) throw new Error(`${id} has no size`);
  const [first, second] = spots;
  if (first && second && Math.hypot(second.x.mm - first.x.mm, second.y.mm - first.y.mm) < 1e-4)
    throw new Error(`all circles of ${id} would be in one place`);
  const all = spots.map((spot, at) => ({
    spot,
    diameter: diameters[at]!,
    name: spots.length === 1 ? id : `${id}.${at + 1}`,
  }));
  return {
    entities: all.map(({ spot, name, diameter }) => {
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
    constraints: all.map(({ name, diameter }, at) => ({
      called: at === 0 ? "diameter" : `diameter${at + 1}`,
      constraintType: "DIAMETER",
      parameters: [...local(name), size("length", diameter)],
    })),
  } satisfies Outline;
};

/** Two sides and two round ends around the middles `from` and `to`. */
const slot = (id: string, from: Spot, to: Spot, width: Formula): Outline => {
  if (width.mm <= 0) throw new Error(`${id} has no size`);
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
): ReadonlyArray<JsonObject> => {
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
        const called = at === 0 ? axis : `${axis}${at + 1}`;
        if (place.isPlain && Math.abs(place.mm) < 1e-6)
          return {
            called,
            constraintType: axis === "x" ? "VERTICAL" : "HORIZONTAL",
            parameters: [first!, pick("externalSecond", ORIGIN)],
          };
        // Onshape measures from the point to the origin, and the size itself is never negative.
        const isBehind = place.mm < 0;
        return {
          called,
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
/** What an outline's constraints are called behind its own name. */
const OWN = /^(c\d+|width|height|(diameter|x|y)\d*)$/;
const after = (id: string, name: Json | undefined) =>
  typeof name === "string" && name.startsWith(`${id}.`) ? name.slice(id.length + 1) : null;

/** What of a sketch is an outline that a step drew, and what else holds on to it or has a name like its own. */
const partsOf = (sketch: JsonObject, id: string) => {
  const entities = objects(sketch.entities).filter(
    ({ entityId }) => entityId === id || /^(\d+|middle)$/.test(after(id, entityId) ?? ""),
  );
  const names = entities.map(({ entityId }) => String(entityId));
  // In any field, since people's constraints name things in many ways.
  const isAbout = (value: Json): boolean =>
    typeof value === "string"
      ? names.some(
          (name) =>
            value === name ||
            value.startsWith(`${name}.`) ||
            value.includes(`"${name}"`) ||
            value.includes(`"${name}.`),
        )
      : typeof value === "object" && value !== null && Object.values(value).some(isAbout);
  const own: Array<JsonObject> = [];
  const others: Array<JsonObject> = [];
  const namesakes: Array<JsonObject> = [];
  for (const one of objects(sketch.constraints)) {
    const isCalledSo = after(id, one.entityId) !== null;
    const locals = [...inputsOf(one.parameters)].flatMap(([key, { value = null }]) =>
      key.startsWith("local") ? [value] : [],
    );
    if (!locals.some(isAbout) && !isAbout(one.parameters ?? null)) {
      if (isCalledSo) namesakes.push(one);
    } else if (OWN.test(after(id, one.entityId) ?? "") && locals.every(isAbout)) own.push(one);
    else others.push(one);
  }
  return { entities, own, others, namesakes };
};
/** The sketch with the outline instead of what was its own before. */
const withOutline = (sketch: JsonObject, id: string, outline: Outline): JsonObject => {
  const { entities: before, own } = partsOf(sketch, id);
  const entities = objects(sketch.entities);
  const place = before[0] === undefined ? entities.length : entities.indexOf(before[0]);
  const rest = entities.filter((one) => !before.includes(one));
  return {
    ...sketch,
    entities: [...rest.slice(0, place), ...outline.entities, ...rest.slice(place)],
    constraints: [
      ...objects(sketch.constraints).filter((one) => !own.includes(one)),
      ...constraintsOf(id, outline),
    ],
  };
};
const drawAnew = (sketchId: string, id: string) =>
  `Draw it anew instead: change ${sketchId}, and in the next line, indented, the whole outline ${id} as it is to be`;

const isFromOrigin = (constraint: JsonObject) =>
  objects(inputsOf(constraint.parameters).get("externalSecond")?.queries).some(
    ({ queryString }) => queryString === `query=${ORIGIN};`,
  );
/**
 * What a constraint says, to see whether it is one that a step would write. Its size and side are not in it, since
 * they change, but that it has them is: without a side, the drawing decides, and a driven size holds nothing.
 */
const meaningOf = (one: JsonObject) => {
  const said = [...inputsOf(one.parameters)].flatMap(([key, { value }]) => {
    // Where Onshape draws the label of a size.
    if (key.startsWith("label") || value === false) return [];
    if (key === "length" || key === "externalSecond") return [key];
    const isSide = key === "alignment" && (value === "ALIGNED" || value === "ANTI_ALIGNED");
    return [isSide ? key : `${key}=${JSON.stringify(value)}`];
  });
  return [one.entityId, one.constraintType, isFromOrigin(one), ...said.toSorted()].join("|");
};
/** What is drawn under a name: which kind of curve, and whether it is only for construction. */
const curveOf = ({ entityId, btType, isConstruction, geometry }: JsonObject) =>
  [entityId, btType, isConstruction === true, isObject(geometry) ? geometry.btType : ""].join("|");
const isSaidBy = (one: ReadonlyArray<JsonObject>, other: ReadonlyArray<JsonObject>) => {
  const [a, b] = [one, other].map((all) => all.map(meaningOf).toSorted().join("\n"));
  return a === b;
};

/** An outline as it was asked for, with its formulas. */
type Drawn =
  | {
      readonly kind: "circle";
      readonly spots: ReadonlyArray<Spot>;
      /** All the same as a step draws them. People can change one of them. */
      readonly diameters: ReadonlyArray<Formula>;
    }
  | {
      readonly kind: "rect";
      readonly at: Spot;
      readonly width: Formula;
      readonly height: Formula;
      readonly isCentered: boolean;
    }
  | { readonly kind: "slot"; readonly from: Spot; readonly to: Spot; readonly width: Formula }
  | { readonly kind: "poly"; readonly spots: ReadonlyArray<Spot> };
const outlineAs = (id: string, drawn: Drawn): Outline => {
  switch (drawn.kind) {
    case "circle":
      return circlesAt(id, drawn.spots, drawn.diameters);
    case "rect":
      return rectangle(id, drawn.at, drawn.width, drawn.height, drawn.isCentered);
    case "slot":
      return slot(id, drawn.from, drawn.to, drawn.width);
    case "poly":
      return polygon(id, drawn.spots);
  }
};
/** The same outline for made-up lengths that it can surely be drawn with, to see what a step would write for it. */
const withAnyLengths = (drawn: Drawn): Drawn => {
  // Ten kilometers, further than Onshape's space goes, so no number that somebody draws with.
  let next = 10_000_000;
  const any = (one: Formula): Formula => (one.isPlain ? one : { ...one, mm: (next *= 1.37) });
  /** A size is only ever itself, while plain places tell which of them are level. */
  const anySize = (one: Formula): Formula => ({ ...any(one), ...(one.isPlain && { mm: 1 }) });
  const anyAt = ({ x, y }: Spot): Spot => ({ x: any(x), y: any(y) });
  switch (drawn.kind) {
    case "circle":
      return { ...drawn, spots: drawn.spots.map(anyAt), diameters: drawn.diameters.map(anySize) };
    case "rect":
      return {
        ...drawn,
        at: anyAt(drawn.at),
        width: anySize(drawn.width),
        height: anySize(drawn.height),
      };
    case "slot":
      return {
        ...drawn,
        from: anyAt(drawn.from),
        to: anyAt(drawn.to),
        width: anySize(drawn.width),
      };
    case "poly":
      return { ...drawn, spots: drawn.spots.map(anyAt) };
  }
};
const isLine = ({ btType, geometry }: JsonObject) =>
  btType === "BTMSketchCurveSegment-155" &&
  isObject(geometry) &&
  geometry.btType === "BTCurveGeometryLine-117";

/**
 * Reads an outline back from its sketch, with all its formulas. Null unless it is just what a step would draw: what
 * people or raw JSON drew or changed can mean more than a step can say.
 */
const readOutline = (
  sketch: JsonObject,
  id: string,
  lengths: ReadonlyMap<string, number>,
  repair?: { readonly which: string; readonly formula: Formula },
): Drawn | null => {
  const { entities, own, others } = partsOf(sketch, id);
  const middle = `${id}.middle`;
  if (entities.length === 0) return null;
  const [first] = entities;
  const { xCenter, yCenter, radius } = isObject(first?.geometry) ? first.geometry : {};
  // Nothing holds it, so all there is to know is in the drawing.
  if (own.length === 0)
    return others.length === 0 &&
      entities.length === 1 &&
      first?.entityId === id &&
      first.isConstruction !== true &&
      first.btType === "BTMSketchCurve-4" &&
      typeof xCenter === "number" &&
      typeof yCenter === "number" &&
      typeof radius === "number"
      ? {
          kind: "circle",
          spots: [{ x: plain(xCenter / METERS), y: plain(yCenter / METERS) }],
          diameters: [plain((2 * radius) / METERS)],
        }
      : null;

  const sizeOf = (one: JsonObject): Formula | null => {
    const { expression } = inputsOf(one.parameters).get("length") ?? {};
    if (typeof expression !== "string") return null;
    const read = Result.try(() => readFormula(expression, lengths));
    if (Result.isSuccess(read)) return read.success;
    // Only the dimension being replaced may have lost its variable. The
    // outline must still match all the original curves and constraints.
    return repair && one.entityId === repair.which ? repair.formula : null;
  };
  const sizeCalled = (called: string) => {
    const one = own.find(({ entityId }) => entityId === `${id}.${called}`);
    return one === undefined ? null : sizeOf(one);
  };
  /** Where these nodes are. Sides that are level or upright tie two of them, and one of those has the place. */
  const spotsOf = (
    nodes: ReadonlyArray<string>,
    sides: ReadonlyArray<readonly [number, number, ReadonlyArray<string>]> = [],
  ): ReadonlyArray<Spot | null> => {
    const along = (axis: Axis) => {
      const [level, across] =
        axis === "y" ? ["HORIZONTAL", "VERTICAL"] : ["VERTICAL", "HORIZONTAL"];
      const groups = nodes.map((_, at) => new Set([at]));
      const found = new Map<number, Formula | null>();
      for (const one of own) {
        const inputs = inputsOf(one.parameters);
        const said = ["localFirst", "localSecond"].flatMap((key) => inputs.get(key)?.value ?? []);
        if (!isFromOrigin(one)) {
          const side = sides.find(([, , of]) => of.join() === said.join());
          if (side === undefined || one.constraintType !== level) continue;
          const both = new Set([...groups[side[0]]!, ...groups[side[1]]!]);
          for (const at of both) groups[at] = both;
        } else if (one.constraintType === level)
          found.set(nodes.indexOf(String(said[0])), plain(0));
        else if (inputs.get("direction")?.value === across) {
          const read = sizeOf(one);
          const isBehind = inputs.get("alignment")?.value === "ALIGNED";
          found.set(
            nodes.indexOf(String(said[0])),
            read !== null && isBehind ? minus(plain(0), read) : read,
          );
        }
      }
      return groups.map((group) => [...group].flatMap((at) => found.get(at) ?? [])[0]);
    };
    const [x, y] = [along("x"), along("y")];
    return nodes.map((_, at) => {
      const spot = { x: x[at], y: y[at] };
      return spot.x === undefined || spot.y === undefined ? null : { x: spot.x, y: spot.y };
    });
  };
  const allOf = (spots: ReadonlyArray<Spot | null>) => {
    const known = spots.filter((spot) => spot !== null);
    return known.length === spots.length ? known : null;
  };
  const read = (): Drawn | null => {
    if (entities.every(({ btType }) => btType === "BTMSketchCurve-4")) {
      const spots = allOf(spotsOf(entities.map(({ entityId }) => `${String(entityId)}.center`)));
      const diameters = entities.flatMap(
        (_, at) => sizeCalled(at === 0 ? "diameter" : `diameter${at + 1}`) ?? [],
      );
      return spots && diameters.length === spots.length
        ? { kind: "circle", spots, diameters }
        : null;
    }
    const [width, height] = [sizeCalled("width"), sizeCalled("height")];
    if (width && !height) {
      const ends = [`${id}.4.center`, `${id}.2.center`];
      const [from, to] = spotsOf(ends, [[0, 1, ends]]);
      return from && to ? { kind: "slot", from, to, width } : null;
    }
    const isCentered = entities.some(({ entityId }) => entityId === middle);
    if (isCentered && width && height) {
      const [at] = spotsOf([middle]);
      return at ? { kind: "rect", at, width, height, isCentered } : null;
    }
    if (!entities.every(isLine)) return null;
    const corners = spotsOf(
      entities.map((_, at) => `${id}.${at + 1}.start`),
      entities.map((_, at) => [at, (at + 1) % entities.length, [`${id}.${at + 1}`]]),
    );
    if (width && height)
      return corners[0] ? { kind: "rect", at: corners[0], width, height, isCentered } : null;
    const spots = allOf(corners);
    return spots && { kind: "poly", spots };
  };
  const drawn = read();
  if (drawn === null) return null;
  // Whatever the lengths are now, also if nothing can be drawn with them.
  const outline = Result.try(() => outlineAs(id, withAnyLengths(drawn)));
  // Two plain places have become one, which no step draws.
  if (Result.isFailure(outline)) return null;
  const curves = (all: ReadonlyArray<JsonObject>) => all.map(curveOf).join();
  return curves(outline.success.entities) === curves(entities) &&
    isSaidBy(constraintsOf(id, outline.success), own)
    ? drawn
    : null;
};

/** The outline with one of its sizes or places set, and all the rest as its step said. Null when it has none such. */
const resized = (drawn: Drawn, which: string, formula: Formula): Drawn | null => {
  const [spot] = drawn.kind === "circle" ? drawn.spots : drawn.kind === "rect" ? [drawn.at] : [];
  const moved = spot && (which === "x" || which === "y") ? { ...spot, [which]: formula } : null;
  switch (drawn.kind) {
    case "circle":
      if (which === "diameter")
        return drawn.diameters.every(({ text }) => text === drawn.diameters[0]?.text)
          ? { ...drawn, diameters: drawn.diameters.map(() => formula) }
          : null;
      return moved && drawn.spots.length === 1 ? { ...drawn, spots: [moved] } : null;
    case "rect":
      if (which === "width" || which === "height") return { ...drawn, [which]: formula };
      return moved && { ...drawn, at: moved };
    case "slot":
      return which === "width" ? { ...drawn, width: formula } : null;
    case "poly":
      return null;
  }
};
/** What goes by a name in a sketch. */
const calledIn = (sketch: JsonObject, name: string) => {
  const isCalledSo = ({ entityId }: JsonObject) =>
    entityId === name || after(name, entityId) !== null;
  return {
    entities: objects(sketch.entities).filter(isCalledSo),
    constraints: objects(sketch.constraints).filter(isCalledSo),
  };
};
/** What holds the construction line that a step turns something around. */
const axisConstraints = (name: string, axis: string) =>
  [
    {
      constraintType: "COINCIDENT",
      parameters: [...local(`${name}.start`), pick("externalSecond", ORIGIN)],
    },
    { constraintType: axis === "X" ? "HORIZONTAL" : "VERTICAL", parameters: local(name) },
    { constraintType: "LENGTH", parameters: [...local(name), size("length", plain(10))] },
  ].map((one, at): JsonObject => ({
    btType: "BTMSketchConstraint-2",
    entityId: `${name}.c${at + 1}`,
    ...one,
  }));
const isAxis = (sketch: JsonObject, name: string, axis: string) => {
  const { entities, constraints } = calledIn(sketch, name);
  return (
    entities.length === 1 &&
    entities.every((one) => isLine(one) && one.isConstruction === true) &&
    isSaidBy(constraints, axisConstraints(name, axis))
  );
};

/** Around which axis of its sketch something is turned, if the line for it is still as a step draws it. */
export const axisIn = (sketch: JsonObject, query: string) => {
  // Its line can also be one of another sketch.
  const [, of, name, axis] =
    /^query=sketchEntityQuery\(makeId\("([^"]+)"\), EntityType\.EDGE, "(axis([XY])\d*)"\);$/.exec(
      query,
    ) ?? [];
  return of === sketch.featureId && name && axis && isAxis(sketch, name, axis) ? axis : null;
};

/** The names of all outlines that steps drew, by the constraints that only they have. */
const outlinesIn = (sketch: JsonObject): ReadonlySet<string> =>
  new Set(
    objects(sketch.constraints).flatMap(({ entityId }) => {
      const [, outline, called = ""] = /^([\w-]+)\.(\w+)$/.exec(String(entityId)) ?? [];
      return outline !== undefined && OWN.test(called) ? [outline] : [];
    }),
  );
/**
 * A sketch as steps would draw it: its face and its outlines, each in one line. Null when that is not all there is
 * to it. `lengths` are those before it.
 */
export const sketchAsSteps = (sketch: JsonObject, lengths: ReadonlyMap<string, number>) => {
  const [plane] = objects(inputsOf(sketch.parameters).get("sketchPlane")?.queries);
  const query = String(plane?.queryString ?? "");
  const [, base] = /^query=qCreatedBy\(makeId\("([^"]+)"\), EntityType\.FACE\);$/.exec(query) ?? [];
  const [, of, end] =
    /^query=qCapEntity\(makeId\("([^"]+)"\), CapType\.(END|START), EntityType\.FACE\);$/.exec(
      query,
    ) ?? [];
  const face = base ?? (of === undefined ? null : `${of}.${end === "END" ? "top" : "bottom"}`);
  const entities = objects(sketch.entities);
  const loose = entities.flatMap(({ entityId }) =>
    typeof entityId === "string" && NAME.test(entityId) ? [entityId] : [],
  );
  const names = [...new Set([...outlinesIn(sketch), ...loose])].filter(
    (id) => !/^axis[XY]\d*$/.test(id),
  );
  const outlines = names.map((id) => ({
    id,
    drawn: readOutline(sketch, id, lengths),
    ...partsOf(sketch, id),
  }));
  // What a step draws to turn something around is in the feature that turns it.
  const axes = entities.flatMap(({ entityId }) => {
    const [name, axis] = /^axis([XY])\d*$/.exec(String(entityId)) ?? [];
    if (name === undefined || axis === undefined || !isAxis(sketch, name, axis)) return [];
    const { entities: line, constraints } = calledIn(sketch, name);
    return [...line, ...constraints];
  });
  const known = new Set([
    ...outlines.flatMap(({ entities: all, own }) => [...all, ...own]),
    ...axes,
  ]);
  const isAll = [...entities, ...objects(sketch.constraints)].every((one) => known.has(one));
  const said = ({ text, isPlain, mm }: Formula) => (isPlain ? String(Number(mm.toFixed(4))) : text);
  const at = ({ x, y }: Spot) => `${said(x)},${said(y)}`;
  const lines = outlines.flatMap(({ id, drawn }) => {
    switch (drawn?.kind) {
      case undefined:
        return [];
      case "circle": {
        const [first, ...others] = drawn.spots;
        const [diameter, ...more] = drawn.diameters.map(said);
        // Somebody changed one of them, which no single line says.
        if (!first || more.some((one) => one !== diameter)) return [];
        return [
          others.length === 0
            ? `circle ${id} ${at(first)} d ${diameter}`
            : `${drawn.spots.length} circles ${id} d ${diameter}, now at ${drawn.spots.map(({ x, y }) => `${said(plain(x.mm))},${said(plain(y.mm))}`).join(" ")}`,
        ];
      }
      case "rect":
        return [
          `rect ${id} ${drawn.isCentered ? "center " : ""}${at(drawn.at)} ${said(drawn.width)} x ${said(drawn.height)}`,
        ];
      case "slot":
        return [`slot ${id} ${at(drawn.from)} ${at(drawn.to)} w ${said(drawn.width)}`];
      case "poly":
        return [`poly ${id} ${drawn.spots.map(at).join(" ")}`];
    }
  });
  return face !== null && isAll && lines.length === names.length && lines.length > 0
    ? { face, lines }
    : null;
};
/** Whether a change of lengths turned what is drawn around, so that its constraints no longer lead back to it. */
const isTurned = (sketch: JsonObject, id: string, outline: Outline) => {
  const { entities, own } = partsOf(sketch, id);
  const sidesOf = (all: ReadonlyArray<JsonObject>) =>
    all.map(
      (one) =>
        `${String(one.entityId)} ${String(inputsOf(one.parameters).get("alignment")?.value)}`,
    );
  const directionsIn = (all: ReadonlyArray<JsonObject>) =>
    all.flatMap(({ geometry }) =>
      isObject(geometry) && typeof geometry.dirX === "number" && typeof geometry.dirY === "number"
        ? [[geometry.dirX, geometry.dirY] as const]
        : [],
    );
  const [was, now] = [directionsIn(entities), directionsIn(outline.entities)];
  return (
    sidesOf(own).toSorted().join() !== sidesOf(constraintsOf(id, outline)).toSorted().join() ||
    was.some(([x, y], at) => x * now[at]![0] + y * now[at]![1] < 0.8)
  );
};
const LENGTH_CONSTRAINTS = new Set([
  "LENGTH",
  "DIAMETER",
  "RADIUS",
  "DISTANCE",
  "CENTERLINE_DIMENSION",
  "MAJOR_DIAMETER",
  "MINOR_DIAMETER",
]);

const dimensionType = (constraint: JsonObject) => {
  if (LENGTH_CONSTRAINTS.has(String(constraint.constraintType))) return "isLength";
  return constraint.constraintType === "ANGLE" ? "isAngle" : undefined;
};

const inputHints = {
  isAngle: "an angle with a unit such as 45 deg",
  isInteger: "an integer",
  isReal: "a unitless number",
};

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
 * Turns short steps, one in each line, into edits of the draft. `lengthsOf` gives the variables in meters behind
 * these features. Fails with the number of the line and what is wrong in it, for the agent.
 */
export const readSteps = (
  source: string,
  before: ReadonlyArray<OnshapeFeature>,
  lengthsOf: (
    features: ReadonlyArray<JsonObject>,
    counts?: Map<string, number>,
  ) => ReadonlyMap<string, number>,
  draft?: CadDraft,
): Result.Result<ReadonlyArray<StepEdit>, string> => {
  const edits: Array<StepEdit> = [];
  let features = new Map<string, JsonObject>(before.map((one) => [one.featureId, { ...one }]));
  const { directions, note } = directionsOf(before);
  /** Those that count where the step stands: a variable is only there for the features after it. */
  let atFeature = before.length;
  const scope = (earlier: readonly JsonObject[], counts?: Map<string, number>) => {
    atFeature = earlier.length;
    return lengthsOf(earlier, counts);
  };
  let lengths = scope(before);
  const listBefore = (id: string) => {
    const all = [...features.values()];
    return all.slice(
      0,
      all.findIndex((one) => one.featureId === id),
    );
  };

  /** Whether a step wrote or deleted a variable, so that lengths may differ from what was drawn and checked. */
  let hasNewLengths = false;
  const noteLengths = ({ featureType }: JsonObject) =>
    void (hasNewLengths ||= featureType === "assignVariable");

  const add = (feature: JsonObject, at = features.size) => {
    noteLengths(feature);
    const id = String(feature.featureId);
    if (features.has(id) || PLANES[id] !== undefined || id === "Origin")
      throw new Error(`the name ${id} is taken`);
    const all = [...features];
    const afterFeatureId = all[at - 1]?.[0] ?? "Origin";
    features = new Map(all.toSpliced(at, 0, [id, feature]));
    note(feature);
    edits.push({ action: "add", feature, ...(at < all.length && { afterFeatureId }) });
  };
  /** Writes a feature anew, in the step that added it when that is one of these. */
  const write = (feature: JsonObject) => {
    noteLengths(feature);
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
  const length = (one: string) =>
    readFormula(
      one,
      lengths,
      draft && ((name) => missingLength(draft, name, lengths, [...features.values()], atFeature)),
    );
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
          return rectangle(id, at, wide, high, found[1] !== undefined);
        }
        case "circle": {
          const found = /^(\S+)\s+d\s*(.+?)(?:\s+x\s*(\d+)\s+around\s+(\S+))?$/.exec(rest);
          if (found === null) return undefined;
          const [diameter, count] = [length(found[2]!), Number(found[3] ?? 1)];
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
    if (!NAME.test(id) || id.startsWith("axis"))
      throw new Error(`${id} is no name for an outline. Use letters and digits`);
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
    const all = [...objects(sketch.entities), ...objects(sketch.constraints)];
    if (!isChange && all.some(({ entityId }) => entityId === id || after(id, entityId) !== null))
      throw new Error(`the sketch already has ${id}`);
    if (!isChange) return withOutline(sketch, id, outline);
    const { entities, others, namesakes } = partsOf(sketch, id);
    if (entities.length === 0) {
      const names = objects(sketch.entities).map((one) =>
        String(one.entityId).replace(/\.(\d+|middle)$/, ""),
      );
      throw new Error(`the sketch has no outline ${id}. It has ${[...new Set(names)].join(", ")}`);
    }
    // A size that somebody else gave it would pull the new drawing back.
    const sizes = others.flatMap((one) => {
      const { expression } = inputsOf(one.parameters).get("length") ?? {};
      return typeof expression === "string" ? [`${String(one.entityId)} = ${expression}`] : [];
    });
    if (others.length > 0)
      throw new Error(
        `${id} is held by constraints that no step drew${sizes.length === 0 ? "" : `, with the sizes ${sizes.join(", ")}. Set one of those: set ${String(sketch.featureId)} ${sizes[0]!.split(" ")[0]} 12`}`,
      );
    if (namesakes.length > 0)
      throw new Error(
        `${namesakes.map(({ entityId }) => String(entityId)).join(", ")} is called like ${id} but holds something else, so use edits for this sketch`,
      );
    if (readOutline(sketch, id, lengths) === null)
      throw new Error(`${id} is not as a step draws it, so use edits for this sketch`);
    return withOutline(sketch, id, outline);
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
    const WAYS = ["new", "add", "cut", "back", "both", "through"];
    const said = words(rest).filter((word) => WAYS.includes(word));
    const ways = new Set(said);
    const depth = words(rest)
      .filter((word) => !WAYS.includes(word))
      .join(" ");
    const against = [
      ["new", "add", "cut"],
      ["back", "both"],
    ].find((some) => said.filter((word) => some.includes(word)).length > 1);
    if (against !== undefined || ways.size < said.length)
      throw new Error(`${id} can only be one of ${(against ?? said).join(", ")}`);
    if (ways.has("through") && !ways.has("cut"))
      throw new Error(`${id} can only go through something with cut. Give it a depth`);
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
    const zero = plain(0);
    /** Something else than an axis can go by that name. */
    const isTaken = (name: string) =>
      Object.values(calledIn(sketch, name)).some((all) => all.length > 0);
    let line = `axis${axis}`;
    for (let at = 2; isTaken(line) && !isAxis(sketch, line, axis); at++) line = `axis${axis}${at}`;
    if (!isTaken(line)) {
      const end = axis === "X" ? { x: plain(10), y: zero } : { x: zero, y: plain(10) };
      write({
        ...sketch,
        entities: [...objects(sketch.entities), segment(line, { x: zero, y: zero }, end, true)],
        constraints: [...objects(sketch.constraints), ...axisConstraints(line, axis)],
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
    const all = [...features.values()];
    const isCalled = (one: JsonObject, some: string) =>
      one.featureType === "assignVariable" && inputsOf(one.parameters).get("name")?.value === some;
    const [old, ...more] = all.filter((one) => isCalled(one, name));
    if (more.length > 0)
      throw new Error(
        `several features set #${name}. Say which: set ${String(old?.featureId)} lengthValue ${value}`,
      );
    if (old !== undefined) return setSize(String(old.featureId), "lengthValue", value);
    // Match the last visible definition, as in lengthsBefore. An unqualified
    // set_variable can reach a hidden row in a different studio.
    const visibleTable = (key: string) =>
      draft?.variableTables.findLast(
        (one) => one.variableStudioReference && one.variables.some((row) => row.name === key),
      );
    const table = visibleTable(name);
    if (table || lengths.has(name)) {
      const id = table && changeableStudioOf(table);
      const studio = draft?.variableStudios.find((one) => one.elementId === id);
      const row = studio?.variables.find((one) => one.name === name);
      if (!studio || !row) throw new Error(`#${name} is read-only in this part`);
      // Only suggest references to earlier rows that mean the same thing in both scopes.
      const earlier = new Map<string, number>();
      const references = new Set(
        Array.from(value.matchAll(VARIABLE_REFERENCE), (match) => match[1]),
      );
      for (const other of studio.variables) {
        if (other.name === name) break;
        if (!references.has(other.name)) continue;
        const metres = lengths.get(other.name);
        if (
          metres !== undefined &&
          visibleTable(other.name) === table &&
          !all.some((one) => isCalled(one, other.name))
        )
          earlier.set(other.name, metres);
      }
      const formula = Result.try(() => readFormula(value, earlier));
      const units =
        row.type === "LENGTH"
          ? "Include a length unit on bare lengths, for example 0.5 in. Reference only earlier rows in this studio"
          : row.type === "ANGLE"
            ? "Include an angle unit, for example 45 deg"
            : row.type === "NUMBER"
              ? "Use a unitless number"
              : "Use the units required by this row";
      const advice =
        row.type === "LENGTH" && Result.isSuccess(formula)
          ? JSON.stringify({
              action: "set_variable",
              table: studio.elementId,
              name,
              expression: formula.success.text,
            } satisfies CadEdit)
          : `set_variable with table "${studio.elementId}". ${units}`;
      throw new Error(
        `#${name} is in Variable Studio ${JSON.stringify(studio.name)}. Use ${advice}`,
      );
    }
    const formula = length(value);
    // Behind what it uses itself, and ahead of everything that may use it, also of what was there before.
    const used = [...formula.text.matchAll(/#(\w+)/g)].map(([, one]) =>
      all.findLastIndex((feature) => isCalled(feature, one!)),
    );
    const earliest = Math.max(0, ...used.map((at) => at + 1));
    const others = all.findIndex(({ featureType }) => featureType !== "assignVariable");
    // It can have been deleted, and what used it is still there.
    const uses = new RegExp(`"expression":"[^"]*#${name}\\b`);
    const user = all.findIndex((one) =>
      uses.test(JSON.stringify([one.parameters, one.constraints])),
    );
    const latest = user === -1 ? all.length : user;
    if (latest < earliest)
      throw new Error(
        `#${name} uses something that comes after ${String(all[latest]?.featureId)}, which uses #${name}`,
      );
    add(
      featureOf(`var_${name}`, "assignVariable", `#${name}`, [
        choice("mode", "VariableMode", "ASSIGNED"),
        choice("variableType", "VariableType", "LENGTH"),
        text("name", name),
        size("lengthValue", formula),
      ]),
      Math.min(latest, Math.max(others === -1 ? all.length : others, earliest)),
    );
  };
  /** Sizes of extrusions, fillets and chamfers that turn into something else below 0. */
  const POSITIVE = ["depth", "radius", "width"];
  /**
   * At the end of a call that set a variable: what is drawn and checked was for the variables as they were then. An outline that is on
   * the other side of the origin now, or turned around, is drawn anew, since its constraints alone would lead to
   * another shape.
   */
  const settle = () => {
    if (!hasNewLengths) return;
    const isOfThisCall = new Set(
      edits.flatMap((one) =>
        one.action === "add"
          ? [String(one.feature.featureId)]
          : one.action === "replace"
            ? [one.featureId]
            : [],
      ),
    );
    const sizesOf = (feature: JsonObject, there: ReadonlyMap<string, number>) =>
      new Map(
        [...inputsOf(feature.parameters)].flatMap(([key, { expression }]) => {
          if (!POSITIVE.includes(key) || typeof expression !== "string") return [];
          const read = Result.try(() => readFormula(expression, there).mm);
          return Result.isSuccess(read) ? [[key, read.success] as const] : [];
        }),
      );
    /** Whether it could not be drawn before this call either, which is not for this call to mend. */
    const wasBroken = (id: string, outline: string) => {
      const at = before.findIndex((one) => one.featureId === id);
      const sketch = before[at];
      if (sketch === undefined) return false;
      const old = readOutline(sketch, outline, lengthsOf(before.slice(0, at)));
      return old !== null && Result.isFailure(Result.try(() => outlineAs(outline, old)));
    };
    for (const feature of features.values()) {
      const id = String(feature.featureId);
      if (["extrude", "fillet", "chamfer"].includes(String(feature.featureType))) {
        const at = before.findIndex((one) => one.featureId === id);
        const old = at === -1 ? null : sizesOf(before[at]!, lengthsOf(before.slice(0, at)));
        for (const [key, mm] of sizesOf(feature, lengthsOf(listBefore(id))))
          if (mm <= 0 && (old?.get(key) ?? 1) > 0) throw new Error(`${id} has no ${key}`);
      }
      if (feature.featureType !== "newSketch") continue;
      const there = lengthsOf(listBefore(id));
      let sketch = feature;
      for (const outline of outlinesIn(feature)) {
        const drawn = readOutline(sketch, outline, there);
        if (drawn === null) continue;
        const drawing = Result.try(() => outlineAs(outline, drawn));
        if (Result.isFailure(drawing)) {
          if (wasBroken(id, outline)) continue;
          throw drawing.failure;
        }
        const now = drawing.success;
        const isStale =
          isOfThisCall.has(id) &&
          !Equal.equals(
            partsOf(sketch, outline).entities,
            now.entities as ReadonlyArray<JsonObject>,
          );
        if (isStale || isTurned(sketch, outline, now)) sketch = withOutline(sketch, outline, now);
      }
      if (sketch !== feature) write(sketch);
    }
  };
  const setSize = (id: string, which: string, value: string) => {
    const feature = existing(id);
    const counts = new Map<string, number>();
    lengths = scope(listBefore(id), counts);
    const formula = length(value);
    const withSize = (holder: JsonObject, key: string) => {
      const declared = holder === feature ? quantityType(feature, key) : dimensionType(holder);
      let found = false;
      const parameters = objects(holder.parameters).map((one) => {
        if (one.parameterId !== key || typeof one.expression !== "string") return one;
        const kind = one.isInteger === true ? "isInteger" : declared;
        // Only infer units from the old value for inputs with no known declaration.
        if (
          kind !== "isLength" &&
          (kind || quantityOf(one.expression, lengths, counts)?.power !== 1)
        ) {
          const hint = kind ? inputHints[kind] : "the correct units for this input";
          throw new Error(
            `${id}.${which} is now ${JSON.stringify(one.expression)}. Steps set only lengths. Use edits with action update and ${hint}`,
          );
        }
        found = true;
        return { ...one, expression: formula.text };
      });
      return found ? { ...holder, parameters } : null;
    };
    const own = withSize(feature, which);
    if (own !== null) {
      if (POSITIVE.includes(which) && formula.mm <= 0)
        throw new Error(`${which} has to be more than 0`);
      write(own);
      if (feature.featureType !== "assignVariable") return;
      const name = String(inputsOf(feature.parameters).get("name")?.value);
      const now = lengthsOf([...listBefore(id), own]).get(name);
      if (now === undefined || Math.abs(now / METERS - formula.mm) > 1e-6)
        throw new Error(`#${name} is no length that somebody typed, so it cannot be set`);
      return;
    }
    const constraints = objects(feature.constraints);
    const [, outline = "", called = ""] = /^(.+)\.(\w+)$/.exec(which) ?? [];
    const { entities } = partsOf(feature, outline);
    const known =
      entities.length === 0 ? null : readOutline(feature, outline, lengths, { which, formula });
    if (known !== null) {
      const now = resized(known, called, formula);
      if (now === null)
        throw new Error(
          `${outline} has no ${called} that can be set by itself. ${drawAnew(id, outline)}`,
        );
      return write(withOutline(feature, outline, outlineAs(outline, now)));
    }
    const at = constraints.findIndex(({ entityId }) => entityId === which);
    const constraint = constraints[at];
    const held =
      constraint &&
      withSize(constraint, constraint.constraintType === "ANGLE" ? "angle" : "length");
    if (held) {
      if (entities.length > 0 && OWN.test(called))
        throw new Error(`${outline} is not as a step draws it, so use edits for this sketch`);
      if (formula.mm < 0) throw new Error(`${which} is a size, which is never less than 0`);
      return write({ ...feature, constraints: constraints.with(at, held) });
    }
    if (entities.length > 0)
      throw new Error(`${outline} is not as a step draws it, so use edits for this sketch`);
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
    const isRaw = /^\s*raw\s/.test(lines[at]!);
    const line = (isRaw ? lines[at]! : lines[at]!.replace(/(^|\s)\/\/.*$/, "")).trimEnd();
    if (line.trim() === "") continue;
    try {
      lengths = scope([...features.values()]);
      if (/^\s/.test(line) && sketchId !== null) {
        lengths = scope(listBefore(sketchId));
        write(drawIn(existing(sketchId), closeUp(line.trim()), isChange));
        continue;
      }
      sketchId = null;
      const step = line.trim();
      const people = NAMED.exec(step)?.[1];
      const short = step.replace(NAMED, "");
      const variable = /^#([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(step);
      if (variable !== null) {
        setVariable(variable[1]!, variable[2]!);
        continue;
      }
      const [kind = "", id = "", ...rest] = words(short);
      const named = people ?? id;
      const isNew = ["sketch", "extrude", "revolve", "fillet", "chamfer"].includes(kind);
      if (isNew && !NAME.test(id))
        throw new Error(`"${id}" is no name for a step. Use letters and digits`);
      if (people !== undefined && !isNew && kind !== "name" && kind !== "raw")
        throw new Error(`${kind} takes no name in quotes`);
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
        rest.length <= 4 &&
        ["new", "add", "cut", undefined].includes(rest[3])
      ) {
        revolve(id, rest[0]!, rest[2]!, rest[3] ?? "new", named);
      } else if ((kind === "fillet" || kind === "chamfer") && rest.length >= 2) {
        const amount = length(rest.slice(0, -1).join(" "));
        if (amount.mm <= 0) throw new Error(`${id} has no size`);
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
      } else if (kind === "delete" && id) {
        const target = step.slice(kind.length).trim();
        const explicit = /^part\s+/.test(target);
        const matches = explicit
          ? []
          : features.has(target)
            ? [target]
            : [...features].flatMap(([key, feature]) =>
                typeof feature.name === "string" &&
                shownName({ ...feature, name: feature.name }) === target
                  ? [key]
                  : [],
              );
        if (matches.length > 1)
          throw new Error("several features have that name. Use a feature id");
        const featureId = matches[0];
        if (featureId) {
          noteLengths(existing(featureId));
          features.delete(featureId);
          edits.push({ action: "delete", featureId });
        } else {
          if (!before.length && !features.size)
            throw new Error(`there is no step ${target} or part to delete`);
          edits.push({ action: "deletePart", part: target.replace(/^part\s+/, "") });
        }
      } else if (kind === "set" && rest.length >= 2) {
        setSize(id, rest[0]!, rest.slice(1).join(" "));
      } else if (kind === "name") {
        const [, name, color] =
          /^name\s+\S+(?:\s+"([^"]+)")?(?:\s+(#[\da-f]{6}))?$/i.exec(step) ?? [];
        if (name === undefined && color === undefined)
          throw new Error(
            'write name plate "Side plate", with a color such as #336699 behind it or not',
          );
        existing(id);
        edits.push({
          action: "set_part",
          featureId: id,
          ...(name !== undefined && { name }),
          ...(color !== undefined && { color }),
        });
      } else throw new Error(`"${step.slice(0, 80)}" is not understood`);
    } catch (error) {
      return Result.fail(
        `Step ${start + 1}: ${error instanceof Error ? error.message : String(error)}.`,
      );
    }
  }
  if (edits.length === 0) return Result.fail("There are no steps.");
  const settled = Result.try(settle);
  return Result.isSuccess(settled)
    ? Result.succeed(edits)
    : Result.fail(
        `With the lengths set here, ${settled.failure instanceof Error ? settled.failure.message : "something cannot be drawn"}.`,
      );
};
