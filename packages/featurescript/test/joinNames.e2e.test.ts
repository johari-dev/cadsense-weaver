import { expect, it } from "vite-plus/test";

import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, feature, flag, line, regionsOf, written } from "./featureJson.ts";

/**
 * Who made the faces of a plate with rounded corners, once its top is pushed up.
 *
 * Way this goes wrong: where a rounded corner's halves are merged across its seam, what the join did
 * is asked too late, so every face counts as made by the push and a pick of it finds the whole part.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const extrude = (id: string, operation: string, depth: string, pick = regionsOf(`${id}_sketch`)) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    pick,
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", false),
    amount("depth", depth),
    flag("defaultScope", true),
  ]);
const corners = [
  [0, 0],
  [40, 0],
  [40, 20],
  [0, 20],
] as const;

it("keeps every face its maker when a plate with rounded corners is pushed", () => {
  for (const rounded of [corners.slice(0, 1), corners.slice(2, 3), corners]) {
    const { features, geometry } = runtime.partStudio().rebuild({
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
          "ADD",
          "3 mm",
          written("entities", 'qCapEntity(makeId("Plate"), CapType.END, EntityType.FACE)'),
        ),
      ],
    });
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
