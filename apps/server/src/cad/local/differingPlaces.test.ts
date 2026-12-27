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
  /** The feature whose part it goes to, when not to every one. */
  scope?: string,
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
      {
        btType: "BTMParameterBoolean-144",
        parameterId: "defaultScope",
        value: scope === undefined,
      },
      ...(scope === undefined
        ? []
        : [query("booleanScope", `qCreatedBy(makeId("${scope}"), EntityType.BODY)`)]),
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
  const { build } = await (builder ??= FeatureScriptRuntime.withGeometry().then((runtime) =>
    makeBuilder(runtime, { onFeature: () => undefined, onDrawing: () => undefined }),
  ));
  const { model, stop } = build({
    draft: "test",
    features: decodeFeatures(features),
    references: [],
    variables: [],
    looks: [],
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

it("tells an ordinary hole as one place, with its feature", async () => {
  const hole = extruded("hole", [circle("c", [0, 0], 6)], 6, "REMOVE");
  const { places, placeCount } = placesOf(
    await shapeOf(...PLATE),
    await shapeOf(...PLATE, ...hole),
  );
  assert.strictEqual(placeCount, 1);
  const [place] = places;
  assert.deepEqual(inMillimeters(place!), { middle: [0, 0, 3], size: [6, 6, 6] });
  assert.closeTo(place!.off * 1000, 3, 0.2);
  assert.strictEqual(place!.material, "less");
  assert.deepEqual(place!.featureIds.map(String), ["hole"]);
  assert.strictEqual(place!.faceIds.length, 1);
});

it("tells a wider bore for itself, also around something else that is new", async () => {
  const sheet = extruded("sheet", box("side", [-60, -40], [60, 40]), 0.3);
  const bore = (diameter: number) =>
    extruded("bore", [circle("c", [0, 0], diameter)], 0.3, "REMOVE");
  const pin = extruded("pin", [circle("p", [0, 0], 5)], 0.3);
  const here = await shapeOf(...sheet, ...bore(20));
  for (const [others, count] of [
    [[], 1],
    [pin, 2],
  ] as const) {
    const { places, placeCount } = placesOf(here, await shapeOf(...sheet, ...bore(21), ...others));
    assert.strictEqual(placeCount, count);
    const [ring] = places;
    assert.strictEqual(ring!.material, "less");
    assert.isBelow(ring!.off, 0.0006);
    assert.strictEqual(ring!.faceIds.length, 1);
    assert.deepEqual(ring!.featureIds.map(String), ["bore"]);
    assert.deepEqual(inMillimeters(ring!).size.slice(0, 2), [21, 21]);
    if (count === 2) assert.strictEqual(places[1]!.material, "more");
  }
});

it("tells less from more where a part stayed in two, by what is there and not by the inner sides", async () => {
  const left = extruded("left", box("l", [-60, -40], [0, 40]), 6);
  const slot = extruded("slot", box("s", [-2, -2], [2, 2]), 6, "REMOVE", "left");
  // They touch, or are in each other for 2 mm.
  for (const from of [0, -2]) {
    const right = (operation: "NEW" | "ADD") =>
      extruded("right", box("r", [from, -40], [60, 40]), 6, operation);
    const [one, two] = [
      await shapeOf(...left, ...right("ADD")),
      await shapeOf(...left, ...right("NEW")),
    ];
    for (const { places } of [placesOf(one, two), placesOf(two, one)])
      assert.deepEqual(new Set(places.map(({ material }) => material)), new Set(["other"]));
    // The slot goes through both, or only through the left one.
    const [through, half] = [
      await shapeOf(...left, ...right("ADD"), ...slot),
      await shapeOf(...left, ...right("NEW"), ...slot),
    ];
    for (const [check, material] of [
      [placesOf(through, half), "more"],
      [placesOf(half, through), "less"],
    ] as const) {
      const materials = new Set(check.places.map((place) => place.material));
      assert.isTrue(materials.has(material), [...materials].join());
      assert.isFalse(materials.has(material === "more" ? "less" : "more"));
    }
  }
});

it("tells a small cut from the inner sides around it, however much larger those are", async () => {
  const left = extruded("left", box("l", [-60, -40], [0, 40]), 6);
  const right = (operation: "NEW" | "ADD") =>
    extruded("right", box("r", [0, -40], [60, 40]), 6, operation);
  const slot = (y: number, wide: number) =>
    extruded(
      "slot",
      box("s", [-wide / 2, y - wide / 2], [wide / 2, y + wide / 2]),
      6,
      "REMOVE",
      "left",
    );
  const materialsOf = (one: Uint8Array, other: Uint8Array) =>
    placesOf(one, other).places.map(({ material }) => material);
  const [through, half] = [
    await shapeOf(...left, ...right("ADD"), ...slot(10, 3)),
    await shapeOf(...left, ...right("NEW"), ...slot(10, 3)),
  ];
  assert.deepEqual(materialsOf(through, half), ["more"]);
  assert.deepEqual(materialsOf(half, through), ["less"]);
  const [whole, notched] = [
    await shapeOf(...left, ...right("ADD")),
    await shapeOf(...left, ...right("NEW"), ...slot(0, 1)),
  ];
  assert.deepEqual(materialsOf(whole, notched), ["less"]);
  assert.deepEqual(materialsOf(notched, whole), ["more"]);
});

it("measures a notch in a corner, and leaves out the side that it only shortens", async () => {
  const strip = extruded("strip", box("side", [0, 0], [1000, 50]), 0.3);
  const here = await shapeOf(...strip);
  for (const [long, deep] of [
    [60, 1],
    [3, 1],
  ] as const) {
    const notch = extruded("notch", box("n", [-5, -5], [long, deep]), 0.3, "REMOVE");
    const { places, placeCount } = placesOf(here, await shapeOf(...strip, ...notch));
    assert.strictEqual(placeCount, 1);
    const { min, max, featureIds, material } = places[0]!;
    assert.closeTo((max[0] - min[0]) * 1000, long, 0.5);
    assert.closeTo((max[1] - min[1]) * 1000, deep, 0.5);
    assert.strictEqual(material, "less");
    assert.notInclude(featureIds.map(String), "strip");
  }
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

it("finds small cuts in a large thin sheet, whatever their outline and place", async () => {
  const sheet = extruded("sheet", box("side", [-500, -250], [500, 250]), 0.3);
  const here = await shapeOf(...sheet);
  const hole = (name: string, x: number, diameter: number) =>
    extruded(name, [circle("c", [x, 0], diameter)], 0.3, "REMOVE");
  /** Four millimeters each way, whose middle is still sheet. */
  const corners: ReadonlyArray<Point> = [
    [0, 0],
    [4, 0],
    [4, 1.33],
    [1.33, 1.33],
    [1.33, 4],
    [0, 4],
  ];
  const outline = corners.map((from, at) => line(`l${at}`, from, corners[(at + 1) % 6]!));
  for (const [cut, expected] of [
    [hole("small", 0, 3), [[0, 0, 3, 1.5]]],
    [hole("off", 102, 5), [[102, 0, 5, 2.5]]],
    [
      [...hole("large", 100, 20), ...hole("small", 0, 3)],
      [
        [100, 0, 20, 10],
        [0, 0, 3, 1.5],
      ],
    ],
    [extruded("bent", outline, 0.3, "REMOVE"), [[2, 2, 4, 0.67]]],
  ] as const) {
    const onshape = await shapeOf(...sheet, ...cut);
    for (const [check, material] of [
      [placesOf(here, onshape), "less"],
      [placesOf(onshape, here), "more"],
    ] as const) {
      assert.strictEqual(check.placeCount, expected.length);
      for (const [at, [x, y, wide, deep]] of expected.entries()) {
        const { min, max, off, featureIds, ...place } = check.places[at]!;
        assert.strictEqual(place.material, material);
        assert.closeTo((min[0] + max[0]) * 500, x, 0.2);
        assert.closeTo((min[1] + max[1]) * 500, y, 0.2);
        for (const axis of [0, 1] as const)
          assert.closeTo((max[axis] - min[axis]) * 1000, wide, 0.5);
        assert.closeTo(off * 1000, deep, 0.4);
        assert.strictEqual(featureIds.length, 1);
      }
    }
  }
  // Closer together than what counts as one place on so large a sheet, and with sheet between them.
  const two = placesOf(here, await shapeOf(...sheet, ...hole("a", -3, 2), ...hole("b", 3, 2)));
  assert.isAtLeast(two.placeCount, 1);
  for (const { material } of two.places) assert.strictEqual(material, "less");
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

type Corner = readonly [x: number, y: number, z: number];
interface Sheet {
  /** Where its lower left corner is, in meters like all here. */
  readonly at?: Corner;
  readonly long: number;
  readonly deep: number;
  readonly high: number;
  /** Lines across its upper side, which only divide it into faces. */
  readonly seams?: ReadonlyArray<number>;
  /** A square hole through it: its middle, and how wide it is. */
  readonly hole?: readonly [x: number, y: number, wide: number];
  readonly isSolid?: boolean;
}
/** Boxes as Onshape could draw them, whatever faces they are divided into. */
const drawn = (sheets: ReadonlyArray<Sheet>) => {
  const bodies = sheets.map(({ at = [0, 0, 0], long, deep, high, seams = [], hole }, index) => {
    const [x, y, wide] = hole ?? [0, 0, 0];
    const sides = hole ? ([x - wide / 2, x + wide / 2] as const) : [];
    const [columns, rows] = [
      [0, ...seams, ...sides, long].toSorted((a, b) => a - b),
      [0, ...(hole ? [y - wide / 2, y + wide / 2] : []), deep],
    ];
    const isHole = (column: number, row: number) =>
      hole !== undefined &&
      Math.abs((columns[column]! + columns[column + 1]!) / 2 - x) < wide / 2 &&
      Math.abs((rows[row]! + rows[row + 1]!) / 2 - y) < wide / 2;
    const cells = columns
      .slice(1)
      .flatMap((_, column) => rows.slice(1).map((_row, row) => [column, row] as const))
      .filter(([column, row]) => !isHole(column, row));
    const flat = (z: number, cellsOf: typeof cells) =>
      cellsOf.map(([column, row]): ReadonlyArray<Corner> => {
        const [left, right] = [columns[column]!, columns[column + 1]!];
        const [front, back] = [rows[row]!, rows[row + 1]!];
        const quad: ReadonlyArray<Corner> = [
          [left, front, z],
          [right, front, z],
          [right, back, z],
          [left, back, z],
        ];
        return z === 0 ? quad.toReversed() : quad;
      });
    const wall = (points: ReadonlyArray<readonly [number, number]>) =>
      points.slice(1).map((to, step): ReadonlyArray<Corner> => {
        const from = points[step]!;
        return [
          [...from, 0],
          [...to, 0],
          [...to, high],
          [...from, high],
        ];
      });
    const seamOf = (column: number) => seams.filter((seam) => seam <= columns[column]!).length;
    const [upward, downward]: ReadonlyArray<Corner> = [
      [0, 0, 1],
      [0, 0, -1],
    ];
    const faces: Array<readonly [normal: Corner, quads: ReadonlyArray<ReadonlyArray<Corner>>]> = [
      ...[...seams, 0].map(
        (_, face) =>
          [
            upward!,
            flat(
              high,
              cells.filter(([column]) => seamOf(column) === face),
            ),
          ] as const,
      ),
      [downward!, flat(0, cells)],
      [[0, -1, 0], wall(columns.map((value) => [value, 0] as const))],
      [[1, 0, 0], wall(rows.map((value) => [long, value] as const))],
      [[0, 1, 0], wall(columns.toReversed().map((value) => [value, deep] as const))],
      [[-1, 0, 0], wall(rows.toReversed().map((value) => [0, value] as const))],
    ];
    if (hole) {
      const [left, right, front, back] = [x - wide / 2, x + wide / 2, y - wide / 2, y + wide / 2];
      faces.push(
        [
          [0, 1, 0],
          wall([
            [right, front],
            [left, front],
          ]),
        ],
        [
          [1, 0, 0],
          wall([
            [left, front],
            [left, back],
          ]),
        ],
        [
          [0, -1, 0],
          wall([
            [left, back],
            [right, back],
          ]),
        ],
        [
          [-1, 0, 0],
          wall([
            [right, back],
            [right, front],
          ]),
        ],
      );
    }
    const place = (corner: Corner) => corner.map((value, axis) => value + at[axis]!);
    // A side that only one of its face's quads has is on an edge.
    const edges = faces.flatMap(([, quads]) => {
      const keyOf = (from: Corner, to: Corner) =>
        [from, to]
          .map((point) => point.join())
          .toSorted()
          .join(" ");
      const all = quads.flatMap((quad) =>
        quad.map((from, corner) => [from, quad[(corner + 1) % 4]!] as const),
      );
      const counts = Map.groupBy(all, ([from, to]) => keyOf(from, to));
      return all.filter(([from, to]) => counts.get(keyOf(from, to))!.length === 1);
    });
    const id = `sheet ${index}`;
    let [vertices, corners] = [0, 0];
    return {
      body: {
        id,
        name: id,
        faces: faces.map((_, face) => ({
          id: `${index} F${face}`,
          color: [255, 255, 255, 255] as const,
        })),
        positions: faces.flatMap(([, quads]) => quads.flat().flatMap(place)),
        normals: faces.flatMap(([normal, quads]) => quads.flat().flatMap(() => normal)),
        faceVertexEnds: faces.map(([, quads]) => (vertices += quads.length * 4)),
        indices: faces
          .flatMap(([, quads]) => quads)
          .flatMap((_, quad) => [0, 1, 2, 0, 2, 3].map((corner) => quad * 4 + corner)),
        faceEnds: faces.map(([, quads]) => (corners += quads.length * 6)),
      },
      lines: {
        ids: edges.map((_, edge) => `E${edge}`),
        points: edges.flatMap((edge) => edge.flatMap(place)),
        ends: edges.map((_, edge) => (edge + 1) * 2),
      },
    };
  });
  const solidParts = Object.fromEntries(
    sheets.map(({ isSolid = true }, index) => [`sheet ${index}`, isSolid]),
  );
  return writeModelFile(
    bodies.map(({ body }) => body),
    new Map(bodies.map(({ body, lines }) => [body.id, lines])),
    { partColors: {}, solidParts, faceFeatureIds: {} },
  );
};

it("does not call it another shape when only the lines on a flat side are others", () => {
  const block = { long: 0.05, deep: 0.02, high: 0.01 };
  const [whole, split] = [drawn([block]), drawn([{ ...block, seams: [0.03] }])];
  assert.isString(shapeDifference(split, whole));
  assert.isNull(differingPlaces(split, whole));
  assert.isNull(differingPlaces(whole, split));
});

it("finds a hole beside such a line, or on it", () => {
  const sheet = { long: 1, deep: 0.5, high: 0.0003 };
  const whole = drawn([sheet]);
  for (const seam of [0.505, 0.502, 0.5]) {
    const cut = drawn([{ ...sheet, seams: [seam], hole: [0.5, 0.25, 0.003] }]);
    for (const [check, material] of [
      [placesOf(whole, cut), "less"],
      [placesOf(cut, whole), "more"],
    ] as const) {
      assert.strictEqual(check.placeCount, 1);
      const [place] = check.places;
      assert.deepEqual(inMillimeters(place!).middle.slice(0, 2), [500, 250]);
      for (const axis of [0, 1] as const)
        assert.closeTo((place!.max[axis] - place!.min[axis]) * 1000, 3, 0.5);
      assert.strictEqual(place!.material, material);
    }
  }
});

it("notices when another one of two parts is the solid one", () => {
  const cubes = (solid: number) =>
    drawn(
      [0, 1].map((index) => ({
        at: [index * 0.03, 0, 0],
        long: 0.01,
        deep: 0.01,
        high: 0.01,
        isSolid: index === solid,
      })),
    );
  const { places, placeCount } = placesOf(cubes(0), cubes(1));
  assert.strictEqual(placeCount, 2);
  assert.sameDeepMembers(
    places.map((place) => inMillimeters(place).middle),
    [
      [5, 5, 5],
      [35, 5, 5],
    ],
  );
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
