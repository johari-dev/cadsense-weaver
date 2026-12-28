import { expect, it } from "vite-plus/test";

import { fillAndCut, volumeOf } from "../src/builtins/faceEdit.ts";
import { imagesOf } from "../src/geometry/Model.ts";
import { ShapeSet, subShapes } from "../src/geometry/occt.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import {
  amount,
  choice,
  circle,
  curve,
  feature,
  flag,
  from,
  line,
  made,
  packed,
  regionsOf,
  written,
} from "./featureJson.ts";

/**
 * Who made the faces of a plate with rounded corners, once its top is pushed up.
 *
 * Way this goes wrong: where a rounded corner's halves are merged across its seam, what the join did
 * is asked too late, so every face counts as made by the push and a pick of it finds the whole part.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const extrude = (
  id: string,
  operation: string,
  depth: string,
  pick = regionsOf(`${id}_sketch`),
  reverse = false,
) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    pick,
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", reverse),
    amount("depth", depth),
    flag("defaultScope", true),
  ]);
const corners = [
  [0, 0],
  [40, 0],
  [40, 20],
  [0, 20],
] as const;

type Corners = readonly (readonly [number, number])[];
/** A plate with some upright edges rounded, and its top pushed up into it, or as a part of its own. */
const pushed = (rounded: Corners, operation: "ADD" | "NEW") =>
  runtime.partStudio().rebuild({
    features: [
      feature(
        "Plate_sketch",
        "newSketch",
        [written("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')],
        {
          btType: "BTMSketch-151",
          entities: corners.map(([x, y], i) => {
            const [toX, toY] = corners[(i + 1) % 4]!;
            return line(`l${i}`, [x, y], [toX, toY]);
          }),
          constraints: [],
        },
      ),
      extrude("Plate", "NEW", "10 mm"),
      feature("Round", "fillet", [
        written(
          "entities",
          ...rounded.map(
            ([x, y]) =>
              `qContainsPoint(qCreatedBy(makeId("Plate"), EntityType.EDGE), vector(${x}, ${y}, 5) * millimeter)`,
          ),
        ),
        amount("radius", "4 mm"),
        flag("tangentPropagation", true),
      ]),
      extrude(
        "Push",
        operation,
        "3 mm",
        written("entities", 'qCapEntity(makeId("Plate"), CapType.END, EntityType.FACE)'),
      ),
    ],
  });

it("keeps every face its maker when a plate with rounded corners is pushed", () => {
  for (const rounded of [corners.slice(0, 1), corners.slice(2, 3), corners]) {
    const { features, geometry } = pushed(rounded, "ADD");
    expect(features.map(({ status }) => status)).toEqual(["OK", "OK", "OK", "OK"]);
    const makers = [...geometry!.entities.values()]
      .filter(({ type, bodyType }) => type === "FACE" && bodyType === "SOLID")
      .map(({ createdBy }) => createdBy.join("."));
    // The bottom and four sides, the corners, and the new top.
    expect(makers.toSorted()).toEqual([
      ...Array.from({ length: 5 }, () => "Plate"),
      "Push",
      ...rounded.map(() => "Round"),
    ]);
  }
});

it("knows what became of both parts, as moved faces and face patterns ask", () => {
  const { oc, geometry } = pushed(corners, "NEW");
  const solids = [...geometry!.entities.values()].filter(
    ({ type, bodyType }) => type === "BODY" && bodyType === "SOLID",
  );
  const [plate, push] = solids.map(({ shape }) => shape);
  for (const [one, other] of [
    [plate!, push!],
    [push!, plate!],
  ] as const) {
    const made = fillAndCut(oc!, one, [other], [])!;
    const there = new ShapeSet<true>(oc!);
    for (const face of subShapes(oc!, made.shape, "FACE")) there.set(face, true);
    for (const shape of [one, other]) {
      const became = subShapes(oc!, shape, "FACE").map((face) => imagesOf(made.history, face));
      // Only the flat side between the two is gone.
      expect(became.filter((faces) => faces.length === 0)).toHaveLength(1);
      expect(became.flat().every((face) => there.has(face))).toBe(true);
    }
  }
});

it("finds each joined bore when a pair of plates grows both ways from one sketch", () => {
  const plates = [-20, 20].map((x, i) => {
    const points = corners.map(([u, v]) => [x + u / 2 - 10, v - 10] as [number, number]);
    return [
      ...points.map((p, j) => line(`side${i}_${j}`, p, points[(j + 1) % 4]!)),
      circle(`bore${i}`, [x, 0], 4),
    ];
  });
  const sketch = feature(
    "Pair",
    "newSketch",
    [written("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')],
    {
      btType: "BTMSketch-151",
      entities: plates.flat(),
      constraints: [],
    },
  );
  const pair = [
    sketch,
    extrude("Up", "NEW", "6 mm", regionsOf("Pair", true)),
    extrude("Down", "ADD", "2 mm", regionsOf("Pair", true), true),
  ];
  const studio = runtime.partStudio();
  const run = studio.rebuild({ features: pair });
  expect(run.features.map(({ status }) => status)).toEqual(["OK", "OK", "OK"]);
  const bore = (i: number) =>
    packed(
      made("MERGE", "FACE", "Down/boolean/opBoolean", {
        derivedFrom: ["Up", "Down"].map((id) =>
          made("SWEPT_FACE", "FACE", `${id}/opExtrude`, from(curve("Pair", `bore${i}`))),
        ),
      }),
    );
  // Both halves of the right bore must stay on the right, and likewise on the left.
  for (const [i, x] of [-20, 20].entries()) {
    const picked = run.find(3, bore(i));
    expect(picked).toHaveLength(1);
    for (const z of [-1, 5]) {
      const onWall = `qContainsPoint(qEverything(EntityType.FACE), vector(${x}, 4, ${z}) * millimeter)`;
      expect(run.find(3, onWall)).toEqual(picked);
    }
  }

  // The centre of the original hole lies on its axis. It must stay empty
  // when the bore grows, without a plug or a second solid inside the plate.
  const wider = studio.rebuild({
    features: [
      ...pair,
      feature("Clearance", "moveFace", [
        choice("moveFaceType", "MoveFaceType", "OFFSET"),
        written("moveFaces", bore(0), bore(1)),
        amount("offsetDistance", "1 mm"),
        flag("oppositeDirection", true),
      ]),
    ],
  });
  expect(wider.features.at(-1)?.status, wider.features.at(-1)?.fault?.message).toBe("OK");
  const solids = [...wider.geometry!.entities.values()].filter(
    (e) => e.type === "BODY" && e.bodyType === "SOLID",
  );
  expect(solids).toHaveLength(2);
  for (const solid of solids)
    expect(volumeOf(wider.oc!, solid.shape) * 1e9).toBeCloseTo((400 - Math.PI * 25) * 8, 5);
  for (const [i, x] of [-20, 20].entries()) {
    const wall = wider.find(4, bore(i));
    expect(wall).toHaveLength(1);
    expect(
      wider.find(
        4,
        `qContainsPoint(qEverything(EntityType.FACE), vector(${x}, 5, 3) * millimeter)`,
      ),
    ).toEqual(wall);
  }
});
