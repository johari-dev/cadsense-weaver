import { type CadModelHeader, type CadNamedFace, OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { makeBuilder } from "./buildDraft.ts";
import { namesInOnshape } from "./namesInOnshape.ts";

// Failures these guard against: the top of a thin sheet gets the name of its bottom, a face gets the name of
// another one in the same place, and a face that has no name gets one.

const decodeFeatures = Schema.decodeUnknownSync(Schema.Array(OnshapeFeature));
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuild = (features: ReadonlyArray<unknown>) =>
  makeBuilder(runtime, { onFeature: () => {}, onDrawing: () => {} })({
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

it("tells the top of a wide thin sheet from its bottom", () => {
  // Within the tolerance for faces of this size, both are in the same place.
  const { namedFaces, found } = names(plate("Sheet", [0.9, 0.6], "0.5 mm"));
  expect(found).toHaveLength(2);
  expect(found).toEqual(all(namedFaces));
});

it("gives no name to a face that another one lies on", () => {
  const below = plate("Below", [0.06, 0.04], "6 mm");
  const end = 'qCapEntity(makeId("Below"), CapType.END, EntityType.FACE)';
  const stacked = [...below, ...plate("Above", [0.06, 0.04], "6 mm", end)];
  const { namedFaces, found } = names(stacked);
  expect(namedFaces).toHaveLength(4);
  // Only the outer two are alone where they are.
  expect(found.map(({ face }) => /"(\w+)"\), CapType\.(\w+)/.exec(face)?.slice(1))).toEqual([
    ["Below", "START"],
    ["Above", "END"],
  ]);
  // Two parts in the same place are the same to everybody.
  const twice = [...below, ...plate("Again", [0.06, 0.04], "6 mm")];
  expect(names(twice).found).toEqual([]);
});

it("names no face of Onshape's that is another one", () => {
  const { found } = names(
    plate("Plate", [0.06, 0.04], "6 mm"),
    plate("Plate", [0.06, 0.04], "6.05 mm"),
  );
  // The bottom is where it was. The top is closer than two meshes can tell, but not on that plane.
  expect(found.map(({ face }) => face)).toEqual([expect.stringContaining("CapType.START")]);
});

it("keeps a point on its face when the plate changes, and stops once that face is in pieces", () => {
  const [, made] = plate("Plate", [0.06, 0.04], "6 mm");
  const end = 'qCapEntity(makeId("Plate"), CapType.END, EntityType.FACE)';
  const [sketch] = plate("Spot", [0.002, 0.002], "1 mm", end, "ADD", [0.05, 0.03]);
  const [outline] = plate("Plate", [0.06, 0.04], "6 mm");
  const [, thicker] = plate("Plate", [0.06, 0.04], "9 mm");
  expect(rebuild([outline, made, sketch]).stop).toBeNull();
  expect(rebuild([outline, thicker, sketch]).stop).toBeNull();
  // A slot right across, before the point.
  const slot = (width: number) =>
    plate("Slot", [0.004, width], "20 mm", TOP, "REMOVE", [0.02, -0.01]);
  expect(rebuild([outline, made, ...slot(0.02), sketch]).stop).toBeNull();
  expect(rebuild([outline, made, ...slot(0.06), sketch]).stop).toMatchObject({
    featureId: "SpotSketch",
    message: expect.any(String),
  });
  // Without its plate it has nothing to stand on.
  expect(rebuild([outline, { ...made, suppressed: true }, sketch]).stop).toMatchObject({
    featureId: "SpotSketch",
  });
});
