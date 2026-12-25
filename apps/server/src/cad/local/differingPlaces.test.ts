import { assert, it } from "@effect/vitest";
import { type CadShapePlace, OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";

import { writeModelFile } from "../models/writeModelFile.ts";
import { makeBuilder } from "./buildDraft.ts";
import { differingPlaces } from "./differingPlaces.ts";
import { shapeDifference } from "./shapeDifference.ts";

// Failures these guard against: a difference that is not found, or said to be at another place, of
// another size or the other way round; one hole that counts as many, or two as one; a whole face marked
// because a corner of it changed; a part that is gone, new, moved or split in two; the right parts among them.

const decodeFeatures = Schema.decodeUnknownSync(Schema.Array(OnshapeFeature));
type Point = readonly [x: number, y: number];

const query = (parameterId: string, queryString: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${queryString};` }],
});
const choice = (parameterId: string, enumName: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
const size = (parameterId: string, millimeters: number) => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression: `${millimeters} mm`,
});
const line = (entityId: string, [fromX, fromY]: Point, [toX, toY]: Point) => {
  const length = Math.hypot(toX - fromX, toY - fromY);
  return {
    btType: "BTMSketchCurveSegment-155",
    entityId,
    startPointId: `${entityId}.start`,
    endPointId: `${entityId}.end`,
    startParam: 0,
    endParam: length / 1000,
    geometry: {
      btType: "BTCurveGeometryLine-117",
      pntX: fromX / 1000,
      pntY: fromY / 1000,
      dirX: (toX - fromX) / length,
      dirY: (toY - fromY) / length,
    },
  };
};
const box = (name: string, [left, low]: Point, [right, high]: Point) => {
  const corners: ReadonlyArray<Point> = [
    [left, low],
    [right, low],
    [right, high],
    [left, high],
  ];
  return corners.map((from, at) => line(`${name}${at}`, from, corners[(at + 1) % 4]!));
};
const circle = (entityId: string, [x, y]: Point, diameter: number) => ({
  btType: "BTMSketchCurve-4",
  entityId,
  centerId: `${entityId}.center`,
  geometry: {
    btType: "BTCurveGeometryCircle-115",
    radius: diameter / 2000,
    xCenter: x / 1000,
    yCenter: y / 1000,
    xDir: 1,
    yDir: 0,
    clockwise: false,
  },
});
/** A sketch on the ground, and the extrude of all of it. */
const extruded = (
  name: string,
  entities: ReadonlyArray<object>,
  depth: number,
  operation: "NEW" | "ADD" | "REMOVE" = "NEW",
) => [
  {
    btType: "BTMSketch-151",
    featureId: `${name}Sketch`,
    featureType: "newSketch",
    name: `${name} sketch`,
    parameters: [query("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')],
    entities,
    constraints: [],
  },
  {
    btType: "BTMFeature-134",
    featureId: name,
    featureType: "extrude",
    name,
    parameters: [
      choice("bodyType", "ExtendedToolBodyType", "SOLID"),
      choice("operationType", "NewBodyOperationType", operation),
      query("entities", `qSketchRegion(id + "${name}Sketch", false)`),
      choice("endBound", "BoundingType", "BLIND"),
      size("depth", depth),
      { btType: "BTMParameterBoolean-144", parameterId: "defaultScope", value: true },
    ],
  },
];
const rounded = (of: string, radius: number) => ({
  btType: "BTMFeature-134",
  featureId: "corners",
  featureType: "fillet",
  name: "Corners",
  parameters: [
    query(
      "entities",
      `qParallelEdges(qCreatedBy(makeId("${of}"), EntityType.EDGE), vector(0, 0, 1))`,
    ),
    size("radius", radius),
  ],
});

let builder: Promise<ReturnType<typeof makeBuilder>> | undefined;
const shapeOf = async (...features: ReadonlyArray<object>) => {
  const build = await (builder ??= FeatureScriptRuntime.withGeometry().then((runtime) =>
    makeBuilder(runtime, { onFeature: () => undefined, onDrawing: () => undefined }),
  ));
  const { model, stop } = build({
    draft: "test",
    features: decodeFeatures(features),
    references: [],
    variables: [],
    mayFail: [],
  });
  assert.isNull(stop, JSON.stringify(stop));
  return model!;
};
const placesOf = (local: Uint8Array | null, onshape: Uint8Array | null) =>
  differingPlaces(local, onshape)!.places;

const PLATE = extruded("plate", box("side", [-60, -40], [60, 40]), 6);
const inMillimeters = ({ min, max }: CadShapePlace) => ({
  middle: min.map((low, axis) => Math.round((low + max[axis]!) * 500)),
  size: min.map((low, axis) => Math.round((max[axis]! - low) * 1000)),
});

it("names the corners that a plate has lost to bores nobody meant to be there", async () => {
  const plate = [
    ...PLATE,
    rounded("plate", 8),
    ...extruded("bore", [circle("c", [0, 0], 28.6)], 6, "REMOVE"),
  ];
  // Where each rounding begins and ends, as Onshape took the outline's own points for hole points.
  const ends = [-1, 1].flatMap((x) =>
    [-1, 1].flatMap((y): ReadonlyArray<Point> => [
      [x * 60, y * 32],
      [x * 52, y * 40],
    ]),
  );
  // One sketch cannot have circles that cross each other and still be all inside.
  const cuts = ends.flatMap((at, index) =>
    extruded(`seat${index}`, [circle("c", at, 28.6)], 6, "REMOVE"),
  );
  const [here, onshape] = [await shapeOf(...plate), await shapeOf(...plate, ...cuts)];
  assert.isNull(differingPlaces(here, here));

  const { places, placeCount, parts } = placesOf(here, onshape);
  assert.strictEqual(placeCount, 4);
  assert.deepEqual(parts, { here: 1, onshape: 1 });
  const corners = places.map((place) => {
    const { middle, size: around } = inMillimeters(place);
    assert.strictEqual(place.material, "less");
    assert.deepEqual(around, [22, 22, 6]);
    // The bores' own walls, and neither the plate's top nor its sides, which only end sooner.
    assert.strictEqual(place.faceIds.length, 2);
    assert.isTrue(place.featureIds.some((id) => id.startsWith("seat")));
    return middle.map(Math.sign).join();
  });
  assert.sameMembers(corners, ["-1,-1,1", "-1,1,1", "1,-1,1", "1,1,1"]);

  // The other way round, Onshape has what is not here.
  const back = placesOf(onshape, here);
  assert.strictEqual(back.placeCount, 4);
  for (const { material } of back.places) assert.strictEqual(material, "more");
});

it("says how far a hole is off, and where it was", async () => {
  const withHole = (at: Point, diameter: number) =>
    shapeOf(...PLATE, ...extruded("hole", [circle("c", at, diameter)], 6, "REMOVE"));
  const here = await withHole([20, 10], 10);
  const wider = placesOf(here, await withHole([20, 10], 11));
  assert.strictEqual(wider.placeCount, 1);
  const [place] = wider.places;
  assert.deepEqual(inMillimeters(place!), { middle: [20, 10, 3], size: [11, 11, 6] });
  assert.closeTo(place!.off, 0.0005, 0.0001);
  assert.strictEqual(place!.material, "less");
  assert.deepEqual(place!.featureIds.map(String), ["hole"]);

  // Two places, one filled and one drilled.
  const moved = placesOf(here, await withHole([-40, 10], 10));
  assert.strictEqual(moved.placeCount, 2);
  const byX = moved.places.toSorted((one, other) => one.min[0] - other.min[0]);
  assert.deepEqual(
    byX.map(({ material }) => material),
    ["less", "more"],
  );
  assert.deepEqual(
    byX.map((one) => inMillimeters(one).middle[0]),
    [-40, 20],
  );
});

it("finds a hole in the middle of a face, also in a thin sheet", async () => {
  for (const [thickness, diameter] of [
    [0.3, 10],
    [6, 30],
  ] as const) {
    const sheet = extruded("sheet", box("side", [-60, -40], [60, 40]), thickness);
    const here = await shapeOf(...sheet);
    const hole = extruded("hole", [circle("c", [0, 0], diameter)], thickness, "REMOVE");
    const { places, placeCount } = placesOf(here, await shapeOf(...sheet, ...hole));
    assert.strictEqual(placeCount, 1);
    const { middle, size: around } = inMillimeters(places[0]!);
    assert.deepEqual(middle.slice(0, 2), [0, 0]);
    for (const wide of around.slice(0, 2)) assert.closeTo(wide, diameter, 1);
    // What is farthest from Onshape's surface is the middle of what was cut away.
    assert.closeTo(places[0]!.off * 1000, diameter / 2, 1);
    assert.strictEqual(places[0]!.material, "less");
  }
});

it("finds a small hole in a large thin sheet, also beside a larger one", async () => {
  const sheet = extruded("sheet", box("side", [-500, -250], [500, 250]), 0.3);
  const cut = (name: string, x: number, diameter: number) =>
    extruded(name, [circle("c", [x, 0], diameter)], 0.3, "REMOVE");
  const here = await shapeOf(...sheet);
  const small = cut("small", 0, 3);
  for (const others of [[], cut("large", 100, 20)]) {
    const { places, placeCount } = placesOf(here, await shapeOf(...sheet, ...others, ...small));
    assert.strictEqual(placeCount, others.length === 0 ? 1 : 2);
    const place = places.at(-1)!;
    assert.deepEqual(inMillimeters(place).middle.slice(0, 2), [0, 0]);
    assert.closeTo((place.max[0] - place.min[0]) * 1000, 3, 0.2);
    assert.closeTo(place.off * 1000, 1.5, 0.3);
    assert.strictEqual(place.material, "less");
    assert.deepEqual(place.featureIds.map(String), ["small"]);
  }
});

/** The same file, whose first part is said to be a surface and no solid. */
const skinOf = (model: Uint8Array) => {
  const bytes = Buffer.from(model);
  const start = 8 + bytes.readUInt32LE(4);
  const header = bytes.subarray(8, start).toString().trimEnd();
  const hollow = header.replace('"isSolid":true', '"isSolid":false');
  assert.notStrictEqual(hollow, header);
  const padded = hollow.padEnd(Math.ceil(hollow.length / 4) * 4);
  const lead = Buffer.from(bytes.subarray(0, 8));
  lead.writeUInt32LE(padded.length, 4);
  return Buffer.concat([lead, Buffer.from(padded), bytes.subarray(start)]);
};

it("names the whole part when only what is in it differs, whatever edges it has", async () => {
  const block = (name: string) => extruded(name, box(name, [30, 0], [40, 10]), 10);
  for (const [other, middle, size_] of [
    [PLATE, [0, 0, 3], [120, 80, 6]],
    [extruded("rod", [circle("c", [0, 0], 30)], 50), [0, 0, 25], [30, 30, 50]],
  ] as const) {
    const solid = await shapeOf(...other, ...(other === PLATE ? [] : block("beside")));
    const { places, placeCount } = placesOf(solid, skinOf(solid));
    assert.strictEqual(placeCount, 1);
    assert.deepEqual(inMillimeters(places[0]!), { middle: [...middle], size: [...size_] });
    assert.strictEqual(places[0]!.material, "other");
  }
});

it("does not call it another shape when only the lines on a flat side are others", () => {
  /** A block whose upper side is one face, or two beside each other. */
  const block = (cuts: ReadonlyArray<number>) => {
    const [deep, high] = [0.02, 0.01];
    const along = [0, ...cuts, 0.05];
    type Corner = readonly [number, number, number];
    const top = along.slice(1).map((to, index): ReadonlyArray<Corner> => {
      const from = along[index]!;
      return [
        [from, 0, high],
        [to, 0, high],
        [to, deep, high],
        [from, deep, high],
      ];
    });
    const [low, up] = [0, high].map((z): ReadonlyArray<Corner> => [
      [0, 0, z],
      [0.05, 0, z],
      [0.05, deep, z],
      [0, deep, z],
    ]) as [ReadonlyArray<Corner>, ReadonlyArray<Corner>];
    const sides = [0, 1, 2, 3].map((at) => {
      const next = (at + 1) % 4;
      return [low[at]!, low[next]!, up[next]!, up[at]!];
    });
    const normals: ReadonlyArray<Corner> = [
      ...top.map((): Corner => [0, 0, 1]),
      [0, 0, -1],
      [0, -1, 0],
      [1, 0, 0],
      [0, 1, 0],
      [-1, 0, 0],
    ];
    const faces = [...top, low.toReversed(), ...sides];
    const edges = faces.flatMap((face) => face.map((from, at) => [from, face[(at + 1) % 4]!]));
    const body = {
      id: "block",
      name: "Block",
      faces: faces.map((_, face) => ({ id: `F${face}`, color: [255, 255, 255, 255] as const })),
      positions: faces.flat(2),
      normals: faces.flatMap((face, at) => face.flatMap(() => normals[at]!)),
      faceVertexEnds: faces.map((_, at) => (at + 1) * 4),
      indices: faces.flatMap((_, at) => [0, 1, 2, 0, 2, 3].map((corner) => at * 4 + corner)),
      faceEnds: faces.map((_, at) => (at + 1) * 6),
    };
    const lines = {
      ids: edges.map((_, edge) => `E${edge}`),
      points: edges.flat(2),
      ends: edges.map((_, edge) => (edge + 1) * 2),
    };
    const details = { partColors: {}, solidParts: { block: true }, faceFeatureIds: {} };
    return writeModelFile([body], new Map([["block", lines]]), details);
  };
  const [whole, split] = [block([]), block([0.03])];
  assert.isString(shapeDifference(split, whole));
  assert.isNull(differingPlaces(split, whole));
  assert.isNull(differingPlaces(whole, split));
});

it("finds what became of several parts, and leaves the others out", async () => {
  const block = (name: string, x: number, depth = 10) =>
    extruded(name, box(name, [x, 0], [x + 10, 10]), depth);
  const here = await shapeOf(...block("a", 0), ...block("b", 30), ...block("c", 60));
  const only = (check: ReturnType<typeof placesOf>) => {
    assert.strictEqual(check.placeCount, 1, JSON.stringify(check.places));
    return { ...check.places[0]!, ...inMillimeters(check.places[0]!), parts: check.parts };
  };

  const gone = only(placesOf(here, await shapeOf(...block("a", 0), ...block("c", 60))));
  assert.deepEqual(gone.parts, { here: 3, onshape: 2 });
  assert.deepEqual([gone.material, gone.middle, gone.faceIds.length], ["less", [35, 5, 5], 0]);

  const added = only(placesOf(await shapeOf(...block("a", 0), ...block("c", 60)), here));
  assert.deepEqual([added.material, added.middle, added.faceIds.length], ["more", [35, 5, 5], 6]);

  const taller = only(
    placesOf(here, await shapeOf(...block("a", 0), ...block("b", 30, 12), ...block("c", 60))),
  );
  assert.deepEqual(
    [taller.material, taller.middle, taller.size],
    ["more", [35, 5, 11], [10, 10, 2]],
  );

  // A slot right through makes two parts of one.
  const slot = extruded("slot", box("slot", [33, -5], [35, 15]), 10, "REMOVE");
  const split = only(
    placesOf(here, await shapeOf(...block("a", 0), ...block("b", 30), ...block("c", 60), ...slot)),
  );
  assert.deepEqual(split.parts, { here: 3, onshape: 4 });
  assert.deepEqual([split.material, split.middle, split.size], ["less", [34, 5, 5], [2, 10, 10]]);

  assert.strictEqual(placesOf(here, null).placeCount, 3);
  assert.strictEqual(placesOf(null, here).placeCount, 3);
});
