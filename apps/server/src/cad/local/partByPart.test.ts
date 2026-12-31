import { type CadModelHeader, OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";
import * as engine from "@t3tools/featurescript";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { joinParts, readShapeFile } from "../models/joinParts.ts";
import { withPartDetails } from "../models/partLooks.ts";
import { needsPlacement, previewBodies } from "./previewBodies.ts";
import { withoutBodies } from "./removedBodies.ts";
import { shapeDifference } from "./shapeDifference.ts";
import { knownParts } from "./partByPart.ts";
import { makeBuilder } from "./buildDraft.ts";
import { keepOriginal } from "./keepOriginal.ts";

// Failures these guard against: a part that the change reaches, or may reach through a feature that was left
// out, stays as it was without a word; what is here otherwise than in Onshape, or stands on that, is shown as
// new; an untouched part is replaced or called doubtful; a new one lies beside the old, or lost its name and
// color; a deleted one stays, an added one is missing; a change is compared with the last one.

const decodeFeatures = Schema.decodeUnknownSync(Schema.Array(OnshapeFeature));
const runtime = await FeatureScriptRuntime.withGeometry();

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
const flag = (parameterId: string, value: boolean) => ({
  btType: "BTMParameterBoolean-144",
  parameterId,
  value,
});
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const bodyOf = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.BODY)`;

/** A round disc of 10 mm at `x`, or a cut of that shape, through all or through one part. */
const disc = (
  id: string,
  x: number,
  depth: string,
  {
    on = TOP,
    cuts,
    radius = 5,
  }: { on?: string; cuts?: "all" | (string & {}); radius?: number } = {},
) => [
  {
    btType: "BTMSketch-151",
    featureId: `${id}Sketch`,
    featureType: "newSketch",
    name: `${id} sketch`,
    suppressed: false,
    parameters: [query("sketchPlane", on)],
    constraints: [],
    entities: [
      {
        btType: "BTMSketchCurve-4",
        entityId: "round",
        isConstruction: false,
        geometry: {
          btType: "BTCurveGeometryCircle-115",
          radius: radius / 1000,
          xCenter: x / 1000,
          yCenter: 0,
          xDir: 1,
          yDir: 0,
        },
      },
    ],
  },
  {
    btType: "BTMFeature-134",
    featureId: id,
    featureType: "extrude",
    name: id,
    suppressed: false,
    parameters: [
      choice("bodyType", "ExtendedToolBodyType", "SOLID"),
      choice("operationType", "NewBodyOperationType", cuts === undefined ? "NEW" : "REMOVE"),
      query("entities", `qSketchRegion(makeId("${id}Sketch"), false)`),
      choice("endBound", "BoundingType", "BLIND"),
      { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: depth },
      flag("defaultScope", cuts === "all"),
      ...(cuts === undefined || cuts === "all" ? [] : [query("booleanScope", bodyOf(cuts))]),
    ],
  },
];
/** Someone else's feature, which only Onshape can build. */
const custom = (feature: object) => ({ ...feature, namespace: "d0123::e4567" });

const builder = () => makeBuilder(runtime, { onFeature: () => {}, onDrawing: () => {} });
const given = (features: ReadonlyArray<object>) => ({
  draft: "test",
  features: decodeFeatures(features),
  variables: [],
  references: [],
  mayFail: [],
  looks: [],
});

/** The file as Onshape would have it: with its own ids, and a color for each part. */
const COLOR = [10, 20, 30, 255] as const;
const asOnshape = (features: ReadonlyArray<object>) => {
  const { model, stop } = builder().build(given(features));
  if (model === null || stop !== null) throw new Error(JSON.stringify(stop));
  const from = readShapeFile(model);
  return joinParts(
    from.header.parts.map((part) => ({
      from,
      part: { ...part, partId: `J${part.name}`, name: `Part ${part.name}`, color: [...COLOR] },
    })),
  )!;
};
const sizeOf = ({ meshes }: CadModelHeader, mesh: number) => {
  const { min, max } = meshes[mesh]!.bounds;
  return Math.round((max[2]! - min[2]!) * 1e6) / 1000;
};

// A and B are what they are here. Onshape cuts a hole into C with a feature that nobody here can build.
const hole = disc("Hole", 60, "3 mm", { cuts: "C", radius: 2 });
const original = [...disc("A", 0, "10 mm"), ...disc("B", 30, "20 mm"), ...disc("C", 60, "30 mm")];
const here = [...original, hole[0]!, custom(hole[1]!)];
const onshape = asOnshape([...original, ...hole]);
const changed = (id: string, depth: string, features: ReadonlyArray<object> = here) => {
  const next = disc(id, { A: 0, B: 30, C: 60 }[id] ?? 0, depth)[1]!;
  return features.map((one) => ("featureId" in one && one.featureId === id ? next : one));
};

// Resolve the circle on the edited solid, never the prepared base or a prior request.
// An edge on a body withheld from the drawing must not supply a connector.
it("only supplies requested centers on the bodies drawn from this edit", () => {
  const worker = builder();
  const end = (id: string) => `qCapEntity(makeId("${id}"), CapType.END, EntityType.EDGE)`;
  const base = { ...given(here), onshape, mateQueries: [end("A"), end("C")] };
  const prepared = worker.prepare("test", base);
  const edit = given(changed("A", "12 mm", changed("C", "35 mm")));
  const first = worker.buildPartly(edit, base, prepared);
  expect(first?.baseCenters).toMatchObject([{ query: end("A"), partId: "JA", at: [0, 0, 0.01] }]);
  expect(first?.centers).toMatchObject([
    { query: end("A"), partId: first?.made[0]?.partId, at: [0, 0, 0.012] },
  ]);
  const without = worker.buildPartly(edit, { ...given(here), onshape });
  expect(without?.centers).toBeUndefined();
  expect(without?.baseCenters).toBeUndefined();
});

// A restored comparison has no engine history. Only the unedited inputs
// may carry the speculative studio into another chat.
it("warms the first partial edit before the shape arrives, even with a saved comparison", () => {
  const base = { ...given(here), onshape };
  const saved = builder().prepare("old", base);
  const edit = given(changed("B", "14 mm"));
  const cold = builder().buildPartly(edit, base, saved);
  expect(cold?.made).toHaveLength(1);
  for (const inputs of [
    given(here),
    { ...given(here), variables: [{ name: "extra", value: "1" }] },
  ]) {
    const ran: string[] = [];
    const worker = makeBuilder(runtime, { onFeature: (id) => ran.push(id), onDrawing: () => {} });
    worker.prime(inputs);
    expect(ran).toContain("A");
    ran.length = 0;
    const warm = worker.buildPartly(edit, base, saved);
    expect(warm?.file).toEqual(cold?.file);
    expect(ran.includes("A")).toBe(inputs.variables.length > 0);
    expect(ran).toContain("B");
    ran.length = 0;
    worker.buildPartly({ ...edit, draft: "another" }, base, saved);
    expect(ran).toContain("A");
  }
});

it("yields a replacement to an edit after A and keeps exactly the finished prefix", () => {
  const base = { ...given(here), onshape };
  const saved = builder().prepare("test", base);
  const ran: string[] = [];
  const worker = makeBuilder(runtime, { onFeature: (id) => ran.push(id), onDrawing: () => {} });
  worker.prime(base, saved, () => !ran.includes("A"));
  expect(ran).toEqual(["ASketch", "A"]);
  ran.length = 0;
  const edit = given(changed("B", "14 mm"));
  const warm = worker.buildPartly(edit, base, saved);
  expect(ran[0]).toBe("BSketch");
  expect(warm?.made).toHaveLength(1);
  expect(warm?.file).toEqual(builder().buildPartly(edit, base, saved)?.file);
});

// A new edit may arrive before the first comparison has reached the mesh.
// A strict check runs in another studio, leaving the partial prefix usable.
it("resumes an interrupted cold comparison at the next feature", () => {
  const base = { ...given(here), onshape };
  const ran: string[] = [];
  const worker = makeBuilder(runtime, { onFeature: (id) => ran.push(id), onDrawing: () => {} });
  const judge = keepOriginal(worker.prepare);
  const stopped = judge("test", base, undefined, false, () => !ran.includes("A"));
  expect(stopped.judged).toBeNull();
  expect(ran).toEqual(["ASketch", "A"]);
  worker.build(given(here));
  ran.length = 0;
  const next = judge("test", base, undefined, false);
  expect(next.usedOriginal).toBe(false);
  expect(ran[0]).toBe("BSketch");
  expect(next.judged?.known).toEqual(builder().prepare("test", base).known);
  expect(judge("test", base, undefined, false).usedOriginal).toBe(true);
});

// Preparing a different tab in the same thread must not evict the edited studio.
it("keeps the open part's incremental state while preparing another assembly tab", () => {
  const ran: string[] = [];
  const worker = makeBuilder(runtime, { onFeature: (id) => ran.push(id), onDrawing: () => {} });
  const base = { ...given(here), onshape };
  const prepared = worker.prepare("test", base);
  const edit = given(changed("B", "14 mm"));
  const first = worker.buildPartly(edit, base, prepared);
  expect(first?.made).toHaveLength(1);
  const other = disc("D", 20, "5 mm");
  worker.prepare("test", { ...given(other), onshape: asOnshape(other) }, true);
  ran.length = 0;
  const again = worker.buildPartly(edit, base, prepared);
  expect(ran).toEqual([]);
  expect(again?.file).toEqual(first?.file);
});

const shown = (
  now: ReadonlyArray<object>,
  {
    before = here,
    of = onshape,
    on = builder(),
  }: {
    readonly before?: ReadonlyArray<object>;
    readonly of?: Uint8Array;
    readonly on?: ReturnType<typeof builder>;
  } = {},
) => {
  const partly = on.buildPartly(given(now), { ...given(before), onshape: of });
  if (partly === null) return null;
  const parts = partly.file === null ? [] : readShapeFile(partly.file).header.parts;
  const { header } = partly.file === null ? { header: null } : readShapeFile(partly.file);
  return {
    parts: Object.fromEntries(
      parts.map((part) => [
        `${partly.made.some(({ partId }) => partId === part.partId) ? "new " : ""}${part.name}`,
        sizeOf(header!, part.mesh),
      ]),
    ),
    count: parts.length,
    colors: new Set(parts.map(({ color }) => color.join())),
    missesParts: partly.missesParts,
    doubtful: partly.doubtful.map(({ name }) => name),
    missing: partly.features.flatMap(({ featureId, status }) =>
      status === "NOT_BUILT" ? [featureId as string] : [],
    ),
  };
};

it("puts a part that changed in the place of the old one, and leaves the others as Onshape has them", () => {
  expect(shown(here)).toEqual({
    parts: { "Part A": 10, "Part B": 20, "Part C": 30 },
    count: 3,
    colors: new Set([COLOR.join()]),
    missesParts: false,
    doubtful: [],
    missing: ["Hole"],
  });
  expect(shown(changed("A", "12 mm"))).toEqual({
    parts: { "new Part A": 12, "Part B": 20, "Part C": 30 },
    count: 3,
    colors: new Set([COLOR.join()]),
    missesParts: false,
    doubtful: [],
    missing: ["Hole"],
  });
});

// The front and back plates grew together. A failed later bore must not
// restore the short front neighbour. A lost creator cannot reuse either size.
it("names an incomplete plate after a size change, including after an independent deletion", () => {
  const plates = (front: string, back: string, hole: string) => [
    ...disc("FrontPlate", 0, front),
    ...disc("Back", 30, back),
    ...disc("Tool", 60, "4 mm"),
    ...disc("Bore", 0, hole, { cuts: "FrontPlate", radius: 2 }),
  ];
  const input = (front: number, back: number, bore: number) => ({
    ...given(plates("#front", "#back", "#bore")),
    variables: [
      { name: "front", value: `${front / 1000} meter` },
      { name: "back", value: `${back / 1000} meter` },
      { name: "bore", value: `${bore / 1000} meter` },
    ],
  });
  const base = { ...input(10, 10, 2), onshape: asOnshape(plates("10 mm", "10 mm", "2 mm")) };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const draw = (front: number, back: number, bore: number) =>
    worker.buildPartly(input(front, back, bore), base, prepared)!;
  const sizes = (file: Uint8Array) => {
    const { header } = readShapeFile(file);
    return Object.fromEntries(header.parts.map((p) => [p.name, sizeOf(header, p.mesh)]));
  };
  expect(sizes(draw(20, 20, 2).file!)).toMatchObject({ "Part FrontPlate": 20, "Part Back": 20 });
  const partial = draw(25, 25, 0);
  expect.soft(sizes(partial.file!)).toMatchObject({ "Part FrontPlate": 25, "Part Back": 25 });
  expect.soft(partial.level).toBeUndefined();
  expect.soft(partial.missingParts?.front?.join()).toMatch(/Part FrontPlate.*Bore/);
  expect.soft(partial.doubtful.map((p) => p.name)).toContain("Part FrontPlate");
  const failed = draw(0, 30, 2);
  expect.soft(sizes(failed.file!)).toEqual({ "Part Back": 30, "Part Tool": 4 });
  expect.soft(failed.missingParts?.front).toContain("Part FrontPlate");
  // A deletion can target an omitted plate, but an arbitrary missing id
  // must never be accepted as evidence that it was removed.
  const removeFront = {
    bodies: new Set(["JFrontPlate"]),
    names: new Set(["Part FrontPlate"]),
    removed: new Set<never>(),
  };
  const absent = withoutBodies(failed.file!, removeFront, failed);
  expect(absent?.missingParts?.front).toEqual([]);
  expect(absent?.doubtful).toEqual([]);
  expect(
    withoutBodies(failed.file!, removeFront, { made: failed.made, doubtful: failed.doubtful }),
  ).toBeNull();
  for (const picture of [partial, failed]) {
    const trimmed = withoutBodies(
      picture.file!,
      {
        bodies: new Set(["JTool"]),
        names: new Set(["Part Tool"]),
        removed: new Set(),
      },
      picture,
    );
    expect.soft(trimmed?.missingParts?.front?.join()).toContain("Part FrontPlate");
    expect
      .soft(sizes(trimmed!.file))
      .toEqual(
        picture === partial ? { "Part FrontPlate": 25, "Part Back": 25 } : { "Part Back": 30 },
      );
  }
});

// The second cut has no explicit target list. Do not name just the first
// bore on a plate that is also missing the slot.
it("withholds a plate when a second all-body cut also fails", () => {
  const plates = (height: string, depth: string) => [
    ...disc("FrontPlate", 0, height),
    ...disc("Back", 30, height),
    ...disc("Bore", 0, depth, { cuts: "FrontPlate", radius: 2 }),
    ...disc("Slot", 5, depth, { cuts: "all", radius: 1 }),
  ];
  const before = plates("10 mm", "2 mm");
  const result = shown(plates("25 mm", "0 mm"), { before, of: asOnshape(before) })!;
  expect(result.missing).toEqual(expect.arrayContaining(["Bore", "Slot"]));
  expect(result.parts).not.toHaveProperty("new Part FrontPlate");
  expect(result.parts).not.toHaveProperty("Part FrontPlate");
});

it("says which part may be another, and does not show what it has of it", () => {
  // Without the hole it would be wrong, and it has never been right here.
  const thicker = shown(changed("C", "35 mm"))!;
  expect(thicker.parts).toEqual({ "Part A": 10, "Part B": 20, "Part C": 30 });
  expect(thicker.doubtful).toEqual(["Part C"]);
  expect(thicker.missing).toContain("C");
  // Someone's feature that says it uses B and did nothing to it. With another B it may do something.
  const engraved = [...here, custom({ ...hole[1]!, featureId: "Mark", name: "Mark" })].map((one) =>
    "name" in one && one.name === "Mark"
      ? { ...one, parameters: [query("part", bodyOf("B"))] }
      : one,
  );
  const other = shown(changed("B", "25 mm", engraved), { before: engraved })!;
  expect(other.parts).toEqual({ "Part A": 10, "Part C": 30 });
  expect(other.doubtful).toEqual(["Part B"]);
  expect(shown(changed("A", "12 mm", engraved), { before: engraved })!.doubtful).toEqual([]);
});

it("shows what was added and drops what was deleted, unless it is on something doubtful", () => {
  const added = shown([...here, ...disc("D", 90, "5 mm")])!;
  expect(added.parts).toEqual({ "Part A": 10, "Part B": 20, "Part C": 30, "new D": 5 });
  expect(added.doubtful).toEqual([]);
  const without = here.filter((one) => !("featureId" in one && /^B/.test(String(one.featureId))));
  expect(shown(without)).toMatchObject({ parts: { "Part A": 10, "Part C": 30 }, doubtful: [] });
  const endOf = (id: string) => `qCapEntity(makeId("${id}"), CapType.END, EntityType.FACE)`;
  expect(shown([...here, ...disc("D", 0, "5 mm", { on: endOf("A") })])!.parts["new D"]).toBe(5);
  // C is not here as Onshape has it, so neither is what stands on it.
  const onC = shown([...here, ...disc("D", 60, "5 mm", { on: endOf("C") })])!;
  expect(onC.count).toBe(3);
  expect(onC.missing).toContain("D");
});

// Losing the creator must not hide a successful, independent edit.
it("omits the old solid when its creator loses its sketch", () => {
  const before = [...disc("A", 0, "10 mm"), ...disc("B", 30, "20 mm")];
  const of = asOnshape(before);
  const broken = disc("A", 0, "10 mm", { on: 'qCreatedBy(makeId("Missing"), EntityType.FACE)' });
  const edit = shown([...broken, ...disc("B", 30, "22 mm")], { before, of });
  expect(edit?.missing).toContain("A");
  expect(edit?.parts).toEqual({ "new Part B": 22 });
  expect(edit?.doubtful).toEqual(["Part A"]);
  expect(shown(before.slice(2), { before, of })?.parts).toEqual({ "Part B": 20 });

  const dependent = disc("D", 0, "4 mm", {
    on: 'qCapEntity(makeId("A"), CapType.END, EntityType.FACE)',
  });
  const all = [...before, ...dependent];
  const suppressed = dependent.map((one) => ({ ...one, suppressed: true }));
  expect(
    shown([...broken, ...before.slice(2), ...suppressed], { before: all, of: asOnshape(all) }),
  ).toMatchObject({ count: 1, parts: { "Part B": 20 }, doubtful: ["Part A"] });
});

it("counts a cut through everything for every part", () => {
  const through = shown([...here, ...disc("Slot", 30, "50 mm", { cuts: "all", radius: 50 })])!;
  expect(through.parts).toEqual({ "Part C": 30 });
  expect(through.doubtful).toEqual(["Part C"]);
});

it("shows no part without the work of a cut that cannot be built any more", () => {
  const cut = disc("Bore", 30, "50 mm", { cuts: "all", radius: 2 });
  const before = [...here, ...cut];
  const of = asOnshape([...original, ...hole, ...cut]);
  const now = before.map((one) =>
    "featureId" in one && one.featureId === "Bore"
      ? disc("Bore", 30, "#nothing", { cuts: "all", radius: 2 })[1]!
      : one,
  );
  expect(shown(now, { before, of })).toMatchObject({
    count: 2,
    parts: { "Part A": 10, "Part C": 30 },
    doubtful: ["Part A", "Part B", "Part C"],
  });
});

it("follows someone's feature to another part, and what stands on a doubtful one", () => {
  const onB = here.map((one) =>
    "featureId" in one && one.featureId === "Hole"
      ? custom(disc("Hole", 60, "3 mm", { cuts: "B", radius: 2 })[1]!)
      : one,
  );
  expect(shown(onB)!.doubtful).toEqual(["Part B", "Part C"]);
  const onA = [...here, custom({ ...hole[1]!, featureId: "Mark", name: "Mark" })].map((one) =>
    "name" in one && one.name === "Mark"
      ? { ...one, parameters: [query("part", bodyOf("A"))] }
      : one,
  );
  const top = 'qCapEntity(makeId("A"), CapType.END, EntityType.FACE)';
  const stacked = shown([...changed("A", "12 mm", onA), ...disc("D", 0, "5 mm", { on: top })], {
    before: onA,
  })!;
  expect(stacked.parts).toEqual({ "Part B": 20, "Part C": 30 });
  expect(stacked.doubtful).toEqual(["Part A"]);
  expect(stacked.missing).toContain("D");
});

it("does not trust a part of which Onshape did not say what made it", () => {
  const from = readShapeFile(onshape);
  const of = joinParts(
    from.header.parts.map((part) => ({
      from,
      part: { ...part, faceFeatureIds: part.faceIds.map(() => []) },
    })),
  )!;
  const without = here.filter((one) => !("featureId" in one && one.featureId === "Hole"));
  expect(shown(without, { of })!.doubtful).toEqual(["Part C"]);
  expect(shown(here, { of })!.doubtful).toEqual([]);
  expect(shown(changed("A", "12 mm"), { of })!.parts["new Part A"]).toBe(12);
});

it("does not show a part that comes back and was never held against Onshape's", () => {
  const removal = disc("Removal", 60, "50 mm", { cuts: "all", radius: 9 });
  const before = [...here, ...removal];
  const of = asOnshape([...original, ...hole, ...removal]);
  const back = shown(here, { before, of })!;
  expect(back.parts).toEqual({ "Part A": 10, "Part B": 20 });
  expect(back.missing).toContain("C");
  // Nothing else in the shape tells of it.
  expect(back.missesParts).toBe(true);
  expect(shown(changed("C", "35 mm"))!.missesParts).toBe(false);
});

it("follows a doubtful part to what is cut by something drawn on it", () => {
  // Here it ends lower than in Onshape, and so does a sketch on its end.
  const of = asOnshape([...original.slice(0, 4), ...disc("C", 60, "33 mm"), ...hole]);
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const cut = disc("Slot", 0, "50 mm", { on: end, cuts: "A", radius: 2 });
  cut[1] = {
    ...cut[1]!,
    parameters: [...cut[1]!.parameters, flag("oppositeDirection", true)],
  } as (typeof cut)[number];
  const now = shown([...here, ...cut], { of })!;
  expect(now.parts).toEqual({ "Part B": 20, "Part C": 33 });
  expect(now.doubtful).toContain("Part A");
  expect(now.doubtful).not.toContain("Part B");
});

/** One down into A from the end of C, which is higher in Onshape than here. */
const fromC = (depth: string, radius = 9) => {
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const [drawn, cut] = disc("Slot", 0, depth, { on: end, cuts: "A", radius });
  return [drawn!, { ...cut!, parameters: [...cut!.parameters, flag("oppositeDirection", true)] }];
};
const higherC = [...original.slice(0, 4), ...disc("C", 60, "33 mm"), ...hole];

it("omits a part that a cut from something doubtful leaves nothing of here", () => {
  const now = shown([...here, ...fromC("31 mm")], { of: asOnshape(higherC) })!;
  expect(now.parts).toEqual({ "Part B": 20, "Part C": 33 });
  expect(now.doubtful).toContain("Part A");
  expect(now.doubtful).not.toContain("Part B");
});

it("doubts what a variable reaches, too, when it is made with something that is otherwise here", () => {
  const variable = (value: string) => ({
    btType: "BTMFeature-134",
    featureId: "Deep",
    featureType: "assignVariable",
    name: "#deep",
    suppressed: false,
    parameters: [
      choice("mode", "VariableMode", "ASSIGNED"),
      choice("variableType", "VariableType", "LENGTH"),
      { btType: "BTMParameterString-149", parameterId: "name", value: "deep" },
      { btType: "BTMParameterQuantity-147", parameterId: "lengthValue", expression: value },
    ],
  });
  const list = (depth: string) => [variable(depth), ...here, ...fromC("#deep", 2)];
  // Deep enough at first to go through A in both. Then the hole ends 3 mm lower here than in Onshape.
  const of = asOnshape([variable("40 mm"), ...higherC, ...fromC("#deep", 2)]);
  const now = shown(list("27 mm"), { before: list("40 mm"), of })!;
  expect(now.parts).toEqual({ "Part B": 20, "Part C": 33 });
  expect(now.doubtful).toContain("Part A");
});

it("says so when a part may be back that someone's feature had taken away", () => {
  const removal = disc("Removal", 60, "50 mm", { cuts: "all", radius: 9 });
  const theirs = [
    removal[0]!,
    custom({ ...removal[1]!, parameters: [query("part", bodyOf("C"))] }),
  ];
  const now = shown(original, {
    before: [...original, ...theirs],
    of: asOnshape([...original, ...removal]),
  })!;
  expect(now.parts).toEqual({ "Part A": 10, "Part B": 20 });
  expect(now.missesParts).toBe(true);
  // Also when it is only suppressed.
  const off = [theirs[0]!, { ...theirs[1]!, suppressed: true }];
  const suppressed = shown([...original, ...off], {
    before: [...original, ...theirs],
    of: asOnshape([...original, ...removal]),
  })!;
  expect(suppressed.missesParts).toBe(true);
});

it("does not take a part for the user's own because a feature has a new name", () => {
  const removal = disc("Removal", 60, "50 mm", { cuts: "all", radius: 9 });
  const renamed = here.map((one) =>
    "featureId" in one && one.featureId === "C" ? { ...one, name: "Third" } : one,
  );
  const now = shown(renamed, {
    before: [...here, ...removal],
    of: asOnshape([...original, ...hole, ...removal]),
  })!;
  expect(now.parts).toEqual({ "Part A": 10, "Part B": 20 });
  expect(now.missesParts).toBe(true);
});

it("does not doubt what was made before a part was changed", () => {
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const stand = disc("D", 60, "5 mm", { on: end });
  const of = asOnshape([...original, ...stand, ...hole]);
  const before = [...original, ...stand, hole[0]!, custom(hole[1]!)];
  const later = disc("Later", 60, "1 mm", { cuts: "C", radius: 4 });
  expect(shown([...before, ...later], { before, of })!.doubtful).toEqual(["Part C"]);
});

it("doubts a part that a cut from something doubtful misses here", () => {
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const cut = (depth: string) => {
    const [drawn, one] = disc("Slot", 15, depth, { on: end, cuts: "A", radius: 14 });
    return [
      drawn!,
      {
        ...one!,
        parameters: one!.parameters
          .filter(({ parameterId }) => parameterId !== "booleanScope")
          .concat(flag("oppositeDirection", true), {
            ...query("booleanScope", bodyOf("A")),
            queries: ["A", "B"].map((id) => query("", bodyOf(id)).queries[0]!),
          } as never),
      },
    ];
  };
  // It goes through both at first. Then it ends at 11 mm here, over A, and at 8 mm in Onshape, in A.
  const list = (c: string, depth: string) => [
    ...original.slice(0, 4),
    ...disc("C", 60, c),
    ...cut(depth),
  ];
  const now = shown(list("33 mm", "22 mm"), {
    before: list("33 mm", "40 mm"),
    of: asOnshape(list("30 mm", "40 mm")),
  })!;
  expect(now.parts).toEqual({ "Part C": 30 });
  expect(now.doubtful).toEqual(expect.arrayContaining(["Part A", "Part B"]));
});

it("follows someone's feature on the edges of a bore to the part that the bore is in", () => {
  const bore = disc("Bore", 0, "50 mm", { cuts: "A", radius: 2 });
  const round = {
    ...custom({
      ...hole[1]!,
      featureId: "Round",
      name: "Round",
      parameters: [query("edges", 'qCreatedBy(makeId("Bore"), EntityType.EDGE)')],
    }),
    suppressed: true,
  };
  const before = [...here, ...bore, round];
  const of = asOnshape([...original, ...hole, ...bore]);
  const now = shown(
    [...changed("A", "12 mm", [...here, ...bore]), { ...round, suppressed: false }],
    {
      before,
      of,
    },
  )!;
  expect(now.parts).toEqual({ "Part B": 20, "Part C": 30 });
  expect(now.doubtful).toEqual(["Part A"]);
});

it("follows someone's features one on the other to the part under the first", () => {
  const bore = disc("Bore", 60, "10 mm", { cuts: "C", radius: 2 });
  const removal = disc("Removal", 60, "50 mm", { cuts: "all", radius: 9 });
  const theirs = (id: string, on: string, depth: string) =>
    custom({
      ...hole[1]!,
      featureId: id,
      name: id,
      parameters: [
        query("edges", `qCreatedBy(makeId("${on}"), EntityType.EDGE)`),
        { btType: "BTMParameterQuantity-147", parameterId: "wide", expression: depth },
      ],
    });
  const list = (depth: string) => [
    ...original,
    ...bore,
    theirs("Countersink", "Bore", "1 mm"),
    theirs("Removal", "Countersink", depth),
  ];
  const now = shown(list("5 mm"), {
    before: list("50 mm"),
    of: asOnshape([...original, ...bore, ...removal]),
  })!;
  expect(now.parts).toEqual({ "Part A": 10, "Part B": 20 });
  expect(now.missesParts).toBe(true);
});

it("doubts a part when a feature is deleted that worked on it and left no face there", () => {
  const low = asOnshape([...original.slice(0, 4), ...disc("C", 60, "28 mm")]);
  const lowered = custom({
    ...hole[1]!,
    featureId: "Lower",
    name: "Lower",
    parameters: [query("faces", 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)')],
  });
  const now = shown(original, { before: [...original, lowered], of: low })!;
  expect(now.parts).toEqual({ "Part A": 10, "Part B": 20, "Part C": 28 });
  expect(now.doubtful).toEqual(["Part C"]);
});

it("counts a deleted feature from the start, whatever else was changed after it", () => {
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const lowered = custom({
    ...hole[1]!,
    featureId: "Lower",
    name: "Lower",
    parameters: [query("faces", end)],
  });
  const stand = disc("D", 60, "5 mm", { on: end });
  const later = disc("Later", 60, "1 mm", { cuts: "C", radius: 1 });
  const low = [...original.slice(0, 4), ...disc("C", 60, "28 mm"), ...stand];
  const off = later.map((one) => ({ ...one, suppressed: true }));
  // A later cut that is taken out, or put in.
  for (const [before, now, of] of [
    [
      [...original, lowered, ...stand, ...later],
      [...original, ...stand, ...off],
      [...low, ...later],
    ],
    [[...original, lowered, ...stand], [...original, ...stand, ...later], low],
  ] as const)
    expect(shown(now, { before, of: asOnshape(of) })!.doubtful).toEqual(["Part C", "Part D"]);
});

it("doubts what stood on a part that a deleted feature changed, though a later cut took the trace", () => {
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const lowered = custom({
    ...hole[1]!,
    featureId: "Lower",
    name: "Lower",
    parameters: [query("faces", end)],
  });
  const stand = disc("D", 60, "5 mm", { on: end });
  // From 10 mm up all of C is taken, so it is as high in both.
  const level = {
    btType: "BTMFeature-134",
    featureId: "Level",
    featureType: "cPlane",
    name: "Level",
    suppressed: false,
    parameters: [
      choice("cplaneType", "CPlaneType", "OFFSET"),
      query("entities", TOP),
      { btType: "BTMParameterQuantity-147", parameterId: "offset", expression: "10 mm" },
      flag("oppositeDirection", false),
    ],
  };
  const on = 'qCreatedBy(makeId("Level"), EntityType.FACE)';
  const trim = [level, ...disc("Trim", 60, "50 mm", { on, cuts: "C", radius: 9 })];
  const now = shown([...original, ...stand, ...trim], {
    before: [...original, lowered, ...stand, ...trim],
    of: asOnshape([...original.slice(0, 4), ...disc("C", 60, "28 mm"), ...stand, ...trim]),
  })!;
  expect(now.parts["Part C"]).toBe(10);
  expect(now.doubtful).toContain("Part D");
});

it("sorts a part of many features after one of them was moved past all others", () => {
  const marks = Array.from({ length: 600 }, (_, index) =>
    custom({
      ...hole[1]!,
      featureId: `Mark${index}`,
      name: "Mark",
      parameters: [query("part", bodyOf("C"))],
    }),
  );
  const now = shown([...original.slice(2), ...marks, ...original.slice(0, 2)], {
    before: [...original, ...marks],
    of: asOnshape(original),
  })!;
  expect(now.count).toBe(3);
});

it("counts a feature that was moved from where it was, too", () => {
  const end = 'qCapEntity(makeId("C"), CapType.END, EntityType.FACE)';
  const lowered = custom({
    ...hole[1]!,
    featureId: "Lower",
    name: "Lower",
    parameters: [query("faces", end)],
  });
  const stand = disc("D", 60, "5 mm", { on: end });
  const now = shown([...original, ...stand, lowered], {
    before: [...original, lowered, ...stand],
    of: asOnshape([...original.slice(0, 4), ...disc("C", 60, "28 mm"), ...stand]),
  })!;
  expect(now.doubtful).toEqual(["Part C", "Part D"]);
});

it("misses one of two that were made together", () => {
  const [first, one] = disc("Pair", 90, "8 mm");
  const second = { ...first!.entities![0]!, entityId: "other" };
  const pair = [
    {
      ...first!,
      entities: [
        first!.entities![0]!,
        { ...second, geometry: { ...second.geometry, xCenter: 0.12 } },
      ],
    },
    one!,
  ];
  const removal = disc("Removal", 120, "50 mm", { cuts: "all", radius: 9 });
  const theirs = custom({ ...removal[1]!, parameters: [query("part", bodyOf("Pair"))] });
  const now = shown([...original, ...pair], {
    before: [...original, ...pair, removal[0]!, theirs],
    of: asOnshape([...original, ...pair, ...removal]),
  })!;
  expect(now.count).toBe(4);
  expect(now.missesParts).toBe(true);
});

it("misses a part that someone's feature takes no more because of a variable", () => {
  const deep = (value: string) => ({
    btType: "BTMFeature-134",
    featureId: "Deep",
    featureType: "assignVariable",
    name: "#deep",
    suppressed: false,
    parameters: [
      choice("mode", "VariableMode", "ASSIGNED"),
      choice("variableType", "VariableType", "LENGTH"),
      { btType: "BTMParameterString-149", parameterId: "name", value: "deep" },
      { btType: "BTMParameterQuantity-147", parameterId: "lengthValue", expression: value },
    ],
  });
  const all = disc("Removal", 60, "#deep", { cuts: "all", radius: 9 });
  const depth = all[1]!.parameters.filter(({ parameterId }) => parameterId === "depth");
  const unknown = custom({ ...all[1]!, parameters: [query("part", bodyOf("C")), ...depth] });
  const list = (value: string) => [deep(value), ...original, all[0]!, unknown];
  const back = shown(list("5 mm"), {
    before: list("50 mm"),
    of: asOnshape([deep("50 mm"), ...original, ...all]),
  })!;
  expect(back.parts).toEqual({ "Part A": 10, "Part B": 20 });
  expect(back.missesParts).toBe(true);
});

it("follows a doubtful part to what stood on it already, but not to what was made before", () => {
  const top = 'qCapEntity(makeId("A"), CapType.END, EntityType.FACE)';
  const mark = (depth: string) =>
    custom({
      ...hole[1]!,
      featureId: "Mark",
      name: "Mark",
      parameters: [
        query("part", bodyOf("A")),
        { btType: "BTMParameterQuantity-147", parameterId: "wide", expression: depth },
      ],
    });
  const stand = disc("D", 0, "5 mm", { on: top });
  const of = asOnshape([...original, ...stand, ...hole]);
  const doubtful = (...order: ReadonlyArray<(depth: string) => ReadonlyArray<object>>) => {
    const list = (depth: string) => [...here, ...order.flatMap((one) => one(depth))];
    return shown(list("2 mm"), { before: list("1 mm"), of })!.doubtful;
  };
  expect(
    doubtful(
      (depth) => [mark(depth)],
      () => stand,
    ),
  ).toEqual(["Part A", "Part D"]);
  expect(
    doubtful(
      () => stand,
      (depth) => [mark(depth)],
    ),
  ).toEqual(["Part A"]);
});

it("does not pass doubt from one part to another that the same cut goes through", () => {
  const slotted = (depth: string) =>
    disc("Slot", 30, depth, { cuts: "B", radius: 50 }).map((one) => ({
      ...one,
      parameters: one.parameters.map((input) =>
        input.parameterId === "booleanScope"
          ? { ...input, queries: ["B", "C"].map((part) => query("", bodyOf(part)).queries[0]!) }
          : input,
      ),
    }));
  const before = [...here, ...slotted("4 mm")];
  const of = asOnshape([...original, ...hole, ...slotted("4 mm")]);
  // C may be another. B is not, or is new, and either way it is known.
  const thicker = shown(changed("C", "35 mm", before), { before, of })!;
  expect(thicker.doubtful).toEqual(["Part C"]);
  const both = shown(changed("B", "25 mm", changed("C", "35 mm", before)), { before, of })!;
  expect(both.doubtful).toEqual(["Part C"]);
  expect(both.parts["new Part B"]).toBe(21);
  // Nor from C to B because the cut that changed is one that worked on C as well. It leaves the hole there.
  const flat = [...here, ...slotted("1 mm")];
  const now = shown([...here, ...slotted("2 mm")], {
    before: flat,
    of: asOnshape([...original, ...hole, ...slotted("1 mm")]),
  })!;
  expect(now.doubtful).toEqual(["Part C"]);
  expect(now.parts["new Part B"]).toBe(18);
});

it("follows someone's features one on the other to the part, but not a sketch to what it measures from", () => {
  const theirs = (id: string, ...parameters: ReadonlyArray<object>) =>
    custom({ ...hole[1]!, featureId: id, name: id, parameters });
  const wide = (expression: string) => ({
    btType: "BTMParameterQuantity-147",
    parameterId: "wide",
    expression,
  });
  const edge = (id: string) => query("edges", `qCreatedBy(makeId("${id}"), EntityType.EDGE)`);
  const doubtful = (list: (size: string) => ReadonlyArray<object>) =>
    shown([...here, ...list("2 mm")], { before: [...here, ...list("1 mm")] })!.doubtful;
  expect(
    doubtful((size) => [
      theirs("Boss", query("part", bodyOf("A"))),
      theirs("Round", edge("Boss"), wide(size)),
    ]),
  ).toEqual(["Part A"]);
  // Drawn on A, with something in it that is not known here.
  const end = 'qCapEntity(makeId("A"), CapType.END, EntityType.FACE)';
  const drawn = disc("S", 90, "1 mm", { on: end })[0]!;
  const measured = {
    ...drawn,
    entities: [{ btType: "BTMSketchThing-1", entityId: "thing", isConstruction: false }],
  };
  expect(doubtful((size) => [measured, theirs("Round", edge("SSketch"), wide(size))])).toEqual([]);
});

it("compares every change with the original, whatever was built before", () => {
  const on = builder();
  for (const depth of ["12 mm", "14 mm"])
    expect(shown(changed("A", depth), { on })!.parts["new Part A"]).toBe(Number.parseInt(depth));
  expect(shown(here, { on })!.parts).toEqual({ "Part A": 10, "Part B": 20, "Part C": 30 });
  // The same features, and another shape of them in Onshape: B is no longer known.
  const wider = original.map((one) => one);
  wider.splice(2, 2, ...disc("B", 30, "21 mm"));
  const of = asOnshape([...wider, ...hole]);
  expect(shown(changed("B", "25 mm"), { on, of })).toMatchObject({
    parts: { "Part A": 10, "Part B": 21, "Part C": 30 },
    doubtful: ["Part B"],
  });
  // Nothing of it is here as Onshape has it.
  expect(shown(here, { of: asOnshape(disc("Z", 0, "7 mm")) })).toBeNull();
});

// In an assembly a name or a position in a list cannot identify a replacement body. Two outlines
// can change together, keep the same count, and even come back in the other order.
it("identifies the one replaced solid for the assembly", () => {
  const partly = builder().buildPartly(given(changed("A", "12 mm")), {
    ...given(here),
    onshape,
  });
  expect(partly?.made).toMatchObject([{ syncedPartId: "JA" }]);
});

// A new cut adds a sketch without replacing the solid's source curves.
// A different source sketch using the same curve names must still lose the pairing.
it("keeps the source solid's identity across an inserted cut sketch", () => {
  const before = disc("Plate", 0, "10 mm");
  const base = { ...given(before), onshape: asOnshape(before) };
  const bore = disc("Bore", 0, "25 mm", { cuts: "Plate", radius: 2 });
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const after = [...disc("Plate", 0, "12 mm"), ...bore];
  const result = worker.buildPartly(given(after), base, prepared);
  expect(result?.made).toMatchObject([{ syncedPartId: "JPlate" }]);

  const [sketch, extrude] = disc("Other", 30, "12 mm");
  const changed = [before[0]!, sketch!, { ...extrude, featureId: "Plate" }];
  const different = worker.buildPartly(given(changed), base, prepared);
  expect(different?.made).toHaveLength(1);
  expect(different!.made[0]).not.toHaveProperty("syncedPartId");
});

// Replacing the outline of an early sketch must invalidate that plate only.
// The new cut sketch still cannot supply missing proof for another body.
it("keeps unrelated profiles when an earlier sketch was redrawn", () => {
  const start = [...disc("Early", 0, "10 mm"), ...disc("Later", 30, "10 mm")];
  const base = { ...given(start), onshape: asOnshape(start) };
  const [first, extrude] = disc("Early", 0, "12 mm");
  const changed = { ...first, entities: [{ ...first!.entities![0], entityId: "replacement" }] };
  const bore = disc("Bore", 30, "20 mm", { cuts: "Later", radius: 1 });
  const result = builder().buildPartly(
    given([changed, extrude!, ...disc("Later", 30, "12 mm"), ...bore]),
    base,
  )!;
  expect(result.made).toHaveLength(2);
  expect(result.made.find((p) => p.name === "Part Early")).not.toHaveProperty("syncedPartId");
  expect(result.made.find((p) => p.name === "Part Later")?.syncedPartId).toBe("JLater");
});

// A later cut or deletion can hide the split in the final mesh. Count
// solids at the NEW extrusion, never at the end of the feature list.
it("records a full extrusion changing from one solid to two before a later deletion", () => {
  const [sketch, extrude] = disc("Pair", 0, "10 mm");
  const round = sketch!.entities![0]!;
  const separate = { ...round, entityId: "second", geometry: { ...round.geometry, xCenter: 0.03 } };
  const worker = builder();
  const first = worker.build(given([sketch!, extrude!]));
  const remove = {
    btType: "BTMFeature-134",
    featureId: "Remove",
    featureType: "deleteBodies",
    name: "Remove both",
    parameters: [query("entities", bodyOf("Pair"))],
  };
  const second = worker.build(
    given([{ ...sketch, entities: [round, separate] }, extrude!, remove]),
  );
  expect(second.stop).toBeNull();
  expect(first.extrusions).toEqual({ Pair: 1 });
  expect(second.extrusions).toEqual({ Pair: 2 });
});

it("does not pair two solids from one extrude by their order", () => {
  const pair = (depth: string, reverse: boolean) => {
    const [sketch, extrude] = disc("Pair", 0, depth);
    const round = sketch!.entities![0]!;
    const entities = [
      round,
      { ...round, entityId: "other", geometry: { ...round.geometry, xCenter: 0.03 } },
    ];
    return [{ ...sketch, entities: reverse ? entities.reverse() : entities }, extrude!];
  };
  const before = pair("10 mm", false);
  const of = asOnshape(before);
  for (const reverse of [false, true]) {
    const partly = builder().buildPartly(given(pair("15 mm", reverse)), {
      ...given(before),
      onshape: of,
    });
    expect(partly?.made).toHaveLength(2);
    for (const body of partly!.made) expect(body).not.toHaveProperty("syncedPartId");
  }
});

// A solid can move past its sibling. Its original occurrence and appearance must follow
// the sketch curves, never file order or location. A new outline has no such evidence.
it("pairs siblings by their original sketch profiles when the discs trade places", () => {
  const pair = (swap: boolean, other = "other") => {
    const [sketch, extrude] = disc("Pair", 0, swap ? "15 mm" : "10 mm");
    const round = sketch!.entities![0]!;
    const circle = (entityId: string, xCenter: number) => ({
      ...round,
      entityId,
      geometry: { ...round.geometry, xCenter },
    });
    return [
      { ...sketch, entities: [circle("round", swap ? 0.03 : 0), circle(other, swap ? 0 : 0.03)] },
      extrude!,
    ];
  };
  const before = pair(false);
  const from = readShapeFile(asOnshape(before));
  const side = (part: CadModelHeader["parts"][number]) =>
    part.transform[12]! < 0.015 ? "left" : "right";
  const synced = joinParts(
    from.header.parts.toReversed().map((part) => {
      const name = side(part);
      return { from, part: { ...part, name, partId: "J" + name } };
    }),
  )!;
  expect(
    readShapeFile(synced)
      .header.parts.map(({ partId }) => partId)
      .sort(),
  ).toEqual(["Jleft", "Jright"]);
  const base = { ...given(before), onshape: synced };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const edit = worker.buildPartly(given(pair(true)), base, prepared)!;
  const { header } = readShapeFile(edit.file!);
  expect(edit.made).toHaveLength(2);
  for (const part of header.parts) {
    const was = side(part) === "left" ? "right" : "left";
    expect(part.name).toBe(was);
    expect(edit.made.find((one) => one.partId === part.partId)?.syncedPartId).toBe("J" + was);
  }
  // When the final geometry is identical, shape comparison alone can't
  // distinguish the two occurrences that traded places after an insertion.
  const swapped = [pair(true)[0]!, before[1]!, disc("Inserted", 60, "5 mm")[0]!];
  const unchanged = worker.buildPartly(given(swapped), base, prepared)!;
  expect(unchanged.made).toHaveLength(0);
  expect(unchanged.doubtful.map((p) => p.partId).sort()).toEqual(["Jleft", "Jright"]);
  const redrawn = worker.buildPartly(given(pair(true, "new")), base, prepared)!;
  expect(redrawn.made).toHaveLength(2);
  for (const part of redrawn.made) expect(part).not.toHaveProperty("syncedPartId");
});

const repeatPair = (entities: string) => ({
  btType: "BTMFeature-134",
  featureId: "Row",
  featureType: "linearPattern",
  name: "Row",
  suppressed: false,
  parameters: [
    choice("patternType", "PatternType", "PART"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    query("entities", entities),
    query("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
    { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: "100 mm" },
    {
      btType: "BTMParameterQuantity-147",
      parameterId: "instanceCount",
      expression: "3",
      isInteger: true,
    },
    flag("oppositeDirection", false),
    flag("isCentered", false),
    flag("hasSecondDir", false),
  ],
});

const splitDiscs = (positions: number[], depth: string) => {
  const [sketch, extrude] = disc("Pair", 0, depth);
  const round = sketch!.entities![0]!;
  const entities = positions.flatMap((xCenter, i) => [
    { ...round, entityId: "round" + i, geometry: { ...round.geometry, xCenter } },
    {
      btType: "BTMSketchCurveSegment-155",
      entityId: "line" + i,
      startPointId: "line" + i + ".start",
      endPointId: "line" + i + ".end",
      startParam: 0,
      endParam: 0.02,
      geometry: {
        btType: "BTCurveGeometryLine-117",
        pntX: xCenter,
        pntY: -0.01,
        dirX: 0,
        dirY: 1,
      },
    },
  ]);
  return [{ ...sketch, entities }, extrude!] as const;
};

// A cut can modify a single survivor. It cannot tell siblings apart.
it.each(["unused", "cut", "siblings", "inserted"])(
  "checks an added sketch before matching a resized split disc (%s)",
  (mode) => {
    const positions = mode === "siblings" ? [0, 0.03] : [0];
    const before = splitDiscs(positions, "10 mm");
    const from = readShapeFile(asOnshape(before));
    const onshape = joinParts(
      from.header.parts.map((part, i) => ({ from, part: { ...part, partId: "J" + i } })),
    )!;
    const after: object[] = [...splitDiscs(positions, "15 mm")];
    const bore = disc("Bore", 0, "25 mm", { cuts: "Pair", radius: 2 });
    if (mode === "inserted") after.splice(1, 0, bore[0]!);
    else after.push(...(mode === "cut" ? bore : [bore[0]!]));
    const result = builder().buildPartly(given(after), { ...given(before), onshape })!;
    expect(result.made).toHaveLength(positions.length);
    expect(result.made.flatMap((part) => part.syncedPartId ?? [])).toEqual(
      mode === "siblings" ? [] : ["J0"],
    );
    for (const body of result.made) {
      const evidence = result.membership?.[body.partId];
      expect(evidence?.makers).toContain("Pair");
      expect(evidence?.replaces.toSorted()).toEqual(mode === "siblings" ? ["J0", "J1"] : ["J0"]);
      expect(!!evidence?.uncertain).toBe(mode === "siblings");
    }
  },
);

it("counts both halves when a new cut splits one resized solid", () => {
  const before = splitDiscs([0], "10 mm");
  const slot = (id: string, yCenter: number) => {
    const [sketch, cut] = disc(id, 0, "20 mm", { cuts: "Pair", radius: 3.5 });
    const circle = sketch!.entities![0]!;
    return [
      { ...sketch, entities: [{ ...circle, geometry: { ...circle.geometry, yCenter } }] },
      cut!,
    ];
  };
  const after = [...splitDiscs([0], "15 mm"), ...slot("Lower", -0.0025), ...slot("Upper", 0.0025)];
  const result = builder().buildPartly(given(after), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toHaveLength(2);
  for (const body of result.made) {
    expect.soft(body.syncedPartId).toBeUndefined();
    expect.soft(result.membership?.[body.partId]?.uncertain).toBeDefined();
  }
});

it("tracks a resized plate when a new boss adds material", () => {
  const before = disc("Plate", 0, "10 mm");
  const [sketch, boss] = disc("Boss", 0, "20 mm", { cuts: "Plate", radius: 2 });
  const after = [
    ...disc("Plate", 0, "15 mm"),
    sketch!,
    {
      ...boss,
      parameters: boss!.parameters.map((p) =>
        p.parameterId === "operationType" ? { ...p, value: "ADD" } : p,
      ),
    },
  ];
  const result = builder().buildPartly(given(after), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toMatchObject([{ syncedPartId: "JPlate" }]);
});

it("does not transfer identity when a different deletion consumes the other sibling", () => {
  const pair = splitDiscs([0, 0.03], "10 mm");
  const remove = (x: number) => ({
    btType: "BTMFeature-134",
    featureId: "Delete" + x,
    featureType: "deleteBodies",
    name: "Delete",
    suppressed: false,
    parameters: [
      query("entities", `qClosestTo(${bodyOf("Pair")}, vector(${x}, 0, 5) * millimeter)`),
    ],
  });
  const before = [...pair, remove(0)];
  const after = [...pair, { ...remove(0), suppressed: true }, remove(30)];
  const result = builder().buildPartly(given(after), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toHaveLength(1);
  expect(result.made[0]?.syncedPartId).toBeUndefined();
});

it("keeps a single maker when the same sketch line now crosses the circle", () => {
  const [sketch, extrude] = splitDiscs([0], "10 mm");
  const before = [
    {
      ...sketch,
      entities: sketch.entities.map((e) =>
        e.entityId === "line0" ? { ...e, geometry: { ...e.geometry, pntX: 0.006 } } : e,
      ),
    },
    extrude,
  ];
  const result = builder().buildPartly(given(splitDiscs([0], "15 mm")), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toMatchObject([{ syncedPartId: "JPair" }]);
});

it("does not give a union of two synced solids the first solid's identity", () => {
  const before = [...splitDiscs([0], "10 mm"), ...disc("Second", 7, "8 mm")];
  const join = {
    btType: "BTMFeature-134",
    featureId: "Join",
    featureType: "booleanBodies",
    name: "Join",
    suppressed: false,
    parameters: [
      choice("operationType", "BooleanOperationType", "UNION"),
      query("tools", `qUnion([${bodyOf("Pair")}, ${bodyOf("Second")}])`),
    ],
  };
  const result = builder().buildPartly(given([...before, join]), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toHaveLength(1);
  const body = result.made[0]!;
  expect(body.syncedPartId).toBeUndefined();
  expect(result.membership?.[body.partId]?.replaces).toEqual([]);
  expect(result.membership?.[body.partId]?.uncertain).toBeDefined();
});

it("requires distinct synced ids before replacing a group of siblings", () => {
  const before = splitDiscs([0, 0.03], "10 mm");
  const result = builder().buildPartly(given(splitDiscs([0, 0.03], "15 mm")), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toHaveLength(2);
  for (const body of result.made) {
    expect(result.membership?.[body.partId]?.replaces).toEqual([]);
    expect(result.membership?.[body.partId]?.uncertain).toBeDefined();
  }
});

// The same maker can switch regions without changing the number of bodies.
// Neither half-disc has a unique profile to contradict a false match.
it.each(["alone", "trailing sketch", "pattern"])("rejects a switched split region (%s)", (mode) => {
  const region = (x: number) => {
    const [sketch, extrude] = splitDiscs([0, 0.03], "10 mm");
    return [
      sketch,
      {
        ...extrude,
        parameters: extrude.parameters.map((p) =>
          p.parameterId === "entities"
            ? query(
                "entities",
                `qContainsPoint(qSketchRegion(makeId("PairSketch"), false), vector(${x}, 0, 0) * millimeter)`,
              )
            : p,
        ),
      },
      ...(mode === "pattern" ? [repeatPair(bodyOf("Pair"))] : []),
    ];
  };
  const before = region(-2);
  const after = [
    ...region(28),
    ...(mode === "trailing sketch" ? [disc("Extra", 80, "5 mm")[0]!] : []),
  ];
  const from = readShapeFile(asOnshape(before));
  const result = builder().buildPartly(given(after), {
    ...given(before),
    onshape: joinParts(
      from.header.parts.map((part, i) => ({ from, part: { ...part, partId: "J" + i } })),
    )!,
  });
  const count = mode === "pattern" ? 3 : 1;
  expect(result?.made).toHaveLength(count);
  const { header } = readShapeFile(result!.file!);
  expect(header.parts).toHaveLength(count);
  expect(header.bounds.min[0]).toBeCloseTo(0.025, 5);
  expect(header.bounds.max[0]).toBeCloseTo(mode === "pattern" ? 0.23 : 0.03, 5);
  for (const body of result!.made) expect(body).not.toHaveProperty("syncedPartId");
});

// Changing a loft section or consuming the opposite sibling can leave one
// output of the same maker with no usable profile.
it.each(["loft", "deleteBodies", "booleanBodies"])(
  "checks a switched %s pick before matching a single output",
  (kind) => {
    const shape = (x: number) => {
      const step = {
        btType: "BTMFeature-134",
        featureId: "Step",
        featureType: kind,
        name: kind,
        suppressed: false,
      };
      const pick = `qClosestTo(${bodyOf("Pair")}, vector(${x}, 0, 5) * millimeter)`;
      if (kind === "booleanBodies")
        return [
          ...splitDiscs([0, 0.03], "10 mm"),
          ...disc("Target", 15, "6 mm", { radius: 24 }),
          {
            ...step,
            parameters: [
              choice("operationType", "BooleanOperationType", "SUBTRACTION"),
              query("tools", pick),
              query("targets", bodyOf("Target")),
              flag("keepTools", false),
            ],
          },
        ];
      if (kind === "deleteBodies")
        return [
          ...splitDiscs([0, 0.03], "10 mm"),
          {
            ...step,
            parameters: [query("entities", pick)],
          },
        ];
      return [
        disc("Left", 0, "10 mm")[0]!,
        disc("RightDisc", 30, "10 mm")[0]!,
        offsetGuide("High", TOP),
        disc("Upper", 15, "10 mm", { on: 'qCreatedBy(makeId("High"), EntityType.FACE)' })[0]!,
        {
          ...step,
          parameters: [
            choice("bodyType", "ExtendedToolBodyType", "SOLID"),
            choice("operationType", "NewBodyOperationType", "NEW"),
            {
              btType: "BTMParameterArray-2025",
              parameterId: "sheetProfilesArray",
              items: [x ? "RightDisc" : "Left", "Upper"].map((id) => ({
                parameters: [query("sheetProfileEntities", `qSketchRegion(makeId("${id}Sketch"))`)],
              })),
            },
          ],
        },
      ];
    };
    const before = shape(0);
    const base = { ...given(before), onshape: asOnshape(before) };
    for (const extra of [[], [disc("Extra", 80, "5 mm")[0]!]]) {
      const result = builder().buildPartly(given([...shape(30), ...extra]), base);
      expect(result?.made).toHaveLength(kind === "booleanBodies" ? 2 : 1);
      expect
        .soft(result!.made.flatMap((part) => part.syncedPartId ?? []))
        .toEqual(kind === "booleanBodies" ? ["JTarget"] : []);
    }
  },
);

// Neither an unrelated redraw nor a new creator reusing the old name
// determines which split outline supplied a resized solid.
it.each(["other sketch", "own sketch", "pattern", "new creator"])(
  "checks the source of an unprofiled solid after a redraw (%s)",
  (mode) => {
    const spare = disc("Spare", 50, "2 mm")[0]!;
    const copies = mode === "pattern" ? [repeatPair(bodyOf("Pair"))] : [];
    const before = [spare, ...splitDiscs([0], "10 mm"), ...copies];
    const [sketch, extrude] = splitDiscs([0], "15 mm");
    const after = [
      mode === "other sketch" ? { ...spare, entities: [] } : spare,
      mode === "own sketch" || mode === "pattern"
        ? {
            ...sketch,
            entities: sketch.entities.map((entity) => ({
              ...entity,
              entityId: "new-" + entity.entityId,
            })),
          }
        : sketch,
      mode === "new creator" ? { ...extrude, featureId: "Replacement" } : extrude,
      ...copies,
    ];
    const from = readShapeFile(asOnshape(before));
    const result = builder().buildPartly(given(after), {
      ...given(before),
      onshape: joinParts(
        from.header.parts.map((part, i) => ({ from, part: { ...part, partId: "J" + i } })),
      )!,
    })!;
    expect(result.made).toHaveLength(mode === "pattern" ? 3 : 1);
    for (const body of result.made) {
      const evidence = result.membership?.[body.partId];
      expect(body.syncedPartId).toBe(mode === "other sketch" ? "J0" : undefined);
      expect(evidence?.replaces).toEqual(mode === "other sketch" ? ["J0"] : []);
      expect(!!evidence?.uncertain).toBe(mode === "own sketch" || mode === "pattern");
    }
  },
);

it("follows a redrawn face through an extrude, stopping at an independent sketch", () => {
  const on = 'qCapEntity(makeId("Base"), CapType.END, EntityType.FACE)';
  const thick = disc("Thick", 0, "4 mm")[1]!;
  const fromFace = {
    ...thick,
    parameters: thick.parameters.map((p) =>
      p.parameterId === "entities" ? query("entities", on) : p,
    ),
  };
  const rest = [fromFace, ...disc("Pin", 15, "6 mm", { on })];
  const before = [...disc("Base", 0, "10 mm"), ...rest];
  const [sketch, extrude] = disc("Base", 0, "15 mm");
  const after = [
    { ...sketch, entities: [{ ...sketch!.entities![0]!, entityId: "new" }] },
    extrude!,
    ...rest,
  ];
  const result = builder().buildPartly(given(after), {
    ...given(before),
    onshape: asOnshape(before),
  })!;
  expect(result.made).toHaveLength(3);
  expect(result.made.flatMap((part) => part.syncedPartId ?? [])).toEqual(["JPin"]);
});

// A divided circle still makes one cylinder, but the split curves cannot
// prove which cylinder is which when the two sets of regions trade places.
it("does not infer identity from equal shapes with split outlines", () => {
  const pair = (swap: boolean) => splitDiscs(swap ? [0.03, 0] : [0, 0.03], "10 mm");
  const before = pair(false);
  const from = readShapeFile(asOnshape(before));
  expect(from.header.parts).toHaveLength(2);
  const onshape = joinParts(
    from.header.parts.map((part, i) => ({ from, part: { ...part, partId: "J" + i } })),
  )!;
  const base = { ...given(before), onshape };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  for (const swap of [false, true]) {
    const result = worker.buildPartly(
      given([...pair(swap), disc("Extra", 80, "5 mm")[0]!]),
      base,
      prepared,
    )!;
    expect(result.made).toHaveLength(0);
    expect(result.doubtful.map((p) => p.partId).sort()).toEqual(swap ? ["J0", "J1"] : []);
  }
  // A move retains the original maker. The sketch and extrusion can both
  // stay unchanged while later moves swap their indistinguishable outputs.
  const move = (x: number, dx: number) => ({
    btType: "BTMFeature-134",
    featureId: "Move" + x,
    name: "Move" + x,
    featureType: "transform",
    suppressed: false,
    parameters: [
      query("entities", `qClosestTo(${bodyOf("Pair")}, vector(${x}, 0, 5) * millimeter)`),
      choice("transformType", "TransformType", "TRANSLATION_3D"),
      ...["dx", "dy", "dz"].map((parameterId) => ({
        btType: "BTMParameterQuantity-147",
        parameterId,
        expression: (parameterId === "dx" ? dx : 0) + " mm",
      })),
      flag("makeCopy", false),
    ],
  });
  const moved = [...before, move(0, 60), move(30, -30), move(60, -30)];
  const swapped = worker.buildPartly(given(moved), base, prepared)!;
  expect(swapped.features.slice(-3).map((f) => f.status)).toEqual(["OK", "OK", "OK"]);
  expect(swapped.made).toHaveLength(0);
  expect(swapped.doubtful.map((p) => p.partId).sort()).toEqual(["J0", "J1"]);
  const undone = builder().buildPartly(given(before), { ...given(moved), onshape })!;
  expect(undone.made).toHaveLength(0);
  expect(undone.doubtful.map((p) => p.partId).sort()).toEqual(["J0", "J1"]);

  // The pattern itself did not change, but it copied the exchanged seeds.
  // Inserting or removing the moves has to invalidate all four copies too.
  for (const selector of [
    bodyOf("Pair"),
    "qBodyType(qEverything(EntityType.BODY), BodyType.SOLID)",
  ]) {
    const row = repeatPair(selector);
    const repeated = [...before, row];
    const exchanged = [...moved, row];
    const file = readShapeFile(asOnshape(repeated));
    const synced = joinParts(
      file.header.parts.map((part, i) => ({
        from: file,
        part: { ...part, partId: "J" + i },
      })),
    )!;
    // Moves after the pattern change only the originals. Moving the exact
    // same operations across it changes only the copies, in either direction.
    const afterwards = [...repeated, ...moved.slice(before.length)];
    const originals = ["J0", "J1"];
    const copies = ["J2", "J3", "J4", "J5"];
    for (const [original, edited, doubtful] of [
      [repeated, repeated, []],
      [repeated, exchanged, [...originals, ...copies]],
      [exchanged, repeated, [...originals, ...copies]],
      [repeated, afterwards, originals],
      [afterwards, repeated, originals],
      [exchanged, afterwards, copies],
      [afterwards, exchanged, copies],
    ] as const) {
      const result = builder().buildPartly(given(edited), { ...given(original), onshape: synced })!;
      expect(result.made).toHaveLength(0);
      expect.soft(result.doubtful.map((p) => p.partId).sort()).toEqual(doubtful);
    }
  }
});

// Copies in one instance share a maker. Each must follow its own seed if the
// seeds cross, even if the synced file is reversed. Redrawn seeds are unknown.
it.each(["two regions", "a region and its copy", "two independent sketches"])(
  "pairs pattern siblings by seed from %s",
  (kind) => {
    const separate = kind === "two independent sketches";
    const row = (swap: boolean, second = "other") => {
      const [sketch, extrude] = disc("Pair", 0, swap ? "15 mm" : "10 mm");
      const [other, seed] = disc("Copy", 0, swap ? "15 mm" : "10 mm");
      const circle = sketch!.entities![0]!;
      const at = (entityId: string, xCenter: number) => ({
        ...circle,
        entityId,
        geometry: { ...circle.geometry, xCenter },
      });
      const copied = kind === "a region and its copy";
      const first = at("round", swap ? 0.03 : 0);
      const copy = {
        btType: "BTMFeature-134",
        featureId: "Copy",
        featureType: "transform",
        name: "Copy",
        suppressed: false,
        parameters: [
          query("entities", bodyOf("Pair")),
          choice("transformType", "TransformType", "TRANSLATION_DISTANCE"),
          query("transformDirection", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
          { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: "30 mm" },
          flag("oppositeDirection", swap),
          flag("makeCopy", true),
        ],
      };
      return [
        {
          ...sketch,
          entities: copied
            ? [{ ...first, entityId: second }]
            : separate
              ? [first]
              : [first, at(second, swap ? 0 : 0.03)],
        },
        extrude!,
        ...(copied ? [copy] : []),
        ...(separate ? [{ ...other, entities: [at(second, swap ? 0 : 0.03)] }, seed!] : []),
        repeatPair(
          copied || separate ? `qUnion([${bodyOf("Pair")}, ${bodyOf("Copy")}])` : bodyOf("Pair"),
        ),
      ];
    };
    const before = row(false);
    const from = readShapeFile(asOnshape(before));
    const x = (part: CadModelHeader["parts"][number]) => Math.round(part.transform[12]! * 1000);
    const onshape = joinParts(
      from.header.parts.toReversed().map((part) => ({
        from,
        part: { ...part, partId: "J" + x(part) },
      })),
    )!;
    const base = { ...given(before), onshape };
    const prepared = structuredClone(builder().prepare("test", base));
    const edit = builder().buildPartly(given(row(true)), base, prepared)!;
    expect(edit.made).toHaveLength(6);
    for (const part of readShapeFile(edit.file!).header.parts) {
      const start = Math.round(x(part) / 100) * 100;
      const was = x(part) === start ? start + 30 : start;
      expect(edit.made.find((one) => one.partId === part.partId)?.syncedPartId).toBe("J" + was);
    }
    const redrawn = builder().buildPartly(given(row(true, "new")), base, prepared)!;
    expect(redrawn.made).toHaveLength(6);
    // Redrawing one seed must not erase another sketch's proven copies.
    expect(redrawn.made.flatMap((p) => p.syncedPartId ?? []).sort()).toEqual(
      separate ? ["J0", "J100", "J200"] : [],
    );
    if (separate) {
      const resized = row(false, "new");
      resized[1] = disc("Pair", 0, "15 mm")[1]!;
      const partial = builder().buildPartly(given(resized), base, prepared)!;
      expect(partial.made.flatMap((p) => p.syncedPartId ?? []).sort()).toEqual([
        "J0",
        "J100",
        "J200",
      ]);
      expect(partial.doubtful.map((p) => p.partId).sort()).toEqual(["J130", "J230", "J30"]);
    }
  },
);

// Switching an extrude to a different region keeps both the sketch ids and the body count.
// A different source curve contradicts the apparent one-to-one match.
it("does not transfer a single occurrence when the selected sketch region changes", () => {
  const from = (index: number) => {
    const [sketch, extrude] = disc("One", 0, "10 mm");
    const circle = sketch!.entities![0]!;
    const other = { ...circle, entityId: "other", geometry: { ...circle.geometry, xCenter: 0.03 } };
    return [
      { ...sketch, entities: [circle, other] },
      {
        ...extrude,
        parameters: extrude!.parameters.map((parameter) =>
          parameter.parameterId === "entities"
            ? query(
                "entities",
                `qContainsPoint(qSketchRegion(makeId("OneSketch"), false), vector(${index * 30}, 0, 0) * millimeter)`,
              )
            : parameter,
        ),
      },
    ];
  };
  const before = from(0);
  const partly = builder().buildPartly(given(from(1)), {
    ...given(before),
    onshape: asOnshape(before),
  });
  expect(partly?.made).toHaveLength(1);
  expect(partly!.made[0]).not.toHaveProperty("syncedPartId");
});

it("does not place a new sketch outline in the old solid's occurrence", () => {
  const single = disc("Solo", 0, "10 mm");
  const [sketch, extrude] = disc("Solo", 30, "12 mm");
  const replacement = {
    ...sketch,
    entities: [{ ...sketch!.entities![0]!, entityId: "new-outline" }],
  };
  const partly = builder().buildPartly(given([replacement, extrude!]), {
    ...given(single),
    onshape: asOnshape(single),
  });
  expect(partly?.made).toHaveLength(1);
  expect(partly!.made[0]).not.toHaveProperty("syncedPartId");
});

it("skips incompatible meshes before measuring and keeps coincident matches ambiguous", async () => {
  const local = asOnshape(original);
  const synced = readShapeFile(onshape);
  const measure = vi.spyOn(await import("./shapeDifference.ts"), "measureModel");
  try {
    expect([...knownParts(local, onshape)]).toEqual([
      ["JA", "JA"],
      ["JB", "JB"],
    ]);
    const measured = measure.mock.calls.flatMap(([file, ours]) =>
      ours ? [] : readShapeFile(file).header.parts.map((p) => p.partId),
    );
    expect(measured).toEqual(["JA", "JB"]);
    const first = synced.header.parts[0]!;
    const duplicate = joinParts(
      [...synced.header.parts, { ...first, partId: "duplicate" }].map((part) => ({
        from: synced,
        part,
      })),
    )!;
    expect([...knownParts(local, duplicate)]).toEqual([["JB", "JB"]]);
    expect([...knownParts(duplicate, local)]).toEqual([["JB", "JB"]]);
    const cut = joinParts([{ from: synced, part: synced.header.parts[2]! }])!;
    measure.mockClear();
    expect(knownParts(local, cut).size).toBe(0);
    expect(measure).not.toHaveBeenCalled();
  } finally {
    measure.mockRestore();
  }
});

// A partial drawing must not mesh untouched solids again. A later edit is compared with the
// original, even if it changes a different solid or restores the entire original.
it("meshes only replacements and keeps the other synced parts", () => {
  const worker = builder();
  const base = { ...given(here), onshape };
  const prepared = worker.prepare("test", base);
  const mesh = vi.spyOn(engine, "tessellate");
  try {
    for (const id of ["A", "B", null]) {
      const result = worker.buildPartly(given(id ? changed(id, "14 mm") : here), base, prepared);
      expect(result?.made.map((part) => part.syncedPartId)).toEqual(id ? [`J${id}`] : []);
      expect(readShapeFile(result!.file!).header.parts).toHaveLength(3);
      const drawn = mesh.mock.results.flatMap((entry) =>
        entry.type === "return" ? entry.value.map((body) => body.bodyId) : [],
      );
      expect(drawn).toEqual(result!.made.map((part) => part.partId));
      mesh.mockClear();
    }
  } finally {
    mesh.mockRestore();
  }
});

// A second edit must still include the first replacement. Reusing by ID can show an old
// depth, while indexing solely by ID loses an unchanged mesh when earlier features vanish.
it("keeps the previous drawing's unchanged triangles but rebuilds its current picks", () => {
  const worker = builder();
  const base = { ...given(here), onshape };
  const prepared = worker.prepare("test", base);
  const mesh = vi.spyOn(engine, "tessellate");
  try {
    const draw = (features: ReadonlyArray<object>) => {
      const input = given(features);
      const cold = builder().buildPartly(input, base, prepared);
      mesh.mockClear();
      const warm = worker.buildPartly(input, base, prepared);
      expect(warm?.file).toBeDefined();
      expect(warm).toEqual(cold);
      const result = mesh.mock.results.at(-1);
      if (result?.type !== "return") throw new Error("No drawing");
      return result.value;
    };
    const b = changed("B", "14 mm");
    const [first] = draw(b);
    const both = changed("A", "12 mm", b);
    const [a, second] = draw(both);
    expect(second!.groups === first!.groups).toBe(true);
    const [edited, third] = draw(changed("A", "13 mm", both));
    expect(edited!.bodyId).toBe(a!.bodyId);
    expect(edited!.groups === a!.groups).toBe(false);
    expect(third!.groups === first!.groups).toBe(true);
    const [shifted] = draw(b.slice(2));
    expect(shifted!.bodyId).not.toBe(first!.bodyId);
    expect(shifted!.groups === first!.groups).toBe(true);
  } finally {
    mesh.mockRestore();
  }
});

// The worker can confuse an implicit custom-feature read with an explicit size
// dependency, a missing standard input, or an unverified body in a cut's scope.
// Exercise both a warm build and a worker restarted from the saved comparison.
const opaque = custom({
  btType: "BTMFeature-134",
  featureId: "Opaque",
  featureType: "externalFeature",
  name: "From a studio",
  suppressed: false,
  parameters: [],
});
const resized = (features: object[], synced: Uint8Array, missing = false) => {
  const size = (value: string) => ({
    ...given(features),
    variables: [
      { name: "depth", value },
      ...(missing ? [{ name: "gap", value: null, mayChange: true as const }] : []),
    ],
  });
  const base = { ...size("0.01 meter"), onshape: synced };
  const next = size("0.012 meter");
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const warm = worker.buildPartly(next, base, prepared);
  const cold = builder().buildPartly(next, base, structuredClone(prepared));
  expect(cold?.level).toBe(warm?.level);
  return warm;
};

it("distinguishes a complete size edit from one waiting only on a custom feature", () => {
  const a = disc("A", 0, "#depth");
  const synced = asOnshape(disc("A", 0, "10 mm"));
  expect(resized(a, synced)?.level).toBe("proven");
  const likely = resized([opaque, ...a], synced);
  expect(likely?.level).toBe("probable");
  expect(likely?.made).toMatchObject([{ syncedPartId: "JA" }]);
  expect(likely?.features[0]?.status).toBe("NOT_BUILT");
  expect(resized([opaque, ...a], synced, true)?.level).toBeUndefined();
});

// Someone's feature may set the size that a text of it names. Then its value isn't known here any more,
// but the feature may as well have left it alone: what uses the size later must not pass for unchanged.
describe("a size that a skipped feature has the name of", () => {
  const named = (text: string, { on = bodyOf("B") as string | null, id = "Label" } = {}) =>
    custom({
      ...opaque,
      featureId: id,
      featureType: "label",
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "text", value: text },
        ...(on === null ? [] : [query("on", on)]),
      ],
    });
  const sets = (expression: string, name = "size") => ({
    btType: "BTMFeature-134",
    featureId: "Again",
    featureType: "assignVariable",
    name: "#" + name,
    suppressed: false,
    parameters: [
      choice("mode", "VariableMode", "ASSIGNED"),
      { btType: "BTMParameterString-149", parameterId: "name", value: name },
      choice("variableType", "VariableType", "LENGTH"),
      { btType: "BTMParameterQuantity-147", parameterId: "lengthValue", expression },
    ],
  });
  /** A follows another size, so that there is something to draw. E or a hole in B uses `#size`. */
  const edited = (
    between: object[],
    { now = "-0.004 meter", last = disc("E", 60, "-#size * 3") as object[] } = {},
  ) => {
    const plain = [...disc("A", 30, "10 mm"), ...disc("B", 0, "20 mm")];
    const rows = (a: string) => [...disc("A", 30, a), ...plain.slice(2), ...between, ...last];
    const at = (size: string, other: string) => ({
      ...given(rows("#other")),
      variables: [
        { name: "size", value: size },
        { name: "other", value: other },
      ],
    });
    const drawn = last.length && "featureId" in last[1]! && last[1].featureId === "E";
    const synced = asOnshape([
      ...plain,
      ...(drawn ? disc("E", 60, "9 mm") : disc("Bore", -3, "20 mm", { cuts: "B", radius: 1 })),
    ]);
    const partly = builder().buildPartly(at(now, "0.012 meter"), {
      ...at("-0.003 meter", "0.01 meter"),
      onshape: synced,
    });
    expect(partly?.made.map((p) => p.syncedPartId)).toContain("JA");
    return {
      rebuilt: partly?.made.flatMap((p) => (p.syncedPartId === "JA" ? [] : [p.syncedPartId])),
      doubtful: partly?.doubtful.map((p) => p.name),
    };
  };
  const doubted = { rebuilt: [], doubtful: ["Part E"] };
  const quiet = { rebuilt: [], doubtful: [] };

  it.each([
    ["with a pick", [named("size")], doubted],
    ["without one", [named("size", { on: null })], doubted],
    ["and another text", [named("plate")], { rebuilt: ["JE"], doubtful: [] }],
    ["twice", [named("size"), named("size", { id: "Next" })], doubted],
    // The size that counts is the one that is set last, and that is the same.
    ["and then set again", [named("size"), sets("-3 mm")], quiet],
    ["and then set again from it", [sets("#size"), named("size")], doubted],
    // Onshape rolls back a row that fails, and the size stays what it was.
    [
      "by a variable that fails",
      [
        {
          ...sets("#nowhere"),
          parameters: [...sets("#nowhere").parameters, query("on", bodyOf("B"))],
        },
      ],
      doubted,
    ],
  ] as const)("doubts what uses it later (%s)", (_, between, expected) => {
    expect(edited([...between])).toEqual(expected);
  });

  it("doubts nothing when the size is the same, also written differently", () => {
    for (const now of ["-0.003 meter", "-3.0e-3 meter"])
      expect(edited([named("size")], { now })).toEqual(quiet);
  });

  it("doubts what uses another size that is worked out from it", () => {
    const last = disc("E", 60, "-#twice * 1.5");
    expect(edited([named("size"), sets("2 * #size", "twice")], { last })).toEqual(doubted);
  });

  it("doubts a part by a sketch that uses it", () => {
    const hole = (between: object[]) => {
      const [sketch, cut] = located(-3, "#size");
      const scoped = cut!.parameters.map((p) =>
        p.parameterId === "booleanScope" ? query("booleanScope", bodyOf("B")) : p,
      );
      return edited(between, { last: [sketch!, { ...cut!, parameters: scoped }] });
    };
    expect(hole([named("size")]).doubtful).toContain("Part B");
  });
});

it("withholds the exception for changed failed inputs or an unmatched changed part", () => {
  const a = disc("A", 0, "#depth");
  const synced = asOnshape(disc("A", 0, "10 mm"));
  const dependent = {
    btType: "BTMParameterQuantity-147",
    parameterId: "length",
    expression: "#depth",
  };
  expect(resized([...a, { ...opaque, parameters: [dependent] }], synced)?.level).toBeUndefined();
  const failed = {
    ...opaque,
    namespace: "",
    featureType: "extrude",
    parameters: [query("entities", bodyOf("A"))],
  };
  expect(resized([opaque, ...a, failed], synced)?.level).toBeUndefined();
  const wrong = asOnshape([...disc("A", 0, "10 mm"), ...disc("B", 30, "20 mm")]);
  const sizeEdit = [opaque, ...a, ...disc("B", 30, "#depth")];
  const partial = resized(sizeEdit, wrong);
  expect(partial?.made).toHaveLength(1);
  expect(partial?.level).toBeUndefined();
});

it("checks all cut targets, including a mismatched part outside the local cutter", () => {
  const synced = asOnshape([...disc("A", 0, "10 mm"), ...disc("B", 30, "20 mm")]);
  const solids = [opaque, ...disc("A", 0, "10 mm"), ...disc("B", 30, "25 mm")];
  const cut = (cuts: string) => disc("Hole", 0, "#depth / 2", { cuts, radius: 2 });
  const withCut = asOnshape([
    ...disc("A", 0, "10 mm"),
    ...disc("B", 30, "20 mm"),
    ...disc("Hole", 0, "5 mm", { cuts: "A", radius: 2 }),
  ]);
  expect(resized([...solids, ...cut("A")], withCut)?.level).toBe("probable");
  expect(resized([...solids, ...cut("all")], withCut)?.level).toBeUndefined();
  expect(resized([...solids, ...cut("A")], synced)?.level).toBeUndefined();
});

// A constant tool cuts each target separately. A change to the other target
// must not infect it, but a change to the tool must block both.
it("checks the tool and the unmatched target independently in a multi-part cut", () => {
  const drill = (depth: string) => {
    const [sketch, cut] = disc("Drill", 0, depth, { cuts: "A", radius: 2 });
    return [
      sketch!,
      {
        ...cut,
        parameters: cut!.parameters.map((p) =>
          p.parameterId === "booleanScope"
            ? query("booleanScope", `qUnion([${bodyOf("A")}, ${bodyOf("B")}])`)
            : p,
        ),
      },
    ];
  };
  const synced = asOnshape([...disc("A", 0, "10 mm"), ...disc("B", 30, "20 mm"), ...drill("5 mm")]);
  const bodies = [opaque, ...disc("A", 0, "#depth"), ...disc("B", 30, "25 mm")];
  expect(resized([...bodies, ...drill("5 mm")], synced)?.level).toBe("probable");
  expect(resized([...bodies, ...drill("#depth / 2")], synced)?.level).toBeUndefined();
});

// A changing cutter can leave a thin local solid unchanged and still deepen
// the blind hole on the thicker synced version. A miss can hide the same change.
it.each([
  ["overshoots the local part", 30, "B"],
  ["misses the local part", 40, "B"],
  ["misses everything with default scope", 40, "all"],
] as const)("rejects a deeper cut that %s", (_, x, scope) => {
  const synced = asOnshape([
    ...disc("A", 0, "10 mm"),
    ...disc("B", x, "20 mm"),
    ...disc("Hole", x, "10 mm", { cuts: "B", radius: 2 }),
  ]);
  const result = resized(
    [
      opaque,
      ...disc("A", 0, "#depth"),
      ...disc("B", 30, "8 mm"),
      ...disc("Hole", x, "#depth", { cuts: scope, radius: 2 }),
    ],
    synced,
  );
  expect(result?.made).toHaveLength(1);
  expect(result?.level).toBeUndefined();
});

// The default scope includes all solids even if the flag is absent. The
// synced plate starts just past the old cutter, the local one past both.
it("withholds a cut with omitted scope that can reach an unmatched plate", () => {
  const list = (start: string, depth: string) => {
    const [sketch, cut] = disc("Hole", 30, depth, { cuts: "all", radius: 2 });
    return [
      ...disc("A", 0, depth),
      ...disc("B", 30, "8 mm"),
      {
        btType: "BTMFeature-134",
        featureId: "Move",
        featureType: "transform",
        name: "Move",
        suppressed: false,
        parameters: [
          query("entities", bodyOf("B")),
          choice("transformType", "TransformType", "TRANSLATION_DISTANCE"),
          query("transformDirection", TOP),
          { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: start },
          flag("oppositeDirection", false),
          flag("makeCopy", false),
        ],
      },
      sketch!,
      { ...cut, parameters: cut!.parameters.filter((p) => p.parameterId !== "defaultScope") },
    ];
  };
  const synced = asOnshape(list("11 mm", "10 mm"));
  const result = resized([opaque, ...list("13 mm", "#depth")], synced);
  expect(result?.made).toMatchObject([{ syncedPartId: "JA" }]);
  expect(result?.level).toBeUndefined();
});

// A pick by creator still finds the same tool id after another feature moves
// the cutter. It misses the thin local target on both builds but would reach
// the thicker synced one only after the edit.
it("checks the tool as a boolean found it after an intervening move", () => {
  const list = (height: string, travel: string) => [
    ...disc("Target", 30, height),
    ...disc("Tool", 30, "10 mm", { radius: 2 }),
    {
      btType: "BTMFeature-134",
      featureId: "Move",
      featureType: "transform",
      name: "Move",
      suppressed: false,
      parameters: [
        query("entities", bodyOf("Tool")),
        choice("transformType", "TransformType", "TRANSLATION_DISTANCE"),
        query("transformDirection", TOP),
        { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: travel },
        flag("oppositeDirection", false),
        flag("makeCopy", false),
      ],
    },
    {
      btType: "BTMFeature-134",
      featureId: "Cut",
      featureType: "booleanBodies",
      name: "Cut",
      suppressed: false,
      parameters: [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        query("tools", bodyOf("Tool")),
        query("targets", bodyOf("Target")),
        flag("keepTools", true),
      ],
    },
  ];
  const synced = asOnshape(list("20 mm", "21 mm"));
  const result = resized([opaque, ...list("8 mm", "41 mm - 2 * #depth")], synced);
  expect(result?.made).toMatchObject([{ syncedPartId: "JTool" }]);
  expect(result?.level).toBeUndefined();
});

// Copying an entire new solid cannot cut an unrelated unmatched part. A
// reapplication, a different set of instances or an unknown seed is not that proof.
it.each([
  "depth",
  "angle",
  "unknown seed",
  "count",
  "reapply",
  "later cut",
  "deleted seed",
  "coincident",
])("checks circular copies of a new solid with a change to %s", (kind) => {
  const pattern = (base: boolean, id: string) => ({
    btType: "BTMFeature-134",
    featureId: id,
    featureType: "circularPattern",
    name: id,
    suppressed: false,
    parameters: [
      choice("patternType", "PatternType", "FEATURE"),
      {
        btType: "BTMParameterFeatureList-1749",
        parameterId: "instanceFunction",
        featureIds: ["Axle"],
      },
      query("axis", 'sketchEntityQuery(makeId("HubSketch"), EntityType.EDGE, "round")'),
      {
        btType: "BTMParameterQuantity-147",
        parameterId: "angle",
        expression: base || kind === "depth" ? "80 deg" : "#depth / millimeter * 8 deg",
      },
      {
        btType: "BTMParameterQuantity-147",
        parameterId: "instanceCount",
        isInteger: true,
        expression: !base && kind === "count" ? "#depth / (2 mm) - 2" : "3",
      },
      flag("equalSpace", false),
      ...(kind === "reapply" ? [flag("fullFeaturePattern", true)] : []),
    ],
  });
  const list = (base: boolean) => [
    ...disc("Hub", 0, "10 mm"),
    ...disc("Unrelated", 80, base ? "7 mm" : "6 mm"),
    ...disc("Axle", 25, !base && kind === "depth" ? "#depth" : "10 mm"),
    pattern(base, "Ring"),
    ...(kind === "coincident" ? [pattern(true, "Fixed")] : []),
    ...(kind === "deleted seed"
      ? [
          {
            btType: "BTMFeature-134",
            featureId: "Drop",
            featureType: "deleteBodies",
            name: "Drop",
            suppressed: false,
            parameters: [query("entities", bodyOf("Axle"))],
          },
        ]
      : []),
    ...(kind === "later cut" ? disc("Cut", 25, "2 mm", { cuts: "Axle", radius: 1 }) : []),
  ];
  const from = readShapeFile(asOnshape(list(true)));
  const parts = kind === "coincident" ? from.header.parts.toReversed() : from.header.parts;
  const synced = joinParts(
    parts.flatMap((part, i) =>
      kind === "unknown seed" && part.partId === "JAxle"
        ? []
        : [{ from, part: { ...part, partId: "P" + i } }],
    ),
  )!;
  const result = resized([opaque, ...list(false)], synced);
  expect(result?.features.at(-1)?.status).toBe(kind === "unknown seed" ? "NOT_BUILT" : "OK");
  const expected = kind === "depth" || kind === "angle" || kind === "later cut";
  expect(result?.level).toBe(expected ? "probable" : undefined);
  if (expected) {
    const ids = result!.made.map((part) => part.syncedPartId);
    expect(ids).not.toContain(undefined);
    expect(new Set(ids).size).toBe(kind === "depth" ? 3 : 2);
  }
});

// The pattern changes angle while its seed stays put. The repeated cuts
// must all stay on matched solids, including targets they miss locally.
it.each(["plate", "extra target", "default scope", "changed count"])(
  "checks every reapplication of two circular cuts with %s",
  (scope) => {
    const list = (angle: string, other: number, count = "3") => {
      const drill = (id: string, x: number) => {
        const [sketch, cut] = disc(id, x, "5 mm", {
          cuts: scope === "default scope" && id === "Outer" ? "all" : "A",
          radius: 1,
        });
        if (scope !== "extra target" || id !== "Outer") return [sketch!, cut!];
        return [
          sketch!,
          {
            ...cut,
            parameters: cut!.parameters.map((p) =>
              p.parameterId === "booleanScope"
                ? query("booleanScope", `qUnion([${bodyOf("A")}, ${bodyOf("B")}])`)
                : p,
            ),
          },
        ];
      };
      return [
        ...disc("A", 0, "10 mm", { radius: 50 }),
        ...disc("B", 90, "10 mm", { radius: other }),
        ...drill("Inner", 10),
        ...drill("Outer", 20),
        {
          btType: "BTMFeature-134",
          featureId: "Ring",
          featureType: "circularPattern",
          name: "Ring",
          suppressed: false,
          parameters: [
            choice("patternType", "PatternType", "FEATURE"),
            {
              btType: "BTMParameterFeatureList-1749",
              parameterId: "instanceFunction",
              featureIds: ["Inner", "Outer"],
            },
            query("axis", 'sketchEntityQuery(makeId("ASketch"), EntityType.EDGE, "round")'),
            { btType: "BTMParameterQuantity-147", parameterId: "angle", expression: angle },
            {
              btType: "BTMParameterQuantity-147",
              parameterId: "instanceCount",
              expression: count,
              isInteger: true,
            },
            flag("equalSpace", false),
            flag("fullFeaturePattern", true),
          ],
        },
      ];
    };
    const synced = asOnshape(list("100 deg", 8));
    const count = scope === "changed count" ? "#depth / (2 mm) - 2" : "3";
    const result = resized([opaque, ...list("#depth / millimeter * 10 deg", 5, count)], synced);
    expect(result?.features.at(-1)?.status).toBe("OK");
    expect(result?.made).toMatchObject([{ syncedPartId: "JA" }]);
    expect(result?.level).toBe(scope === "plate" ? "probable" : undefined);
  },
);

// The pattern itself has no scope. Its moving copy cuts A on both runs, but
// reaches B only at the synced radius and only after the size change.
it("withholds a feature pattern that repeats a cut on an unmatched solid", () => {
  const list = (radius: number, depth: string) => {
    const [sketch, cut] = disc("Drill", 0, "5 mm", { cuts: "A", radius: 2 });
    return [
      ...disc("A", 0, depth, { radius: 50 }),
      ...disc("B", 30, "8 mm", { radius }),
      sketch!,
      {
        ...cut,
        parameters: cut!.parameters.map((p) =>
          p.parameterId === "booleanScope"
            ? query("booleanScope", `qUnion([${bodyOf("A")}, ${bodyOf("B")}])`)
            : p,
        ),
      },
      {
        btType: "BTMFeature-134",
        featureId: "Row",
        featureType: "linearPattern",
        name: "Row",
        suppressed: false,
        parameters: [
          choice("patternType", "PatternType", "FEATURE"),
          {
            btType: "BTMParameterFeatureList-1749",
            parameterId: "instanceFunction",
            featureIds: ["DrillSketch", "Drill"],
          },
          query("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
          {
            btType: "BTMParameterQuantity-147",
            parameterId: "distance",
            expression: depth + " * 5 - 38 mm",
          },
          {
            btType: "BTMParameterQuantity-147",
            parameterId: "instanceCount",
            expression: "2",
            isInteger: true,
          },
          flag("oppositeDirection", false),
          flag("isCentered", false),
          flag("hasSecondDir", false),
          flag("fullFeaturePattern", true),
        ],
      },
    ];
  };
  const result = resized([opaque, ...list(5, "#depth")], asOnshape(list(8, "10 mm")));
  expect(["OK", "INFO"]).toContain(result?.features.at(-1)?.status);
  expect(result?.made).toMatchObject([{ syncedPartId: "JA" }]);
  expect(result?.level).toBeUndefined();
});

// A reapplied feature evaluates its definition again, after another assignment.
// Its own result is unchanged and the copy cuts through the thin local part at both depths.
it.each(["extrude", "hole", "miss", "mirror"])(
  "checks a reapplied %s after a variable was reassigned",
  (kind) => {
    const mirror = kind === "mirror";
    const variable = (id: string, expression: string) => ({
      btType: "BTMFeature-134",
      featureId: id,
      featureType: "assignVariable",
      name: id,
      suppressed: false,
      parameters: [
        choice("mode", "VariableMode", "ASSIGNED"),
        choice("variableType", "VariableType", "LENGTH"),
        { btType: "BTMParameterString-149", parameterId: "name", value: "cut" },
        { btType: "BTMParameterQuantity-147", parameterId: "lengthValue", expression },
      ],
    });
    const drill =
      kind === "extrude"
        ? disc("Drill", 0, "#cut", { cuts: "B", radius: 2 })
        : [
            {
              btType: "BTMSketch-151",
              featureId: "DrillSketch",
              featureType: "newSketch",
              name: "Spot",
              suppressed: false,
              parameters: [query("sketchPlane", TOP)],
              constraints: [],
              entities: [
                {
                  btType: "BTMSketchPoint-158",
                  entityId: "spot",
                  isConstruction: true,
                  x: mirror ? 0.005 : 0,
                  y: 0,
                },
              ],
            },
            {
              btType: "BTMFeature-134",
              featureId: "Drill",
              featureType: "hole",
              name: "Drill",
              suppressed: false,
              parameters: [
                flag("isV2", true),
                choice("holeVersion", "HoleVersion", "V3"),
                choice("unitsSystem", "UnitsSystem", "METRIC"),
                choice("styleV2", "HoleStyle", "SIMPLE"),
                choice("endStyleV2", "HoleEndStyleV2", "BLIND"),
                choice("startStyle", "HoleStartStyle", "SKETCH"),
                choice("tipAngleStyle", "TipAngleStyle", "FLAT"),
                flag("oppositeDirection", true),
                {
                  btType: "BTMParameterQuantity-147",
                  parameterId: "holeDiameterV3",
                  expression: "4 mm",
                },
                {
                  btType: "BTMParameterQuantity-147",
                  parameterId: "holeDepthV3",
                  expression: "#cut",
                },
                query(
                  "locations",
                  'qBodyType(qCreatedBy(makeId("DrillSketch"), EntityType.VERTEX), BodyType.POINT)',
                ),
                query("scope", bodyOf("B")),
                {
                  btType: "BTMParameterLookupTablePath-1419",
                  parameterId: "isoHoleTableEx",
                  value: { size: "4", holeType: "Drilled" },
                },
                {
                  btType: "BTMParameterQuantity-147",
                  parameterId: "tappedDepthV3",
                  expression: "2 mm",
                },
              ],
            },
          ];
    const list = (thickness: string, depth: string) => [
      ...disc("A", 60, depth),
      ...disc("B", 0, thickness, { radius: kind === "miss" && thickness === "8 mm" ? 5 : 30 }),
      variable("Before", "5 mm"),
      ...drill,
      variable("After", depth),
      {
        btType: "BTMFeature-134",
        featureId: "Row",
        featureType: mirror ? "mirror" : "linearPattern",
        name: "Row",
        suppressed: false,
        parameters: [
          choice("patternType", mirror ? "MirrorType" : "PatternType", "FEATURE"),
          {
            btType: "BTMParameterFeatureList-1749",
            parameterId: "instanceFunction",
            featureIds: mirror ? ["Drill"] : ["DrillSketch", "Drill"],
          },
          ...(mirror
            ? [query("mirrorPlane", 'qCreatedBy(makeId("Right"), EntityType.FACE)')]
            : [
                query("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
                {
                  btType: "BTMParameterQuantity-147",
                  parameterId: "distance",
                  expression: "10 mm",
                },
                {
                  btType: "BTMParameterQuantity-147",
                  parameterId: "instanceCount",
                  expression: "2",
                  isInteger: true,
                },
                flag("oppositeDirection", false),
                flag("isCentered", false),
                flag("hasSecondDir", false),
                flag("fullFeaturePattern", true),
              ]),
        ],
      },
    ];
    const result = resized([opaque, ...list("8 mm", "#depth")], asOnshape(list("20 mm", "10 mm")));
    expect(["OK", "INFO"]).toContain(result?.features.at(-1)?.status);
    expect(result?.made).toMatchObject([{ syncedPartId: "JA" }]);
    expect(result?.level).toBeUndefined();
  },
);

// A saved union of the swept sides of A and Gone (both from circles called "round").
const moveFaceExample = () => {
  const packed =
    "&1b6$eJxlkN1Og0AQhV9mvCxhKbRwuYW1Ei2tMxjTq2bpbtqNCghLtG9vdmtME+/m5+TMd+ZulcDzpIfLJqIMPl1VX3q9yq5TV1MCL1W5rUjCODVOYvTIozzcJMQiUGaUH405TdKari2klZxtov8bb8XmsMVyXVb86VCInagKUeV7yqAbzMm08n3kzBtrGN+0PZ5Fa429lIoSGLqpVSRB+5GnlCD+GopBFGtBDZzNaLtf9hRyFLx2+A10vR48S6lWEZSKM1oGC+DkT32ZQW97DEkBPYo6fziIqi7rPWb5kWK457nABo+ocsY4IxZkwLtefNthUhpDkkCvYlcfnNBlwLl7BMaY4OKaCpeYYoby1kYGMzaHddfqKwWGyELMkCW3qjiYsdSr3D79AamdjL0=";
  const b = disc("B", 30, "20 mm");
  const solid = (radius: number) => asOnshape([...disc("A", 0, "10 mm", { radius }), ...b]);
  const synced = solid(6);
  const example = (ids = ["side"], extra: object[] = []) => {
    const pick = query("moveFaces", `qCompressed(1.0,"${packed}",id)`);
    return given([
      ...disc("A", 0, "#depth"),
      ...b,
      ...extra,
      {
        btType: "BTMFeature-134",
        featureType: "moveFace",
        featureId: "Offset",
        name: "Offset",
        suppressed: false,
        parameters: [
          choice("moveFaceType", "MoveFaceType", "OFFSET"),
          { ...pick, queries: [{ ...pick.queries[0], deterministicIds: ids }] },
          { btType: "BTMParameterQuantity-147", parameterId: "offsetDistance", expression: "1 mm" },
          flag("oppositeDirection", false),
        ],
      },
    ]);
  };
  return { example, solid, synced };
};

// Opening primes the first worker. A strict check can replace it, leaving
// only the retried comparison to prepare the next worker for the edit.
it.each([
  { draft: "test", reruns: 0 },
  { draft: "another", reruns: 1 },
])("reuses a dropped trial's history only in the preparing chat ($draft)", ({ draft, reruns }) => {
  const { example, synced } = moveFaceExample();
  const input = example();
  // The extrusion is present, but the worker cannot build its swept side.
  const features = decodeFeatures(input.features.map((f) => (f.featureId === "A" ? custom(f) : f)));
  const before = {
    ...input,
    features,
    variables: [{ name: "depth", value: "0.01 meter" }],
    onshape: synced,
    okMoves: [features.at(-1)!.featureId],
  };
  // The same pick succeeds when A can be built.
  const valid = { ...before, features: input.features };
  const saved = builder().prepare("test", valid);
  expect(saved.moves?.size).toBe(1);
  // Before the mesh arrives, try the moves allowed by the feature statuses.
  // After matching, only use moves that survived the comparison.
  for (const [checked, reused] of [
    [undefined, true],
    [{}, false],
    [saved, true],
  ] as const) {
    const executed: string[] = [];
    const restored = makeBuilder(runtime, {
      onFeature: (id) => executed.push(id),
      onDrawing: () => {},
    });
    restored.prime(valid, checked);
    expect(executed).toContain("ASketch");
    executed.length = 0;
    restored.buildPartly({ ...valid, draft }, valid, saved);
    expect(executed.includes("ASketch")).toBe(!reused);
    const resized = { ...input, draft, variables: [{ name: "depth", value: "0.012 meter" }] };
    const warm = restored.buildPartly(resized, valid, saved);
    expect(warm?.made).toMatchObject([{ syncedPartId: "JA" }]);
    expect(warm?.file).toEqual(builder().buildPartly(resized, valid, saved)?.file);
  }
  const first = builder();
  first.prime(before);
  first.prepare("test", before, true);

  const ran: string[] = [];
  const replacement = makeBuilder(runtime, {
    onFeature: (id) => ran.push(id),
    onDrawing: () => {},
  });
  const base = replacement.prepare("test", before, true);
  expect(base.moves).toBeUndefined();
  expect(ran).toContain("ASketch");
  ran.length = 0;
  const edit = { ...given(changed("B", "21 mm", features)), draft, variables: before.variables };
  // The mesh can arrive after speculation has started. A saved decision
  // dropping a trial must still prepare the strict list for the first edit.
  const opened = makeBuilder(runtime, {
    onFeature: (id) => ran.push(id),
    onDrawing: () => {},
  });
  opened.prime(before);
  opened.prime(before, base);
  ran.length = 0;
  const restored = opened.buildPartly(edit, before, base);
  expect(ran).not.toContain("ASketch");
  ran.length = 0;
  const result = replacement.buildPartly(edit, before, base);
  expect(restored?.file).toEqual(result?.file);
  expect(result?.made).toMatchObject([{ syncedPartId: "JB" }]);
  expect(result?.file).toEqual(builder().buildPartly(edit, before, base)?.file);
  expect(ran.filter((id) => id === "B")).toHaveLength(1);
  expect(ran.filter((id) => id === "ASketch")).toHaveLength(reruns);
});

// The synced disc has already been offset. A second disc keeps a comparison possible
// even if the first is wrong. Missing evidence must not authorize a partial move.
it("drops a deleted creator only for an OK move that matches the synced part", () => {
  const { example, solid, synced } = moveFaceExample();
  const trial = (input: ReturnType<typeof example>, onshape = synced, ok = true) => {
    const before = {
      ...input,
      variables: [{ name: "depth", value: "0.01 meter" }],
      onshape,
      okMoves: ok ? [input.features.at(-1)!.featureId] : [],
    };
    const after = { ...input, variables: [{ name: "depth", value: "0.012 meter" }] };
    const worker = builder();
    const base = worker.prepare("test", before);
    const warm = worker.buildPartly(after, before, base);
    const cold = builder().buildPartly(after, before, structuredClone(base));
    expect(cold?.features).toEqual(warm?.features);
    expect(cold?.made).toEqual(warm?.made);
    return warm;
  };
  const valid = trial(example());
  expect(valid?.features.at(-1)?.status).toBe("OK");
  expect(valid?.made).toMatchObject([{ syncedPartId: "JA" }]);
  for (const result of [
    trial(example(), synced, false),
    trial(example(), solid(7)),
    trial(example(["side", "other"])),
    trial(example(["side"], [{ ...disc("Gone", 60, "5 mm")[1], suppressed: true }])),
  ]) {
    expect(result?.features.at(-1)?.status).toBe("NOT_BUILT");
    expect(result?.level).toBeUndefined();
  }

  // A feature edit must use the strict picks but should only prepare that
  // comparison once. Coming back to a size edit still needs the checked offset.
  const ran: string[] = [];
  const worker = makeBuilder(runtime, { onFeature: (id) => ran.push(id), onDrawing: () => {} });
  const input = example();
  const before = {
    ...input,
    variables: [{ name: "depth", value: "0.01 meter" }],
    onshape: synced,
    okMoves: [input.features.at(-1)!.featureId],
  };
  const base = worker.prepare("test", before);
  for (const depth of ["21 mm", "22 mm"]) {
    ran.length = 0;
    const next = { ...given(changed("B", depth, input.features)), variables: before.variables };
    const result = worker.buildPartly(next, before, base);
    expect(result?.features.at(-1)?.status).toBe("NOT_BUILT");
    expect(result?.made).toMatchObject([{ syncedPartId: "JB" }]);
    if (depth === "22 mm") expect(ran.filter((id) => id === "B")).toHaveLength(1);
  }
  const size = { ...input, variables: [{ name: "depth", value: "0.012 meter" }] };
  expect(worker.buildPartly(size, before, base)?.features.at(-1)?.status).toBe("OK");
});

// Compare placements and surfaces against full FeatureScript replay. A move keeps
// the original pick, a copy has its own, and a pattern must not repeat its seed.
it("places whole-body moves, copies and centered rows like a full replay", () => {
  const seed = disc("Pin", 10, "8 mm");
  const from = withPartDetails(asOnshape(seed), (p) => p, {
    solids: ["JPin"],
    createdBy: { Pin: ["JPin"] },
  });
  const amount = (parameterId: string, expression: string) => ({
    btType: "BTMParameterQuantity-147",
    parameterId,
    expression,
  });
  const transform = (featureId: string, id: string, type: string, values: object[]) => ({
    btType: "BTMFeature-134",
    featureId,
    name: featureId,
    featureType: "transform",
    suppressed: false,
    parameters: [
      query("entities", bodyOf(id)),
      choice("transformType", "TransformType", type),
      ...values,
    ],
  });
  const move = transform("Move", "Pin", "TRANSLATION_3D", [
    amount("dx", "1 in"),
    amount("dy", "-13 mm"),
    amount("dz", "2 cm"),
    flag("makeCopy", false),
  ]);
  const duplicate = transform("Duplicate", "Pin", "COPY", []);
  const shift = transform("Shift", "Duplicate", "TRANSLATION_DISTANCE", [
    query("transformDirection", 'qCreatedBy(makeId("Front"), EntityType.FACE)'),
    amount("distance", "40 mm"),
    flag("oppositeDirection", true),
    flag("makeCopy", false),
  ]);
  const copy = transform("Copy", "Pin", "TRANSLATION_DISTANCE", [
    query("transformDirection", TOP),
    amount("distance", "15 mm"),
    flag("makeCopy", true),
    flag("oppositeDirection", false),
  ]);
  const row = {
    btType: "BTMFeature-134",
    featureId: "Row",
    featureType: "linearPattern",
    name: "Row",
    suppressed: false,
    parameters: [
      choice("patternType", "PatternType", "PART"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      query("entities", bodyOf("Copy")),
      query("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      amount("distance", "20 mm"),
      { ...amount("instanceCount", "2"), isInteger: true },
      flag("oppositeDirection", false),
      flag("isCentered", true),
      flag("hasSecondDir", true),
      query("directionTwo", TOP),
      amount("distanceTwo", "30 mm"),
      { ...amount("instanceCountTwo", "2"), isInteger: true },
      flag("oppositeDirectionTwo", true),
      flag("isCenteredTwo", false),
    ],
  };
  const edits = [move, duplicate, shift, copy, row];
  const expected = asOnshape([...seed, ...edits]);
  const preview = previewBodies(from, decodeFeatures(edits));
  expect(preview?.made).toHaveLength(8);
  // A copy and the original share an origin even after a further move.
  // Only the copies have their own occurrence identity for interference.
  expect(new Set(Object.values(preview!.copies!)).size).toBe(7);
  expect(Object.keys(preview!.copies!).sort()).toEqual(
    preview!.made
      .filter((p) => !p.syncedPartId)
      .map((p) => p.partId)
      .sort(),
  );
  expect(readShapeFile(preview!.file).header.meshes).toHaveLength(1);
  expect(shapeDifference(preview!.file, expected)).toBeNull();
  expect(preview?.made.filter((part) => part.syncedPartId)).toMatchObject([
    { syncedPartId: "JPin" },
  ]);
  const remove = {
    btType: "BTMFeature-134",
    featureId: "remove",
    featureType: "deleteBodies",
    name: "Delete row",
    parameters: [query("entities", bodyOf("Row"))],
  };
  expect(previewBodies(from, decodeFeatures([...edits, remove]))?.made).toHaveLength(3);

  for (const unsupported of [
    { ...row, parameters: [...row.parameters, flag("skipInstances", true)] },
    {
      ...row,
      parameters: row.parameters.map((p) =>
        p.parameterId === "instanceCount" ? amount("instanceCount", "#count") : p,
      ),
    },
    transform("Unknown", "Pin", "TRANSLATION_DISTANCE", [
      query("transformDirection", bodyOf("Pin")),
      amount("distance", "1 mm"),
      flag("makeCopy", false),
    ]),
    transform("Scale", "Pin", "SCALE_UNIFORMLY", []),
  ])
    expect(previewBodies(from, decodeFeatures([move, copy, unsupported]))).toBeNull();
});

// All of these std constructors select A with just the part list and maker
// answers. A missing answer, unknown order or unavailable geometry must not
// turn into an empty exclusion and accidentally select another body.
it("evaluates standard body queries on the synced parts", () => {
  const from = withPartDetails(onshape, (p) => p, {
    solids: ["JA", "JB", "JC"],
    createdBy: { A: ["JA"], B: ["JB"], C: ["JC"] },
  });
  const [a, b, c] = ["A", "B", "C"].map(bodyOf);
  const except = (all: string) => `qSubtraction(${all}, qUnion([${b}, ${c}]))`;
  const remove = (pick: string) =>
    decodeFeatures([
      {
        btType: "BTMFeature-134",
        featureId: "remove",
        featureType: "deleteBodies",
        name: "Delete",
        parameters: [query("entities", pick)],
      },
    ]);
  // Withholding C must neither block A nor turn a selection of A and C into A.
  const sparse = { file: previewBodies(from, remove(c!))!.file, made: [], omittedPartIds: ["JC"] };
  const onlyB = previewBodies(from, remove(a!), [], sparse);
  expect(readShapeFile(onlyB!.file).header.parts.map((p) => p.partId)).toEqual(["JB"]);
  expect(previewBodies(from, remove("qAllSolidBodies()"), [], sparse)).toBeNull();
  expect(previewBodies(from, remove(a!), [], { file: sparse.file, made: [] })).toBeNull();
  for (const pick of [
    a!,
    except("qEverything(EntityType.BODY)"),
    except("qAllSolidBodies()"),
    except("qAllModifiableSolidBodies()"),
    except("qBodyType(qEverything(EntityType.BODY), BodyType.SOLID)"),
    `qEntityFilter(qCreatedBy(makeId("A")), EntityType.BODY)`,
    `qModifiableEntityFilter(${a})`,
    `qSketchFilter(${a}, SketchObject.NO)`,
    `qConstructionFilter(${a}, ConstructionObject.NO)`,
    `qUnion(qNothing(), ${a})`,
    `qIntersection(qAllSolidBodies(), ${a})`,
    `qSymmetricDifference(qUnion(${a}, ${b}), ${b})`,
    `qNthElement(qUnion(${b}, ${a}), -1)`,
    `qOwnerBody(${a})`,
    `qOwnedByBody(qAllSolidBodies(), ${a})`,
    `qOwnedByBody(${a}, EntityType.BODY)`,
  ]) {
    const result = previewBodies(from, remove(pick));
    expect(result, pick).not.toBeNull();
    expect(
      readShapeFile(result!.file).header.parts.map((p) => p.partId),
      pick,
    ).toEqual(["JB", "JC"]);
  }
  for (const pick of [
    "qNthElement(qAllSolidBodies(), 0)",
    "qAllNonMeshSolidBodies()",
    "qAllModifiableSolidBodiesNoMesh()",
    `qSubtraction(${a}, ${bodyOf("unknown")})`,
    `qLargest(${a})`,
  ]) {
    const reasons: string[] = [];
    expect(
      previewBodies(from, remove(pick), [], undefined, (_, message) => reasons.push(message)),
      pick,
    ).toBeNull();
    expect(reasons[0], pick).toMatch(/query|order|synced list/i);
  }
});
// A positive ordered distance can contradict a drawn point. Letting its cut through,
// losing an independent size, or carrying its warning over to a corrected sketch are
// all wrong. A movement driven only by changing a synced variable is intentional.
const located = (x: number, length: string, reverse = false) => {
  const [sketch, cut] = disc("Bore", x, "20 mm", { cuts: "Plate", radius: 1 });
  return [
    {
      ...sketch!,
      constraints: [
        {
          btType: "BTMSketchConstraint-2",
          constraintType: "DISTANCE",
          entityId: "across",
          parameters: [
            query(
              reverse ? "externalSecond" : "externalFirst",
              'qCreatedBy(makeId("Origin"), EntityType.VERTEX)',
            ),
            {
              btType: "BTMParameterString-149",
              parameterId: reverse ? "localFirst" : "localSecond",
              value: "round.center",
            },
            choice("direction", "DimensionDirection", "HORIZONTAL"),
            choice("alignment", "DimensionAlignment", "ALIGNED"),
            { btType: "BTMParameterQuantity-147", parameterId: "length", expression: length },
          ],
        },
      ],
    },
    cut!,
  ];
};
it("reports a flipped sketch and leaves its cut out while retaining the resized plate", () => {
  const start = disc("Plate", 0, "10 mm");
  const base = { ...given(start), onshape: asOnshape(start) };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const resized = disc("Plate", 0, "12 mm");
  const without = worker.buildPartly(given(resized), base, prepared)!;
  for (const reverse of [false, true, false]) {
    const result = worker.buildPartly(
      given([...resized, ...located(-3, "3 mm", reverse)]),
      base,
      prepared,
    )!;
    if (reverse) {
      expect(result.sketchMoves).toBeUndefined();
      expect(result.features.map((f) => f.status)).toEqual(["OK", "OK", "OK", "OK"]);
      expect(result.file).not.toEqual(without.file);
      continue;
    }
    expect(result.sketchMoves).toEqual([
      {
        featureId: "BoreSketch",
        entityId: "round",
        drawn: [-0.003, 0],
        solved: [expect.closeTo(0.003, 8), 0],
      },
    ]);
    expect(result.features.map((f) => f.status)).toEqual(["OK", "OK", "NOT_BUILT", "NOT_BUILT"]);
    expect(result.file).toEqual(without.file);
    expect(result.made).toMatchObject([{ syncedPartId: "JPlate" }]);
  }
});

it("distinguishes a changed sketch from a renamed sketch moved by a variable", () => {
  const part = disc("Plate", 0, "10 mm");
  const start = [...part, ...located(-3, "#offset")];
  const base = {
    ...given(start),
    variables: [{ name: "offset", value: "-0.003 meter" }],
    onshape: asOnshape([...part, ...located(-3, "-3 mm")]),
  };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const renamed = start.map((one) =>
    one.featureId === "BoreSketch" ? { ...one, name: "renamed" } : one,
  );
  const moved = worker.buildPartly(
    { ...given(renamed), variables: [{ name: "offset", value: "0.003 meter" }] },
    base,
    prepared,
  )!;
  expect(moved.sketchMoves).toBeUndefined();
  expect(moved.made).toMatchObject([{ syncedPartId: "JPlate" }]);
  const edited = worker.buildPartly(given([...part, ...located(-3, "3 mm")]), base, prepared)!;
  expect(edited.sketchMoves).toMatchObject([{ featureId: "BoreSketch", entityId: "round" }]);
  expect(edited.features.at(-1)?.status).toBe("NOT_BUILT");
});

// The old dependencies of a suppressed cut must not bring that cut back
// when its edited sketch is withheld. Keep both suppression and resizing.
it("keeps a dependent cut suppressed when a sketch edit is withheld", () => {
  const start = [...disc("Plate", 0, "10 mm"), ...located(-3, "3 mm", true)];
  const base = { ...given(start), onshape: asOnshape(start) };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const resized = disc("Plate", 0, "12 mm");
  const [sketch, cut] = located(-3, "3 mm");
  const result = worker.buildPartly(
    given([...resized, sketch!, { ...cut, suppressed: true }]),
    base,
    prepared,
  )!;
  expect(result.sketchMoves).toHaveLength(1);
  expect(result.features.at(-1)?.status).toBe("OK");
  expect(result.file).toEqual(worker.buildPartly(given(resized), base, prepared)?.file);
});

// A sketch line runs in the solved plane and in the direction the user drew.
// A non-unique or failed pick must leave the new seed alone.
it("uses the rebuilt sketch line for a part pattern and declines ambiguous axes", () => {
  const line = (entityId: string, dirX: number, dirY: number) => ({
    btType: "BTMSketchCurveSegment-155",
    entityId,
    startPointId: entityId + ".start",
    endPointId: entityId + ".end",
    startParam: 0,
    endParam: 0.02,
    geometry: { btType: "BTCurveGeometryLine-117", pntX: 0, pntY: 0, dirX, dirY },
  });
  const sketch = {
    btType: "BTMSketch-151",
    featureId: "Axis",
    featureType: "newSketch",
    name: "Axis",
    suppressed: false,
    parameters: [query("sketchPlane", 'qCreatedBy(makeId("Front"), EntityType.FACE)')],
    constraints: [],
    entities: [line("guide", 0, 1)],
  };
  const original = [...disc("Pin", 0, "10 mm"), sketch];
  const onshape = withPartDetails(asOnshape(original), (p) => ({ ...p, isSolid: true }), {
    solids: ["JPin"],
    createdBy: { Pin: ["JPin"] },
  });
  const base = { ...given(original), onshape };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const row = (reverse: boolean) => ({
    btType: "BTMFeature-134",
    featureId: "Row",
    featureType: "linearPattern",
    name: "Row",
    suppressed: false,
    parameters: [
      choice("patternType", "PatternType", "PART"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      query("entities", bodyOf("Pin")),
      query("directionOne", 'qCreatedBy(makeId("Axis"), EntityType.EDGE)'),
      { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: "30 mm" },
      {
        btType: "BTMParameterQuantity-147",
        parameterId: "instanceCount",
        expression: "3",
        isInteger: true,
      },
      flag("oppositeDirection", reverse),
      flag("isCentered", false),
      flag("hasSecondDir", false),
    ],
  });
  const resized = disc("Pin", 0, "15 mm");
  const show = (axis: object, reverse = false) =>
    worker.buildPartly(
      { ...given([...resized, axis]), bodyEdits: decodeFeatures([row(reverse)]) },
      base,
      prepared,
    )!;
  expect(previewBodies(onshape, decodeFeatures([row(false)]))).toBeNull();
  // A saved line has both its original sketch pick and a transient id.
  // The usual NEW operation is implicit in this form of the feature.
  const saved = row(false);
  const edge = query(
    "directionOne",
    'qCompressed(1.0,"%B5$QueryM5Sa$entityTypeBa$EntityTypeS4$EDGESb$historyTypeS8$CREATIONSb$operationIdB2$IdA1S4.6$AxiswireOpS9$queryTypeSd$SKETCH_ENTITYSe$sketchEntityIdS5$guide",id)',
  );
  const savedRow = {
    ...saved,
    parameters: saved.parameters
      .filter((p) => p.parameterId !== "operationType")
      .map((p) =>
        p.parameterId === "directionOne"
          ? { ...edge, queries: [{ ...edge.queries[0], deterministicIds: ["edge"] }] }
          : p.parameterId === "entities"
            ? query("entities", `qBodyType(qUnion([${bodyOf("Pin")}]), BodyType.SOLID)`)
            : p,
      ),
  };
  const placed = worker.buildPartly(
    { ...given(original), changesOnly: true, bodyEdits: decodeFeatures([savedRow]) },
    base,
    prepared,
  )!;
  expect(placed.features.at(-1)?.status).toBe("OK");
  expect(shapeDifference(placed.file!, asOnshape([...original, row(false)]))).toBeNull();
  for (const axis of [sketch, { ...sketch, entities: [line("guide", 0.6, -0.8)] }]) {
    for (const reverse of [false, true]) {
      const expected = asOnshape([...resized, axis, row(reverse)]);
      const result = show(axis, reverse);
      expect(result.features.at(-1)?.status).toBe("OK");
      expect(result.made).toHaveLength(3);
      expect(shapeDifference(result.file!, expected)).toBeNull();
    }
  }
  for (const axis of [
    { ...located(-3, "3 mm")[0]!, featureId: "Axis" },
    { ...sketch, suppressed: true },
    { ...sketch, entities: [line("a", 0, 1), line("b", 1, 0)] },
    { ...sketch, entities: disc("Arc", 0, "10 mm")[0]!.entities },
    custom(sketch),
  ]) {
    const result = show(axis);
    expect(result.features.at(-1)?.status).toBe("NOT_BUILT");
    expect(result.made).toHaveLength(1);
    expect(sizeOf(readShapeFile(result.file!).header, 0)).toBe(15);
  }
});

// A plane changes no solid itself. The trailing operations still need its
// solved position and orientation, even when every source mesh is reused.
const planeCases = [
  "default",
  "offset",
  "three points",
  "saved",
  "filtered point",
  "line angle",
  "filtered line angle",
  "point normal",
  "plane point",
  "curve point",
  "mid plane",
  "tangent",
  "part face",
  "sketch",
] as const;
it.each(planeCases)(
  "places a mirror and a part pattern on a %s plane using the solved geometry of the draft",
  (kind) => {
    const seed = disc("Pin", 35, "9 mm");
    const guide = {
      btType: "BTMSketch-151",
      featureId: "Guide",
      featureType: "newSketch",
      name: "Guide",
      suppressed: false,
      parameters: [query("sketchPlane", 'qCreatedBy(makeId("Front"), EntityType.FACE)')],
      constraints: [],
      entities: [
        {
          btType: "BTMSketchCurveSegment-155",
          entityId: "line",
          startPointId: "line.start",
          endPointId: "line.end",
          startParam: 0,
          endParam: 0.02,
          geometry: { btType: "BTCurveGeometryLine-117", pntX: 0.01, pntY: 0, dirX: 0, dirY: 1 },
        },
      ],
    };
    const point = (id: string, name: string) =>
      `sketchEntityQuery(makeId("${id}"), EntityType.VERTEX, "${name}")`;
    const plane = (type: string, entities: string[], extra: object[] = []) => ({
      btType: "BTMFeature-134",
      featureId: "Plane",
      featureType: "cPlane",
      name: "Plane",
      parameters: [
        choice("cplaneType", "CPlaneType", type),
        {
          ...query("entities", ""),
          queries: entities.flatMap((q) => query("entities", q).queries),
        },
        ...extra,
      ],
    });
    const other = {
      ...disc("Other", 0, "5 mm")[0]!,
      entities: [
        {
          btType: "BTMSketchPoint-158",
          entityId: "third",
          x: 0.03,
          y: 0.04,
          isConstruction: false,
        },
      ],
    };
    const savedPoint = (end: "start" | "end") =>
      `qCompressed(1.0,"%B5$QueryM5Sa$entityTypeBa$EntityTypeS6$VERTEXSb$historyTypeS8$CREATIONSb$operationIdB2$IdA1S5.6$GuidewireOpS9$queryTypeSd$SKETCH_ENTITYSe$sketchEntityIdS4.${end.length}$line${end}",id)`;
    const allPoints =
      'qBodyType(qCreatedBy(makeId("OtherSketch"), EntityType.VERTEX), BodyType.POINT)';
    const wire = 'qBodyType(qCreatedBy(makeId("Guide"), EntityType.EDGE), BodyType.WIRE)';
    const right = 'qCreatedBy(makeId("Right"), EntityType.FACE)';
    const cases = {
      default: { features: [], pick: TOP },
      "filtered point": {
        features: [
          guide,
          other,
          plane("THREE_POINT", [
            point("Guide", "line.start"),
            point("Guide", "line.end"),
            `qBodyType(${point("OtherSketch", "third")}, BodyType.POINT)`,
          ]),
        ],
      },
      saved: {
        features: [
          guide,
          other,
          plane("THREE_POINT", [savedPoint("start"), savedPoint("end"), allPoints]),
        ],
      },
      offset: {
        features: [
          plane(
            "OFFSET",
            [TOP],
            [{ btType: "BTMParameterQuantity-147", parameterId: "offset", expression: "20 mm" }],
          ),
        ],
      },
      "three points": {
        features: [
          guide,
          other,
          plane("THREE_POINT", [
            point("Guide", "line.start"),
            point("Guide", "line.end"),
            point("OtherSketch", "third"),
          ]),
        ],
      },
      "line angle": {
        features: [
          guide,
          plane(
            "LINE_ANGLE",
            [
              'qCreatedBy(makeId("Guide"), EntityType.EDGE)',
              'qCreatedBy(makeId("Front"), EntityType.FACE)',
            ],
            [{ btType: "BTMParameterQuantity-147", parameterId: "angle", expression: "30 deg" }],
          ),
        ],
      },
      "filtered line angle": {
        features: [
          guide,
          plane(
            "LINE_ANGLE",
            [`qUnion([${right}, ${wire}])`],
            [
              { btType: "BTMParameterQuantity-147", parameterId: "angle", expression: "14 deg" },
              flag("oppositeDirection", true),
              flag("flipNormal", true),
            ],
          ),
        ],
      },
      "point normal": {
        features: [guide, other, plane("LINE_POINT", [wire, allPoints])],
      },
      "plane point": {
        features: [other, plane("PLANE_POINT", [right, allPoints])],
      },
      "curve point": {
        features: [guide, other, plane("CURVE_POINT", [wire, allPoints])],
      },
      "mid plane": {
        features: [plane("MID_PLANE", [TOP, right], [flag("flipAlignment", true)])],
      },
      tangent: {
        features: [
          plane("TANGENT_PLANE", [
            'qGeometry(qCreatedBy(makeId("Pin"), EntityType.FACE), GeometryType.CYLINDER)',
            right,
          ]),
        ],
      },
      "part face": {
        features: [],
        pick: 'qCapEntity(makeId("Pin"), CapType.END, EntityType.FACE)',
      },
      sketch: { features: [], pick: 'qSketchRegion(makeId("PinSketch"), false)' },
    };
    const selected = cases[kind];
    const pick =
      "pick" in selected ? selected.pick : 'qCreatedBy(makeId("Plane"), EntityType.FACE)';
    const prefix = [...seed, ...selected.features];
    const mirror = {
      btType: "BTMFeature-134",
      featureId: "Flip",
      featureType: "mirror",
      name: "Flip",
      parameters: [
        choice("patternType", "MirrorType", "PART"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        query("entities", bodyOf("Pin")),
        query("mirrorPlane", pick),
      ],
    };
    const row = repeatPair(bodyOf("Pin"));
    const pattern = {
      ...row,
      parameters: row.parameters.map((p) =>
        p.parameterId === "directionOne" ? query("directionOne", pick) : p,
      ),
    };
    const base = {
      ...given(seed),
      onshape: withPartDetails(asOnshape(seed), (p) => p, {
        solids: ["JPin"],
        createdBy: { Pin: ["JPin"] },
      }),
    };
    const worker = builder();
    const prepared = worker.prepare("test", base);
    for (const edit of [mirror, pattern]) {
      const expected = asOnshape([...prefix, edit]);
      const result = worker.buildPartly(
        { ...given(prefix), changesOnly: true, bodyEdits: decodeFeatures([edit]) },
        base,
        prepared,
      )!;
      expect(result.features.at(-1)?.status).toBe("OK");
      expect(result.bodyPreview).toBe(true);
      expect(shapeDifference(result.file!, expected)).toBeNull();
    }
    if (kind === "saved") {
      const ambiguous = {
        ...other,
        entities: [...other.entities, { ...other.entities[0], entityId: "fourth", x: 0.09 }],
      };
      const result = worker.buildPartly(
        {
          ...given([
            ...seed,
            guide,
            ambiguous,
            plane("THREE_POINT", [point("Guide", "line.start"), allPoints]),
          ]),
          changesOnly: true,
          bodyEdits: decodeFeatures([mirror]),
        },
        base,
        prepared,
      );
      expect(result?.features.at(-1)?.status).toBe("NOT_BUILT");
      expect(result?.file).toBeNull();
    }
    const broken = {
      ...mirror,
      parameters: [...mirror.parameters.slice(0, -1), query("mirrorPlane", bodyOf("Missing"))],
    };
    const result = worker.buildPartly(
      { ...given(prefix), changesOnly: true, bodyEdits: decodeFeatures([broken]) },
      base,
      prepared,
    );
    expect(result?.file).toBeNull();
  },
);

it("patterns the visible solids when an unrelated change is withheld", () => {
  const base = {
    ...given(here),
    onshape: withPartDetails(onshape, (p) => p, {
      solids: ["JA", "JB", "JC"],
      createdBy: { A: ["JA"], B: ["JB"], C: ["JC"] },
    }),
  };
  const result = builder().buildPartly(
    {
      ...given(changed("C", "35 mm")),
      changesOnly: true,
      bodyEdits: decodeFeatures([repeatPair(bodyOf("A"))]),
    },
    base,
  )!;
  expect(result.bodyPreview).toBe(true);
  expect(result.doubtful.map((p) => p.partId)).toContain("JC");
  expect(readShapeFile(result.file!).header.parts).toHaveLength(5);
});

// A skipped cut can affect a later copy, a skipped NEW pattern can move
// its own instances, and a held-back edit can invalidate a positional pick.
// Even a scoped cut can affect solids that were separate at sync.
it("marks positional deletions after skipped edits or a changed scoped cut", () => {
  const worker = builder();
  const remove = (text: string) => ({
    btType: "BTMFeature-134",
    featureId: "Erase",
    name: "Erase",
    featureType: "deleteBodies",
    parameters: [query("entities", text)],
  });
  const nearest = (maker: string) =>
    remove(`qClosestTo(qBodyType(${bodyOf(maker)},BodyType.SOLID),vector(60,0,5)*millimeter)`);
  const file = asOnshape(original);
  const bodies = (maker: string) =>
    withPartDetails(file, (p) => ({ ...p, isSolid: true }), {
      solids: ["JA", "JB", "JC"],
      createdBy: { A: ["JA"], Import: ["JB"], [maker]: ["JC"] },
    });
  const imported = {
    btType: "BTMFeature-134",
    featureId: "Import",
    name: "Import",
    featureType: "importDerived",
    parameters: [],
  };
  const plate = original.slice(0, 2);
  const change = (rows: object[], maker: string, onshape: Uint8Array) => {
    const input = (value: string) => ({ ...given(rows), variables: [{ name: "floor", value }] });
    return worker.buildPartly(
      { ...input("0.018 meter"), bodyEdits: decodeFeatures([nearest(maker)]) },
      { ...input("0.01 meter"), onshape },
    );
  };
  const cut = {
    ...opaque,
    parameters: [
      { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: "#floor" },
    ],
  };
  const mirror = {
    btType: "BTMFeature-134",
    featureId: "Flip",
    name: "Flip",
    featureType: "mirror",
    parameters: [
      choice("patternType", "MirrorType", "PART"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      query("entities", bodyOf("Import")),
      query("mirrorPlane", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
    ],
  };
  const copied = change([...plate, imported, cut, mirror], "Flip", bodies("Flip"));
  expect.soft(copied?.targets?.Erase).toEqual(["JC"]);
  expect.soft(copied?.uncheckedDeletions).toEqual(["Erase"]);

  const row = repeatPair(bodyOf("Import"));
  const pattern = {
    ...row,
    parameters: row.parameters.map((p) =>
      p.parameterId === "distance" ? { ...p, expression: "#floor" } : p,
    ),
  };
  const spaced = change([...plate, imported, pattern], "Row", bodies("Row"));
  expect.soft(spaced?.features.find((f) => f.featureId === "Row")?.status).toBe("NOT_BUILT");
  expect.soft(spaced?.targets?.Erase).toEqual(["JC"]);
  expect.soft(spaced?.uncheckedDeletions).toEqual(["Erase"]);

  const start = [...disc("Plate", 0, "10 mm"), ...original.slice(2)];
  const held = worker.buildPartly(
    { ...given([...start, ...located(-3, "3 mm")]), bodyEdits: decodeFeatures([nearest("C")]) },
    {
      ...given(start),
      onshape: withPartDetails(asOnshape(start), (p) => ({ ...p, isSolid: true }), {
        solids: ["JPlate", "JB", "JC"],
        createdBy: { Plate: ["JPlate"], B: ["JB"], C: ["JC"] },
      }),
    },
  );
  expect.soft(held?.sketchMoves).toHaveLength(1);
  expect.soft(held?.targets?.Erase).toEqual(["JC"]);
  expect.soft(held?.uncheckedDeletions).toEqual(["Erase"]);

  const bore = disc("Hole", 0, "25 mm", { cuts: "A", radius: 1 });
  const drilled = withPartDetails(
    asOnshape([...original, ...bore]),
    (p) => ({ ...p, isSolid: true }),
    { solids: ["JA", "JB", "JC"], createdBy: { A: ["JA"], B: ["JB"], C: ["JC"] } },
  );
  const scoped = change([...disc("A", 0, "#floor"), ...original.slice(2), ...bore], "C", drilled);
  expect.soft(scoped?.features.find((f) => f.featureId === "Hole")?.status).toBe("OK");
  expect.soft(scoped?.targets?.Erase).toEqual(["JC"]);
  expect.soft(scoped?.uncheckedDeletions).toEqual(["Erase"]);
  const unrelated = change(
    [imported, ...disc("A", 0, "#floor"), ...bore],
    "Import",
    withPartDetails(drilled, (p) => p, {
      solids: ["JA", "JB", "JC"],
      createdBy: { A: ["JA"], Import: ["JB", "JC"] },
    }),
  );
  expect.soft(unrelated?.targets?.Erase).toEqual(["JC"]);
  expect.soft(unrelated?.uncheckedDeletions).toEqual(["Erase"]);
  const unknown = change(
    [...disc("A", 0, "#floor"), ...original.slice(2), ...bore],
    "C",
    withPartDetails(drilled, (p) => p, {
      solids: ["JA", "JB", "JC"],
      createdBy: { B: ["JB"], C: ["JC"] },
    }),
  );
  expect.soft(unknown?.uncheckedDeletions).toEqual(["Erase"]);
});

// Joining an imported pin to A gives one solid two makers. A deeper
// hole through A can change the nearest imported solid, even though
// the local replay sees only the same through hole in a 10 mm plate.
it("checks a scoped cut on a shared solid with and without a saved pick", () => {
  const imported = {
    btType: "BTMFeature-134",
    featureId: "Import",
    featureType: "importDerived",
    name: "Import",
    parameters: [],
  };
  const join = {
    btType: "BTMFeature-134",
    featureId: "Join",
    featureType: "booleanBodies",
    name: "Join",
    parameters: [
      choice("operationType", "BooleanOperationType", "UNION"),
      query(
        "tools",
        `qUnion([${bodyOf("A")},qClosestTo(${bodyOf("Import")},vector(0,0,5)*millimeter)])`,
      ),
    ],
  };
  const plate = (depth: string) => disc("A", 0, depth, { radius: 8 });
  const hole = (depth: string) => disc("Bore", 0, depth, { cuts: "A", radius: 6 });
  const other = disc("D", 60, "10 mm");
  const input = (value: string) => ({
    ...given([imported, ...plate("10 mm"), join, ...hole("#depth"), ...other]),
    variables: [{ name: "depth", value }],
  });
  const bodyEdits = decodeFeatures([
    {
      btType: "BTMFeature-134",
      featureId: "Remove",
      name: "Remove",
      featureType: "deleteBodies",
      parameters: [
        query(
          "entities",
          `qClosestTo(qBodyType(${bodyOf("Import")},BodyType.SOLID),vector(0,0,29)*millimeter)`,
        ),
      ],
    },
  ]);
  const reference = (depth: string) =>
    withPartDetails(
      asOnshape([...plate("30 mm"), ...hole(depth), ...disc("B", 0, "5 mm"), ...other]),
      (p) => ({
        ...p,
        isSolid: true,
        transform: p.transform.map((v, i) => (p.partId === "JB" && i === 14 ? 0.033 : v)),
      }),
      { solids: ["JA", "JB", "JD"], createdBy: { A: ["JA"], Import: ["JA", "JB"], D: ["JD"] } },
    );
  const before = { ...input("0.015 meter"), onshape: reference("15 mm") };
  const saved = previewBodies(before.onshape, bodyEdits, before.features)!.deletions!;
  expect(saved).toMatchObject([{ id: "JA" }]);
  expect(previewBodies(reference("40 mm"), bodyEdits, before.features)?.targets.Remove).toEqual([
    "JB",
  ]);
  const worker = builder();
  for (const picks of [{}, { deletions: saved }]) {
    const result = worker.buildPartly({ ...input("0.04 meter"), bodyEdits, ...picks }, before);
    expect(result?.features.find((f) => f.featureId === "Bore")?.status).toBe("OK");
    expect(result?.targets?.Remove).toEqual(["JA"]);
    expect.soft(result?.uncheckedDeletions).toEqual(["Remove"]);
  }

  // Even an import after the bore can share its target through a later
  // union that the local builder skips.
  const afterBore = (value: string) => ({
    ...given([...plate("10 mm"), ...hole("#depth"), imported, join, ...other]),
    variables: [{ name: "depth", value }],
  });
  const joined = worker.buildPartly(
    { ...afterBore("0.009 meter"), bodyEdits },
    { ...afterBore("0.005 meter"), onshape: reference("5 mm") },
  );
  expect(joined?.features.find((f) => f.featureId === "Join")?.status).toBe("NOT_BUILT");
  expect(joined?.targets?.Remove).toEqual(["JA"]);
  expect(joined?.uncheckedDeletions).toEqual(["Remove"]);
});

// A plane can still select a visible solid at its old position after
// a move was skipped. The worker must flag that answer too.
it("marks a plane deletion after an undrawn move in the worker", () => {
  const move = {
    btType: "BTMFeature-134",
    featureId: "Move",
    name: "Move",
    featureType: "transform",
    parameters: [
      query("entities", bodyOf("C")),
      choice("transformType", "TransformType", "TRANSLATION_3D"),
      ...["dx", "dy", "dz"].map((parameterId) => ({
        btType: "BTMParameterQuantity-147",
        parameterId,
        expression: parameterId === "dx" ? "#floor * -10" : "0 mm",
      })),
      flag("makeCopy", false),
    ],
  };
  const remove = {
    btType: "BTMFeature-134",
    featureId: "Remove",
    name: "Remove",
    featureType: "deleteBodies",
    parameters: [
      query(
        "entities",
        "qInFrontOfPlane(qAllSolidBodies(),plane(vector(50,0,0)*millimeter,vector(1,0,0)))",
      ),
    ],
  };
  const file = withPartDetails(asOnshape(original), (p) => ({ ...p, isSolid: true }), {
    solids: ["JA", "JB", "JC"],
    createdBy: { A: ["JA"], B: ["JB"], C: ["JC"] },
  });
  const result = builder().buildPartly(
    { ...given(changed("A", "15 mm", original)), bodyEdits: decodeFeatures([move, remove]) },
    { ...given(original), onshape: file },
  );
  expect(result?.features.slice(-2).map((f) => f.status)).toEqual(["NOT_BUILT", "OK"]);
  expect(result?.targets?.Remove).toEqual(["JC"]);
  expect(result?.uncheckedDeletions).toEqual(["Remove"]);
});

// A later cut, including a repeated or skipped one, may change which
// sibling wins. Never re-rank a stale group, certify it or silently use
// the last position after a move, replacement or loss of a sibling.
it.each(["plane", "nearest"])("keeps a %s deletion as unchecked when the drill changes", (kind) => {
  const group = `qBodyType(${bodyOf("Import")},BodyType.SOLID)`;
  const pick =
    kind === "plane"
      ? `qInFrontOfPlane(${group},plane(vector(50,0,0)*millimeter,vector(1,0,0)))`
      : `qClosestTo(${group},vector(60,0,5)*millimeter)`;
  const remove = {
    btType: "BTMFeature-134",
    featureId: "Remove",
    name: "Remove",
    featureType: "deleteBodies",
    parameters: [query("entities", pick)],
  };
  const solids = ["JA", "JB", "JC"];
  const synced = (radius: number, extra: object[] = []) =>
    withPartDetails(
      asOnshape([
        ...disc("A", 0, "60 mm", { radius: 75 }),
        ...disc("Bore", 0, "2 mm", { cuts: "all", radius }),
        ...extra,
        ...original.slice(2),
      ]),
      (p) => ({
        ...p,
        isSolid: true,
        faceFeatureIds: p.faceIds.map(() => [
          OnshapeFeatureId.make(p.partId === "JA" ? "A" : "Import"),
        ]),
      }),
      { solids, createdBy: { A: ["JA"], Import: ["JB", "JC"] } },
    );
  const imported = {
    btType: "BTMFeature-134",
    featureId: "Import",
    featureType: "importDerived",
    name: "Import",
    parameters: [],
  };
  const prefix = (depth: string, radius: number) => [
    imported,
    ...disc("A", 0, "60 mm", { radius: 75 }),
    ...disc("Bore", 0, depth, { cuts: "all", radius }),
  ];
  const before = { ...given(prefix("2 mm", 2)), onshape: synced(2) };
  const worker = builder();
  const saved = (edits: object[]) =>
    previewBodies(before.onshape, decodeFeatures(edits), before.features)?.deletions ?? [];
  const remembered = saved([remove]);
  expect.soft(remembered).toMatchObject([{ maker: "Import", id: "JC" }]);
  const draw = (
    radius: number,
    edits: object[] = [remove],
    rows: object[] = prefix("4 mm", radius),
  ) =>
    worker.buildPartly(
      {
        ...given(rows),
        bodyEdits: decodeFeatures(edits),
        deletions: remembered,
      },
      before,
    )!;
  const deletionOnly = draw(2, [remove], prefix("2 mm", 2));
  expect(deletionOnly.targets?.Remove).toEqual(["JC"]);
  expect(deletionOnly.uncheckedDeletions).toBeUndefined();
  // An explicit pick does not describe variable reads inside a custom
  // feature. No parameter or visible geometry mentions this size.
  const hidden = (value: string) => ({
    ...given([
      ...prefix("2 mm", 2),
      { ...opaque, parameters: [query("entities", bodyOf("Import"))] },
    ]),
    variables: [{ name: "gap", value }],
  });
  const implicit = worker.buildPartly(
    { ...hidden("0.02 meter"), bodyEdits: decodeFeatures([remove]), deletions: remembered },
    { ...hidden("0.01 meter"), onshape: before.onshape },
  );
  expect(implicit?.features.find((f) => f.featureId === "Opaque")?.status).toBe("NOT_BUILT");
  expect(implicit?.targets?.Remove).toEqual(["JC"]);
  expect(implicit?.uncheckedDeletions).toEqual(["Remove"]);
  const result = draw(2);
  expect.soft(result.features.at(-1)?.status).toBe("OK");
  expect.soft(readShapeFile(result.file!).header.parts.map((p) => p.partId)).not.toContain("JC");
  expect.soft(result.doubtful.map((p) => p.partId)).toContain("JB");
  expect.soft(result.made.map((p) => p.syncedPartId)).toContain("JA");
  expect.soft(result.uncheckedDeletions).toEqual(["Remove"]);
  expect.soft(draw(26).uncheckedDeletions).toEqual(["Remove"]);
  const shrinking = worker.buildPartly(
    { ...given(prefix("4 mm", 2)), bodyEdits: decodeFeatures([remove]), deletions: remembered },
    { ...given(prefix("2 mm", 24.75)), onshape: synced(24.75) },
  );
  expect.soft(shrinking?.uncheckedDeletions).toEqual(["Remove"]);
  const missed = {
    ...remove,
    featureId: "Missing",
    parameters: [query("entities", bodyOf("Unknown"))],
  };
  expect.soft(draw(2, [missed, remove]).features.at(-1)?.status).toBe("NOT_BUILT");
  const other = {
    ...remove,
    featureId: "Other",
    parameters: [query("entities", `qClosestTo(${group},vector(30,0,5)*millimeter)`)],
  };
  const pair = decodeFeatures([remove, other]);
  const both = worker.buildPartly(
    { ...given(prefix("4 mm", 2)), bodyEdits: pair, deletions: saved(pair.slice()) },
    before,
  );
  expect.soft(both?.uncheckedDeletions).toEqual(["Remove", "Other"]);
  // Only X was saved before the cut changed. Y must use its own unique
  // point in the import, including when X is later taken back.
  const later = (bodyEdits: typeof pair) =>
    worker.buildPartly(
      {
        ...given(prefix("4 mm", 2)),
        bodyEdits,
        deletions: remembered,
      },
      before,
    );
  const secondPick = later(pair);
  expect.soft(secondPick?.uncheckedDeletions).toEqual(["Remove", "Other"]);
  expect.soft(secondPick?.targets).toMatchObject({ Remove: ["JC"], Other: ["JB"] });
  const afterUndo = later(pair.slice(1));
  expect.soft(afterUndo?.targets?.Other).toEqual(["JB"]);
  expect.soft(afterUndo?.uncheckedDeletions).toEqual(["Other"]);
  expect.soft(readShapeFile(afterUndo!.file!).header.parts.map((p) => p.partId)).toContain("JC");
  // Never let a second closest pick silently take the runner-up.
  const repeatedPick = later(decodeFeatures([remove, { ...remove, featureId: "Again" }]));
  expect.soft(repeatedPick?.targets?.Again).toBeUndefined();
  const changedMaker = [
    { ...imported, parameters: [flag("changed", true)] },
    ...prefix("4 mm", 2).slice(1),
  ];
  expect.soft(draw(2, [remove], changedMaker).features.at(-1)?.status).toBe("NOT_BUILT");
  const stale = {
    file: before.onshape,
    made: [],
    doubtful: [{ partId: "JC" }],
    deletions: remembered,
  };
  const test = (change: Partial<NonNullable<Parameters<typeof previewBodies>[3]>>, edit = remove) =>
    previewBodies(before.onshape, decodeFeatures([edit]), before.features, { ...stale, ...change });
  expect.soft(test({ doubtful: [] })?.uncheckedDeletions).toBeUndefined();
  expect.soft(test({}, { ...other, featureId: "Remove" })).toBeNull();
  expect.soft(test({ made: [{ partId: "JB", syncedPartId: "JB" }] })).toBeNull();
  expect
    .soft(
      test({
        file: withPartDetails(before.onshape, (p) =>
          p.partId === "JB"
            ? { ...p, transform: p.transform.map((v, i) => (i === 12 ? v + 1 : v)) }
            : p,
        ),
      }),
    )
    .toBeNull();
  expect.soft(test({ omitted: ["Plate"] })?.uncheckedDeletions).toEqual(["Remove"]);
  const fresh = {
    deletions: [],
    omitted: ["Plate"],
    riskyChange: true,
    changedMakers: new Set<string>(),
  };
  expect.soft(test(fresh)?.targets?.Remove).toEqual(["JC"]);
  expect.soft(test(fresh)?.uncheckedDeletions).toEqual(["Remove"]);
  expect.soft(test({ ...fresh, omitted: ["Import"] })).toBeNull();
  expect.soft(test({ ...fresh, changedMakers: new Set(["Import"]) })).toBeNull();
  expect.soft(test({ ...fresh, omittedPartIds: ["JB"] })).toBeNull();
  expect.soft(test({ ...fresh, made: [{ partId: "JB", syncedPartId: "JB" }] })).toBeNull();
  expect
    .soft(
      test({
        ...fresh,
        file: withPartDetails(before.onshape, (p) =>
          p.partId === "JB"
            ? { ...p, transform: p.transform.map((n, i) => (i === 12 ? n + 1 : n)) }
            : p,
        ),
      }),
    )
    .toBeNull();
  if (kind === "nearest") {
    const flip = {
      btType: "BTMFeature-134",
      featureId: "Flip",
      featureType: "mirror",
      name: "Flip",
      parameters: [
        choice("patternType", "MirrorType", "PART"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        query("entities", bodyOf("Import")),
        query("mirrorPlane", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      ],
    };
    const copyDelete = {
      ...remove,
      parameters: [query("entities", pick.replace("Import", "Flip").replace("60", "-60"))],
    };
    const copied = decodeFeatures([flip, copyDelete]);
    const copies = saved(copied.slice());
    const mirrorResult = worker.buildPartly(
      { ...given(prefix("40 mm", 52)), bodyEdits: copied, deletions: copies },
      before,
    );
    expect.soft(mirrorResult?.uncheckedDeletions).toEqual(["Remove"]);
    const trim = {
      ...opaque,
      parameters: [
        { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: "#floor" },
      ],
    };
    const sized = (value: string) => ({
      ...given([...prefix("2 mm", 2), trim]),
      variables: [{ name: "floor", value }],
    });
    // The local plate already has a through hole. A longer cut can
    // still reach the imported sibling above it, unseen by the worker.
    const plate = disc("A", 0, "10 mm", { radius: 75 });
    const drill = (depth: string) => disc("Bore", 60, depth, { cuts: "all", radius: 6 });
    const drilled = withPartDetails(
      asOnshape([...plate, ...drill("15 mm"), ...original.slice(2)]),
      (p) => ({
        ...p,
        isSolid: true,
        transform: p.transform.map((v, i) => (i === 14 && p.partId !== "JA" ? 0.02 : v)),
      }),
      { solids, createdBy: { A: ["JA"], Import: ["JB", "JC"] } },
    );
    const deeper = (value: string) => ({
      ...given([imported, ...plate, ...drill("#floor")]),
      variables: [{ name: "floor", value }],
    });
    const deepEdits = decodeFeatures([remove]);
    const deepPick = previewBodies(drilled, deepEdits, deeper("0.015 meter").features)!.deletions!;
    expect(deepPick[0]?.id).toEqual("JC");
    const deep = worker.buildPartly(
      { ...deeper("0.06 meter"), bodyEdits: deepEdits, deletions: deepPick },
      { ...deeper("0.015 meter"), onshape: drilled },
    );
    expect.soft(deep?.uncheckedDeletions).toEqual(["Remove"]);
    // Suppression looks successful now, but the original custom cut was skipped.
    const suppressed = worker.buildPartly(
      {
        ...given([...prefix("2 mm", 2), { ...opaque, suppressed: true }]),
        bodyEdits: decodeFeatures([remove]),
        deletions: remembered,
      },
      { ...given([...prefix("2 mm", 2), opaque]), onshape: before.onshape },
    );
    expect.soft(suppressed?.uncheckedDeletions).toEqual(["Remove"]);
    // Import order alone cannot rule out a later connection to the cut.
    const earlier = (value: string) => ({
      ...given([trim, ...prefix("2 mm", 2)]),
      variables: [{ name: "floor", value }],
    });
    const laterImport = worker.buildPartly(
      { ...earlier("0.04 meter"), bodyEdits: decodeFeatures([remove]), deletions: remembered },
      { ...earlier("0.02 meter"), onshape: before.onshape },
    );
    expect.soft(laterImport?.targets?.Remove).toEqual(["JC"]);
    expect.soft(laterImport?.uncheckedDeletions).toEqual(["Remove"]);

    const skipped = worker.buildPartly(
      { ...sized("0.04 meter"), bodyEdits: decodeFeatures([remove]), deletions: remembered },
      { ...sized("0.02 meter"), onshape: before.onshape },
    );
    expect.soft(skipped?.uncheckedDeletions).toEqual(["Remove"]);
    // A new selection in this same draft has no certain earlier target.
    const first = worker.buildPartly(
      { ...sized("0.04 meter"), bodyEdits: decodeFeatures([remove]) },
      { ...sized("0.02 meter"), onshape: before.onshape },
    );
    expect.soft(first?.features.at(-1)?.status).toBe("OK");
    expect.soft(first?.uncheckedDeletions).toEqual(["Remove"]);
    const many = (queries: string[]) =>
      worker.buildPartly(
        {
          ...sized("0.04 meter"),
          bodyEdits: decodeFeatures([
            {
              ...remove,
              parameters: [
                {
                  ...query("entities", pick),
                  queries: queries.flatMap((q) => query("entities", q).queries),
                },
              ],
            },
          ]),
        },
        { ...sized("0.02 meter"), onshape: before.onshape },
      );
    const second = pick.replace("60", "30");
    // A plane can deliberately select several bodies, or none in a union.
    const plane = `qInFrontOfPlane(${group},plane(vector(20,0,0)*millimeter,vector(1,0,0)))`;
    const empty = plane.replace("20,", "90,");
    expect.soft(many([`qUnion([${pick},${empty}])`])?.targets?.Remove).toEqual(["JC"]);
    expect
      .soft(many([`qUnion([${pick},${plane.replace("Import", "Missing")}])`])?.targets?.Remove)
      .toBeUndefined();
    for (const picks of [
      [pick, second],
      [`qUnion([${pick},${second}])`],
      [group],
      [plane],
      [pick, plane],
    ]) {
      const together = many(picks);
      expect.soft(together?.uncheckedDeletions).toEqual(["Remove"]);
      expect.soft(together?.targets?.Remove).toEqual(expect.arrayContaining(["JB", "JC"]));
    }
    for (const picks of [[empty], [pick, pick.replace("60", "45")]]) {
      const refused = many(picks);
      expect.soft(refused?.features.at(-1)?.status).toBe("NOT_BUILT");
      expect.soft(refused?.uncheckedDeletions).toBeUndefined();
    }
    // A valid live answer wins even if a sibling was rebuilt and the
    // worker can no longer reuse the saved group.
    const current = previewBodies(before.onshape, decodeFeatures([remove]), before.features, {
      file: before.onshape,
      made: [{ partId: "JB", syncedPartId: "JB" }],
      deletions: remembered,
      riskyChange: true,
    });
    expect.soft(current?.uncheckedDeletions).toEqual(["Remove"]);
    expect.soft(current?.targets?.Remove).toEqual(["JC"]);
    const pattern = (distance: number) => ({
      btType: "BTMFeature-134",
      featureId: "Row",
      featureType: "linearPattern",
      name: "Row",
      parameters: [
        choice("patternType", "PatternType", "FEATURE"),
        {
          btType: "BTMParameterFeatureList-1749",
          parameterId: "instanceFunction",
          featureIds: ["BoreSketch", "Bore"],
        },
        query("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
        {
          btType: "BTMParameterQuantity-147",
          parameterId: "distance",
          expression: distance + " mm",
        },
        {
          btType: "BTMParameterQuantity-147",
          parameterId: "instanceCount",
          expression: "2",
          isInteger: true,
        },
        flag("oppositeDirection", false),
        flag("isCentered", false),
        flag("hasSecondDir", false),
        flag("fullFeaturePattern", true),
      ],
    });
    const repeated = worker.buildPartly(
      {
        ...given([...prefix("40 mm", 12), pattern(60)]),
        bodyEdits: decodeFeatures([remove]),
        deletions: remembered,
      },
      { ...given([...prefix("2 mm", 2), pattern(45)]), onshape: synced(2, [pattern(45)]) },
    );
    expect.soft(repeated?.uncheckedDeletions).toEqual(["Remove"]);
    for (const extent of ["THROUGH_ALL", "UP_TO_NEXT"]) {
      const [sketch, cut] = disc("Bore", 0, "4 mm", { cuts: "all" });
      const rows = [
        ...prefix("4 mm", 2).slice(0, -2),
        sketch!,
        {
          ...cut,
          parameters: cut!.parameters.map((p) =>
            p.parameterId === "endBound" ? choice("endBound", "BoundingType", extent) : p,
          ),
        },
      ];
      expect.soft(draw(2, [remove], rows).uncheckedDeletions).toEqual(["Remove"]);
    }
  }
});

// Placement is solved on the engine prefix. Its face must also be present
// at that same location in the drawing when the mirror runs.
it.each(["moved", "deleted", "unmatched", "resized", "unchanged"])(
  "checks the supporting face of a mirror when the reference part is %s",
  (kind) => {
    const pin = disc("Pin", 0, "5 mm");
    const guide = disc("Guide", 30, "10 mm");
    const seed = [...pin, ...guide];
    const visible = kind === "unmatched" ? [...pin, ...disc("Guide", 30, "17 mm")] : seed;
    const base = {
      ...given(seed),
      onshape: withPartDetails(asOnshape(visible), (p) => p, {
        solids: ["JPin", "JGuide"],
        createdBy: { Pin: ["JPin"], Guide: ["JGuide"] },
      }),
    };
    const prior = {
      btType: "BTMFeature-134",
      featureId: "Previous",
      name: "Previous",
      featureType: kind === "moved" ? "transform" : "deleteBodies",
      parameters: [
        query("entities", bodyOf("Guide")),
        ...(kind === "moved"
          ? [
              choice("transformType", "TransformType", "TRANSLATION_3D"),
              ...["dx", "dy", "dz"].map((parameterId) => ({
                btType: "BTMParameterQuantity-147",
                parameterId,
                expression: "10 mm",
              })),
              flag("makeCopy", false),
            ]
          : []),
      ],
    };
    const mirror = {
      btType: "BTMFeature-134",
      featureId: "Flip",
      featureType: "mirror",
      name: "Flip",
      parameters: [
        choice("patternType", "MirrorType", "PART"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        query("entities", bodyOf("Pin")),
        query("mirrorPlane", 'qCapEntity(makeId("Guide"), CapType.END, EntityType.FACE)'),
      ],
    };
    const prefix = kind === "resized" ? [...pin, ...disc("Guide", 30, "15 mm")] : seed;
    const edits = kind === "moved" || kind === "deleted" ? [prior, mirror] : [mirror];
    const result = builder().buildPartly(
      {
        ...given(prefix),
        changesOnly: true,
        bodyEdits: decodeFeatures(edits),
      },
      base,
    )!;
    if (edits.length === 2) expect(result.features.at(-2)?.status).toBe("OK");
    if (kind === "unchanged" || kind === "resized") {
      expect(result.features.at(-1)?.status).toBe("OK");
      expect(shapeDifference(result.file!, asOnshape([...prefix, mirror]))).toBeNull();
    } else {
      expect(result.features.at(-1)?.status).toBe("NOT_BUILT");
    }
  },
);

const offsetGuide = (id: string, face: string) => ({
  btType: "BTMFeature-134",
  featureId: id,
  featureType: "cPlane",
  name: id,
  parameters: [
    choice("cplaneType", "CPlaneType", "OFFSET"),
    query("entities", face),
    { btType: "BTMParameterQuantity-147", parameterId: "offset", expression: "20 mm" },
  ],
});
const flipPin = (id: string, face: string) => ({
  btType: "BTMFeature-134",
  featureId: id,
  featureType: "mirror",
  name: id,
  parameters: [
    choice("patternType", "MirrorType", "PART"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    query("entities", bodyOf("Pin")),
    query("mirrorPlane", face),
  ],
});

it("rotates mirrored bodies about a directed sketch line in world space", () => {
  const line = (entityId: string, dirY: number) => ({
    btType: "BTMSketchCurveSegment-155",
    entityId,
    startPointId: entityId + ".start",
    endPointId: entityId + ".end",
    startParam: 0,
    endParam: 0.02,
    geometry: { btType: "BTCurveGeometryLine-117", pntX: 0.01, pntY: 0, dirX: 0.6, dirY },
  });
  const guide = {
    ...disc("Guide", 0, "1 mm")[0]!,
    parameters: [query("sketchPlane", 'qCreatedBy(makeId("Front"), EntityType.FACE)')],
    entities: [line("axis", 0.8)],
  };
  const seed = disc("Pin", 35, "9 mm");
  const base = {
    ...given([...seed, guide]),
    variables: [{ name: "turn", value: "-31 degree" }],
    onshape: withPartDetails(asOnshape([...seed, guide]), (p) => p, {
      solids: ["JPin"],
      createdBy: { Pin: ["JPin"] },
    }),
  };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  const flip = flipPin("Flip", 'qCreatedBy(makeId("Right"), EntityType.FACE)');
  const remove = {
    btType: "BTMFeature-134",
    featureId: "Delete",
    featureType: "deleteBodies",
    name: "Delete",
    parameters: [query("entities", bodyOf("Pin"))],
  };
  const rotate = (expression: string, reverse = false, copy = false) => ({
    btType: "BTMFeature-134",
    featureId: "Turn",
    featureType: "transform",
    name: "Turn",
    parameters: [
      query("entities", bodyOf("Flip")),
      choice("transformType", "TransformType", "ROTATION"),
      query("transformAxis", 'qCreatedBy(makeId("GuideSketch"), EntityType.EDGE)'),
      { btType: "BTMParameterQuantity-147", parameterId: "angle", expression },
      flag("oppositeDirection", reverse),
      flag("makeCopy", copy),
    ],
  });
  const show = (axis: object, turn: object) =>
    worker.buildPartly(
      {
        ...given([...seed, axis]),
        variables: base.variables,
        changesOnly: true,
        bodyEdits: decodeFeatures([flip, remove, turn]),
      },
      base,
      prepared,
    )!;
  for (const reverse of [true, false]) {
    for (const copy of [false, true]) {
      const axis = copy ? { ...guide, entities: [line("axis", -0.8)] } : guide;
      const turn = rotate("2 * #turn + 90 deg", reverse, copy);
      const expected = asOnshape([...seed, axis, flip, remove, rotate("28 deg", reverse, copy)]);
      const result = show(axis, turn);
      expect(result.features.at(-1)?.status).toBe("OK");
      expect(shapeDifference(result.file!, expected)).toBeNull();
      expect(result.targets?.Turn).toEqual(["JPin"]);
      expect(result.made).toHaveLength(copy ? 2 : 1);
      expect(result.sketchSigns?.["local:Turn:0"]).toBeUndefined();
      expect(needsPlacement(decodeFeatures([turn])[0]!)).toBe(true);
    }
  }
  for (const [axis, expression] of [
    [guide, "5 mm"],
    [guide, "360 deg"],
    [guide, "#missing"],
    [{ ...guide, entities: [line("a", 0.8), line("b", -0.8)] }, "35 deg"],
    [{ ...guide, suppressed: true }, "35 deg"],
  ] as const) {
    const result = show(axis, rotate(expression));
    expect(result.features.at(-1)?.status).toBe("NOT_BUILT");
    expect(result.made).toMatchObject([{ partId: "local:Flip:0" }]);
  }
});

it.each([0, 1, 2])("keeps a renamed mirror when a pattern precedes guide step %i", (at) => {
  const seed = disc("Pin", 35, "9 mm");
  const base = {
    ...given(seed),
    onshape: withPartDetails(asOnshape(seed), (p) => p, {
      solids: ["JPin"],
      createdBy: { Pin: ["JPin"] },
    }),
  };
  const worker = builder();
  const prepared = worker.prepare("test", base);
  for (const revision of [2, 3, 4]) {
    const id = revision === 4 ? "New" : "Old";
    const pin = revision === 2 ? seed : disc("Pin", 35, "12 mm");
    const steps = [
      disc(id, 0, "1 mm")[0]!,
      offsetGuide(id + "Plane", `qSketchRegion(makeId("${id}Sketch"), false)`),
      flipPin(id + "Flip", `qCreatedBy(makeId("${id}Plane"), EntityType.FACE)`),
      {
        btType: "BTMFeature-134",
        featureId: id + "Delete",
        featureType: "deleteBodies",
        name: id + "Delete",
        parameters: [query("entities", `qSubtraction(${bodyOf("Pin")}, ${bodyOf(id + "Flip")})`)],
      },
    ];
    const edits: object[] = [...steps];
    if (revision === 4) edits.splice(at, 0, repeatPair(bodyOf("Pin")));
    const split = revision === 4 ? at : 2;
    const result = worker.buildPartly(
      {
        ...given([...pin, ...edits.slice(0, split)]),
        changesOnly: true,
        bodyEdits: decodeFeatures(edits.slice(split)),
      },
      base,
      prepared,
    )!;
    const expected = asOnshape([...pin, ...edits]);
    expect(result.features.map((f) => [f.featureId, f.status])).toEqual(
      decodeFeatures([...pin, ...edits]).map((f) => [f.featureId, "OK"]),
    );
    expect(shapeDifference(result.file!, expected)).toBeNull();
  }
});

it.each(["early", "late", "unmatched", "sketch", "round", "measured", "union", "rank"])(
  "checks the indirect support of a guide (%s)",
  (kind) => {
    const pin = disc("Pin", 0, "5 mm");
    const seed = [...pin, ...disc("Guide", 30, "10 mm")];
    const visible =
      kind === "unmatched" || kind === "sketch" ? [...pin, ...disc("Guide", 30, "17 mm")] : seed;
    const base = {
      ...given(seed),
      onshape: withPartDetails(asOnshape(visible), (p) => p, {
        solids: ["JPin", "JGuide"],
        createdBy: { Pin: ["JPin"], Guide: ["JGuide"] },
      }),
    };
    const move = {
      btType: "BTMFeature-134",
      featureId: "Move",
      name: "Move",
      featureType: "transform",
      parameters: [
        query("entities", bodyOf("Guide")),
        choice("transformType", "TransformType", "TRANSLATION_3D"),
        ...["dx", "dy", "dz"].map((parameterId) => ({
          btType: "BTMParameterQuantity-147",
          parameterId,
          expression: "10 mm",
        })),
        flag("makeCopy", false),
      ],
    };
    const face = 'qCapEntity(makeId("Guide"), CapType.END, EntityType.FACE)';
    const guide =
      kind === "sketch" ? disc("Ref", 0, "1 mm", { on: face })[0]! : offsetGuide("Plane", face);
    const mirror = flipPin(
      "Flip",
      kind === "sketch"
        ? 'qSketchRegion(makeId("RefSketch"), false)'
        : 'qCreatedBy(makeId("Plane"), EntityType.FACE)',
    );
    const row = repeatPair(bodyOf("Pin"));
    const pattern = {
      ...row,
      parameters: row.parameters.map((p) =>
        p.parameterId === "directionOne"
          ? query(
              "directionOne",
              'qGeometry(qCreatedBy(makeId("Guide"), EntityType.FACE), GeometryType.CYLINDER)',
            )
          : p,
      ),
    };
    const indirect = () => {
      const measure = {
        btType: "BTMFeature-134",
        featureType: "assignVariable",
        featureId: "Distance",
        name: "Distance",
        parameters: [
          choice("mode", "VariableMode", "MEASURED"),
          choice("measurementMode", "VariableMeasurementMode", "DISTANCE"),
          { btType: "BTMParameterString-149", parameterId: "name", value: "d" },
          query(
            "entityCouple",
            `qUnion([qCreatedBy(makeId("Origin"), EntityType.VERTEX), ${face}])`,
          ),
        ],
      };
      const offset = offsetGuide("Plane", TOP);
      return [
        move,
        measure,
        {
          ...offset,
          parameters: offset.parameters.map((p) =>
            p.parameterId === "offset" ? { ...p, expression: "#d" } : p,
          ),
        },
        mirror,
      ];
    };
    const prefix = ["late", "measured", "round", "union", "rank"].includes(kind)
      ? seed
      : [...seed, guide];
    const edits =
      kind === "measured"
        ? indirect()
        : kind === "union"
          ? [
              row,
              guide,
              flipPin(
                "Flip",
                'qUnion([qCreatedBy(makeId("Plane"), EntityType.FACE), qCreatedBy(makeId("Row"), EntityType.FACE)])',
              ),
            ]
          : kind === "rank"
            ? [row, flipPin("Flip", 'qNthElement(qCreatedBy(makeId("Guide"), EntityType.FACE), 0)')]
            : kind === "round"
              ? [pattern]
              : kind === "late"
                ? [move, guide, mirror]
                : kind === "early"
                  ? [move, mirror]
                  : [mirror];
    const result = builder().buildPartly(
      { ...given(prefix), changesOnly: true, bodyEdits: decodeFeatures(edits) },
      base,
    )!;
    expect(result.features.at(-1)?.status).toBe(kind === "early" ? "OK" : "NOT_BUILT");
    if (kind === "early")
      expect(shapeDifference(result.file!, asOnshape([...prefix, ...edits]))).toBeNull();
  },
);

// The sketch plane was cut and split. Its face ID no longer exists. The saved
// round wall comes from the selected circle and can confirm its solved XY.
it("uses a synced circle for a vertical mirror only when its frame and support are proven", () => {
  const pin = disc("Pin", -25, "8 mm");
  const visible = asOnshape([...pin, ...disc("Hub", 0, "3 mm"), ...disc("Pulley", 30, "4 mm")]);
  // The local tessellator averages adjacent triangles. Supply the exact
  // surface normals that the synced model carries at the arc endpoints.
  const { header, bytesOf } = readShapeFile(visible);
  const pulley = header.parts.find((p) => p.partId === "JPulley")!;
  const mesh = header.meshes[pulley.mesh]!;
  const points = new Float32Array(bytesOf("positions", mesh).slice().buffer);
  const bytes = bytesOf("normals", mesh);
  const normals = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  for (let i = 0; i < points.length / 3; i++) {
    if (normals[i * 4 + 2]) continue;
    const x = points[i * 3]! + pulley.transform[12]! - 0.03,
      y = points[i * 3 + 1]! + pulley.transform[13]!;
    const scale = 32767 / Math.hypot(x, y);
    normals[i * 4] = Math.round(x * scale);
    normals[i * 4 + 1] = Math.round(y * scale);
  }
  const point = (id: string, vertex: string) =>
    query("entities", `sketchEntityQuery(makeId("${id}"), EntityType.VERTEX, "${vertex}")`)
      .queries[0]!;
  const plane = {
    btType: "BTMFeature-134",
    featureType: "cPlane",
    featureId: "Plane",
    name: "Plane",
    parameters: [
      choice("cplaneType", "CPlaneType", "THREE_POINT"),
      {
        ...query("entities", ""),
        queries: [point("Axis", "a.start"), point("Axis", "a.end"), point("Pitch", "center")],
      },
    ],
  };
  const step = flipPin("Copy", 'qCreatedBy(makeId("Plane"), EntityType.FACE)');
  const feature = (featureId: string, featureType: string) => ({
    btType: "BTMFeature-134",
    featureId,
    featureType,
    name: featureId,
    parameters: [],
  });
  const dimension = (direction: string, length: string) => ({
    btType: "BTMSketchConstraint-2",
    entityId: direction,
    constraintType: "DISTANCE",
    parameters: [
      {
        btType: "BTMParameterQueryList-148",
        parameterId: "externalFirst",
        queries: [{ btType: "BTMIndividualQuery-138", deterministicIds: ["IB"] }],
      },
      { btType: "BTMParameterString-149", parameterId: "localSecond", value: "center" },
      choice("direction", "DimensionDirection", direction),
      { btType: "BTMParameterQuantity-147", parameterId: "length", expression: length },
      choice("alignment", "DimensionAlignment", "ALIGNED"),
    ],
  });
  const packed = (param: string, text: string) => query(param, `qCompressed(1.0,"${text}",id)`);
  const support = packed(
    "sketchPlane",
    "%B5$QueryM4Sa$entityTypeBa$EntityTypeS4$FACES9$queryTypeS5$MERGESb$derivedFromA1C0M3R0R1Sb$operationIdB2$IdA1S3.9$HubopRevolveR2Sa$SWEPT_FACER5C8A1S3.9$CutopBoolean",
  );
  const guide = packed(
    "c",
    "%B5$QueryM4Sa$entityTypeBa$EntityTypeS4$EDGESb$operationIdB2$IdA1S5.6$PitchwireOpS9$queryTypeSd$SKETCH_ENTITYSe$sketchEntityIdS6$circle",
  );
  const show = (kind: string) => {
    const axis = {
      ...feature("Axis", "newSketch"),
      btType: "BTMSketch-151",
      parameters: [query("sketchPlane", 'qCreatedBy(makeId("Front"), EntityType.FACE)')],
      entities: [
        {
          btType: "BTMSketchCurveSegment-155",
          entityId: "a",
          startPointId: "a.start",
          endPointId: "a.end",
          startParam: 0,
          endParam: 0.1,
          geometry: {
            btType: "BTCurveGeometryLine-117",
            pntX: 0,
            pntY: 0,
            dirX: kind === "tilted axis" ? 0.6 : 0,
            dirY: kind === "tilted axis" ? 0.8 : 1,
          },
        },
      ],
      constraints: [],
    };
    const sketch = {
      ...feature("Pitch", "newSketch"),
      btType: "BTMSketch-151",
      parameters: [support],
      entities: [
        {
          btType: "BTMSketchCurve-4",
          entityId: "circle",
          centerId: "center",
          isConstruction: false,
          geometry: {
            btType: "BTCurveGeometryCircle-115",
            xCenter: 0.03001,
            yCenter: 0.04,
            radius: 0.005,
            xDir: 1,
            yDir: 0,
          },
        },
      ],
      constraints: [dimension("HORIZONTAL", "30 mm"), dimension("VERTICAL", "40 mm")],
    };
    const other = sketch.entities[0]!;
    if (kind === "competing guide")
      sketch.entities.push({
        ...other,
        entityId: "second",
        centerId: "second.center",
        geometry: { ...other.geometry, xCenter: -0.03001 },
      });
    const later = kind.startsWith("move")
      ? [
          {
            ...feature("Later", "transform"),
            parameters: [
              {
                ...query("entities", ""),
                queries: [
                  {
                    btType: "BTMIndividualQuery-138",
                    deterministicIds:
                      kind === "move unknown" ? [] : [kind === "move support" ? "JHub" : "JPulley"],
                  },
                ],
              },
              choice("transformType", "TransformType", "ROTATION"),
              flag("makeCopy", false),
            ],
          },
        ]
      : [];
    const original = [
      ...pin,
      axis,
      feature("Hub", "revolve"),
      custom(feature("Cut", "cut")),
      sketch,
      custom({
        ...feature("Pulley", "drive"),
        parameters: [
          {
            btType: "BTMParameterArray-2025",
            parameterId: "inputs",
            items: [
              { parameters: kind === "unrelated" ? [] : [guide] },
              ...(kind === "competing guide"
                ? [
                    {
                      parameters: [
                        {
                          ...guide,
                          queries: guide.queries.map((q) => ({
                            ...q,
                            queryString: q.queryString.replace("$circle", "$second"),
                          })),
                        },
                      ],
                    },
                  ]
                : []),
            ],
          },
        ],
      }),
      ...later,
    ];
    const onshape = withPartDetails(
      visible,
      (p) => {
        const t = [...p.transform];
        if (p.partId === "JPulley") {
          t[12] = t[12]! + (kind === "turned" ? -0.07 : kind === "shifted" ? 0.001 : 0);
          t[13] = t[13]! + (kind === "turned" ? 0.03 : kind === "mirrored" ? -0.04 : 0.04);
        }
        if (p.partId === "JHub" && kind === "tilted support") {
          t[5] = 0.8;
          t[6] = 0.6;
          t[9] = -0.6;
          t[10] = 0.8;
        }
        return { ...p, transform: t, isSolid: true };
      },
      {
        solids: ["JPin", "JHub", "JPulley"],
        createdBy: { Pin: ["JPin"], Hub: ["JHub"], Pulley: ["JPulley"] },
      },
    );
    return builder().buildPartly(
      {
        ...given([...original, plane]),
        changesOnly: true,
        variables: kind === "size change" ? [{ name: "size", value: "1 meter" }] : [],
        bodyEdits: decodeFeatures([step]),
      },
      { ...given(original), onshape },
    );
  };
  for (const kind of [
    "turned",
    "shifted",
    "mirrored",
    "tilted support",
    "tilted axis",
    "competing guide",
    "move support",
    "move witness",
    "move unknown",
    "unrelated",
    "size change",
  ])
    expect.soft(show(kind)?.file === null, kind).toBe(true);
  const drawn = show("confirmed")!;
  expect(drawn.features.slice(-2).map((f) => f.status)).toEqual(["OK", "OK"]);
  const copy = readShapeFile(drawn.file!).header.parts.find(
    (p) => !["JPin", "JHub", "JPulley"].includes(p.partId),
  )!;
  expect(copy.transform[12]).toBeCloseTo(0.007, 7);
  expect(copy.transform[13]).toBeCloseTo(-0.024, 7);
});
it.each([
  ["qContainsPoint(ALL,vector(0,0,5)*millimeter)", "A"],
  ["qIntersectsLine(ALL,line(vector(30,0,0)*millimeter,vector(0,0,1)))", "B"],
  ["qIntersectsLine(ALL,line(vector(34,4,0)*millimeter,vector(0,0,1)))", null],
  ["qWithinRadius(ALL,vector(52,0,0)*millimeter,5*millimeter)", "C"],
  ["qWithinRadius(ALL,vector(50,0,5)*millimeter,5*millimeter)", null],
  ["qWithinRadius(ALL,vector(30,0,9)*millimeter,1*millimeter)", "B"],
  ["qClosestTo(ALL,vector(23,0,3)*millimeter)", "B"],
  ["qClosestTo(ALL,vector(15,0,3)*millimeter)", null],
  ["qFarthestAlong(ALL,vector(-1,0,0))", "A"],
  ["qInFrontOfPlane(ALL,plane(vector(50,0,0)*millimeter,vector(1,0,0)))", "C"],
  ["qIntersectsPlane(ALL,plane(vector(0,0,21)*millimeter,vector(0,0,1)))", "C"],
  ["qIntersectsPlane(ALL,plane(vector(0,0,20)*millimeter,vector(0,0,1)))", null],
  ["qIntersectsPlane(ALL,plane(vector(0,0,20.08)*millimeter,vector(0,0,1)))", null],
  ["qContainsPoint(ALL,vector(0,0,5))", null],
] as const)("selects only unambiguous world geometry for %s", (pick, expected) => {
  const file = withPartDetails(asOnshape(original), (p) => ({ ...p, isSolid: true }), {
    solids: ["JA", "JB", "JC"],
    createdBy: { A: ["JA"], B: ["JB"], C: ["JC"] },
  });
  const result = previewBodies(
    file,
    decodeFeatures([
      {
        btType: "BTMFeature-134",
        featureId: "Remove",
        name: "Remove",
        featureType: "deleteBodies",
        parameters: [query("entities", pick.replace("ALL", "qAllSolidBodies()"))],
      },
    ]),
  );
  if (!expected) expect(result).toBeNull();
  else expect(result?.targets["Remove"]).toEqual(["J" + expected]);
});

it.each([
  "qFarthestAlong(qAllSolidBodies(),vector(1,0,0))",
  "qClosestTo(qAllSolidBodies(),vector(60,0,5)*millimeter)",
  `qNthElement(qUnion([${bodyOf("C")},${bodyOf("B")}]),0)`,
])("refuses a nested ranking after an omitted body edit (%s)", (pick) => {
  const file = withPartDetails(asOnshape(original), (p) => ({ ...p, isSolid: true }), {
    solids: ["JA", "JB", "JC"],
    createdBy: { A: ["JA"], B: ["JB"], C: ["JC"] },
  });
  const edits = decodeFeatures(
    [bodyOf("A"), bodyOf("unknown"), `qUnion([${pick}])`].map((text, i) => ({
      btType: "BTMFeature-134",
      featureId: "Remove" + i,
      name: "Remove",
      featureType: "deleteBodies",
      parameters: [query("entities", text)],
    })),
  );
  const missing: string[] = [];
  const result = previewBodies(file, edits, [], undefined, (f) => missing.push(f.featureId));
  expect(missing).toEqual(["Remove1", "Remove2"]);
  expect(readShapeFile(result!.file).header.parts.map((p) => p.partId)).toEqual(["JB", "JC"]);
});

it.each([
  ["qIntersectsLine(A,line(vector(0,0,5)*millimeter,vector(1,0,0)))", true],
  ["qIntersectsLine(A,line(vector(0,0,5)*millimeter,vector(0,0,1)))", false],
  ["qContainsPoint(A,vector(0,0,5)*millimeter)", false],
  ["qWithinRadius(B,vector(695,0,5)*millimeter,6*millimeter)", false],
  ["qWithinRadius(B,vector(695,0,5)*millimeter,12*millimeter)", true],
] as const)("guards hollow and large bodies for %s", (pick, hit) => {
  const file = withPartDetails(
    asOnshape([
      ...disc("A", 0, "10 mm"),
      ...disc("Hole", 0, "10 mm", { cuts: "A", radius: 3 }),
      ...disc("B", 1000, "10 mm", { radius: 300 }),
    ]),
    (p) => ({ ...p, isSolid: true }),
    {
      solids: ["JA", "JB"],
      createdBy: { A: ["JA"], B: ["JB"] },
    },
  );
  const edit = decodeFeatures([
    {
      btType: "BTMFeature-134",
      featureId: "Remove",
      name: "Remove",
      featureType: "deleteBodies",
      parameters: [
        query(
          "entities",
          pick.replace("(A,", "(" + bodyOf("A") + ",").replace("(B,", "(" + bodyOf("B") + ","),
        ),
      ],
    },
  ]);
  expect(!!previewBodies(file, edit)).toBe(hit);
});

it.each([true, false])(
  "ranks only with no missing changes to synced bodies (unsuppress %s)",
  (unsuppress) => {
    const late = custom(disc("D", 90, "20 mm")[1]!);
    const off = { ...late, suppressed: true };
    const before = [...original, off];
    const edit = [...changed("A", "12 mm", original), unsuppress ? late : off];
    const input = {
      ...given(edit),
      bodyEdits: decodeFeatures([
        {
          btType: "BTMFeature-134",
          featureId: "Remove",
          name: "Remove",
          featureType: "deleteBodies",
          parameters: [query("entities", "qFarthestAlong(qAllSolidBodies(),vector(1,0,0))")],
        },
      ]),
    };
    const base = {
      ...given(before),
      onshape: withPartDetails(asOnshape(original), (p) => ({ ...p, isSolid: true }), {
        solids: ["JA", "JB", "JC"],
        createdBy: { A: ["JA"], B: ["JB"], C: ["JC"], D: [] },
      }),
    };
    const result = builder().buildPartly(input, base)!;
    expect(result.features.find((f) => f.featureId === "Remove")?.status).toBe(
      unsuppress ? "NOT_BUILT" : "OK",
    );
    expect(readShapeFile(result.file!).header.parts.length).toBe(unsuppress ? 3 : 2);
  },
);
