import {
  type CadModelHeader,
  type CadNamedFace,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { makeBuilder } from "./buildDraft.ts";
import { namesInOnshape } from "./namesInOnshape.ts";
import { measureModel, shapeDifference } from "./shapeDifference.ts";

// Failures these guard against: a face gets the name of another one in nearly the same place, a face that has
// no name gets one, and a hole by such a name leaves the face when the part changes.

const decodeFeatures = Schema.decodeUnknownSync(Schema.Array(OnshapeFeature));
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuild = (features: ReadonlyArray<unknown>) =>
  makeBuilder(runtime, { onFeature: () => {}, onDrawing: () => {} }).build({
    draft: "test",
    features: decodeFeatures(features),
    variables: [],
    references: [],
    mayFail: [],
    looks: [],
  });
const build = (features: ReadonlyArray<unknown>) => {
  const built = rebuild(features);
  if (built.stop !== null || built.model === null) throw new Error(JSON.stringify(built.stop));
  return { model: built.model, namedFaces: built.namedFaces };
};

const query = (parameterId: string, text: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${text};` }],
});
const choice = (parameterId: string, enumName: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
/** A plate of its own, in meters, on this plane. */
const plate = (
  id: string,
  [width, height]: readonly [number, number],
  depth: string,
  on = TOP,
  operation = "NEW",
  [left, front]: readonly [number, number] = [0, 0],
) => {
  const corners = [
    [left, front],
    [left + width, front],
    [left + width, front + height],
    [left, front + height],
  ] as const;
  return [
    {
      btType: "BTMSketch-151",
      featureId: `${id}Sketch`,
      featureType: "newSketch",
      name: `${id} sketch`,
      suppressed: false,
      parameters: [query("sketchPlane", on)],
      constraints: [],
      entities: corners.map(([x, y], index) => {
        const [toX, toY] = corners[(index + 1) % 4]!;
        const length = Math.hypot(toX - x, toY - y);
        return {
          btType: "BTMSketchCurveSegment-155",
          entityId: `side${index}`,
          startPointId: `side${index}.start`,
          endPointId: `side${index}.end`,
          startParam: 0,
          endParam: length,
          isConstruction: false,
          geometry: {
            btType: "BTCurveGeometryLine-117",
            pntX: x,
            pntY: y,
            dirX: (toX - x) / length,
            dirY: (toY - y) / length,
          },
        };
      }),
    },
    {
      btType: "BTMFeature-134",
      featureId: id,
      featureType: "extrude",
      name: id,
      suppressed: false,
      parameters: [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", operation),
        query("entities", `qSketchRegion(makeId("${id}Sketch"), false)`),
        choice("endBound", "BoundingType", "BLIND"),
        { btType: "BTMParameterBoolean-144", parameterId: "oppositeDirection", value: false },
        { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: depth },
        { btType: "BTMParameterBoolean-144", parameterId: "defaultScope", value: true },
      ],
    },
  ];
};

/** The same file with these ids for its faces, and where they are looking, by the new id. */
const asOnshape = (model: Uint8Array) => {
  const length = new DataView(model.buffer, model.byteOffset).getUint32(4, true);
  const header = JSON.parse(
    new TextDecoder().decode(model.subarray(8, 8 + length)),
  ) as CadModelHeader;
  const parts = header.parts.map((part) => ({
    ...part,
    faceIds: part.faceIds.map((id) => `J${id}`),
  }));
  const text = new TextEncoder().encode(JSON.stringify({ ...header, parts }));
  const padded = Math.ceil(text.length / 4) * 4;
  const file = new Uint8Array(8 + padded + model.length - 8 - length).fill(0x20, 8, 8 + padded);
  file.set(model.subarray(0, 4));
  new DataView(file.buffer).setUint32(4, padded, true);
  file.set(text, 8);
  file.set(model.subarray(8 + length), 8 + padded);
  return file;
};
const names = (features: ReadonlyArray<unknown>, onshape = features) => {
  const { model, namedFaces } = build(features);
  return { namedFaces, found: namesInOnshape(model, asOnshape(build(onshape).model), namedFaces) };
};
/** What it should find when every name has a twin. */
const all = (namedFaces: ReadonlyArray<CadNamedFace>) =>
  namedFaces.map((name) => ({ ...name, faceId: `J${name.faceId}` }));

it("finds the start and the end of the bracket's base, and names nothing else", () => {
  const { namedFaces, found } = names(recorded.features);
  expect(found).toHaveLength(2);
  expect(found).toEqual(all(namedFaces));
});

it("gives no name to a face that another one is close to", () => {
  const below = plate("Below", [0.06, 0.04], "6 mm");
  const end = 'qCapEntity(makeId("Below"), CapType.END, EntityType.FACE)';
  const stacked = [...below, ...plate("Above", [0.06, 0.04], "6 mm", end)];
  const outer = [
    ["Below", "START"],
    ["Above", "END"],
  ];
  const ends = (found: ReadonlyArray<CadNamedFace>) =>
    found.map(({ face }) => /"(\w+)"\), CapType\.(\w+)/.exec(face)?.slice(1));
  const { namedFaces, found } = names(stacked);
  expect(namedFaces).toHaveLength(4);
  expect(ends(found)).toEqual(outer);

  // Two meshes cannot tell these apart, and there the upper one starts where the lower one ends here.
  const apart = (depth: string, offset: string) => [
    ...plate("Below", [0.06, 0.04], depth),
    {
      btType: "BTMFeature-134",
      featureId: "Up",
      featureType: "cPlane",
      name: "Up",
      suppressed: false,
      parameters: [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        query("entities", TOP),
        { btType: "BTMParameterQuantity-147", parameterId: "offset", expression: offset },
        { btType: "BTMParameterBoolean-144", parameterId: "oppositeDirection", value: false },
      ],
    },
    ...plate("Above", [0.06, 0.04], "6 mm", 'qCreatedBy(makeId("Up"), EntityType.FACE)'),
  ];
  const [here, there] = [apart("6 mm", "6.05 mm"), apart("5.95 mm", "6 mm")];
  expect(shapeDifference(build(here).model, asOnshape(build(there).model))).toBeNull();
  expect(ends(names(here, there).found)).toEqual(outer);

  // The two sides of a thin sheet, once it is wide, and two parts in the same place.
  expect(names(plate("Sheet", [0.9, 0.6], "0.5 mm")).found).toEqual([]);
  const twice = [...below, ...plate("Again", [0.06, 0.04], "6 mm")];
  expect(names(twice).found).toEqual([]);
});

it("keeps a hole on its face when the plate changes, and stops once that face is in pieces", () => {
  const recordedAs = (name: string, id: string, change: object, parameters: Array<object>) => {
    const feature = recorded.features.find((one) => one.name === name)!;
    const changed = new Set(parameters.map((one) => "parameterId" in one && one.parameterId));
    const kept = feature.parameters.filter(({ parameterId }) => !changed.has(parameterId));
    return { ...feature, ...change, featureId: id, name: id, parameters: [...kept, ...parameters] };
  };
  const { entities = [] } = recorded.features.find(({ name }) => name === "Bore point")!;
  const point = recordedAs(
    "Bore point",
    "Spot",
    { entities: [{ ...entities[0], x: 0.05, y: 0.03 }] },
    [query("sketchPlane", 'qCapEntity(makeId("Plate"), CapType.END, EntityType.FACE)')],
  );
  const hole = recordedAs("Bore", "Hole", {}, [
    query("locations", 'qBodyType(qCreatedBy(makeId("Spot"), EntityType.VERTEX), BodyType.POINT)'),
    query("scope", 'qBodyType(qCreatedBy(makeId("Plate"), EntityType.BODY), BodyType.SOLID)'),
  ]);
  const of = (depth: string) => plate("Plate", [0.06, 0.04], depth);
  /** The middle of the hole's wall, in millimeters. */
  const wall = (features: ReadonlyArray<unknown>) =>
    measureModel(build(features).model, true).flatMap(({ faces, faceFeatureIds }) =>
      faces.flatMap(({ middle }, index) =>
        faceFeatureIds?.[index]?.includes(OnshapeFeatureId.make("Hole"))
          ? [middle.map((meters) => Math.round(meters * 1e5) / 100)]
          : [],
      ),
    );
  expect(wall([...of("6 mm"), point, hole])).toEqual([[50, 30, 3]]);
  // It goes up with the face, and through all of the plate.
  expect(wall([...of("9 mm"), point, hole])).toEqual([[50, 30, 4.5]]);

  const slot = (width: number) =>
    plate("Slot", [0.004, width], "20 mm", TOP, "REMOVE", [0.02, -0.01]);
  expect(wall([...of("6 mm"), ...slot(0.02), point, hole])).toEqual([[50, 30, 3]]);
  // Right across, and there are two of it. Without its plate there is none.
  expect(rebuild([...of("6 mm"), ...slot(0.06), point, hole]).stop?.featureId).toBe("Spot");
  const [outline, made] = of("6 mm");
  const without = [outline, { ...made, suppressed: true }, point, hole];
  expect(rebuild(without).stop?.featureId).toBe("Spot");
});
