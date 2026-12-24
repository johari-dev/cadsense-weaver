import { CadDraft, type OnshapeFeature, OnshapeFeature as FeatureSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import type { CadCrossing, CadHintVolume, CadRay } from "./cadEditing";
import { setSize } from "./cadFeatures";
import { evaluateSize } from "./evaluateSize";
import recorded from "./fixtures/bracket-features.json";
import { hintForFeature, hintForTool, type HintModel } from "./sizeHints";
import type { FeatureTool } from "./featureTools";

// Failures these guard against: a volume in the wrong place, on the wrong side or too deep; a hint
// where the feature does more than a plain sweep; red where nothing is cut, or green inside the part;
// a hint drawn on an old shape that another change has already moved.

type Vec3 = readonly [number, number, number];
const bracket = Schema.decodeSync(Schema.Array(FeatureSchema))(recorded);
const named = (name: string) => bracket.find((feature) => feature.name === name)!;
const PART = "JHD";

const id = "0123456789abcdef01234567";
const decodeDraft = Schema.decodeUnknownSync(CadDraft);
const draftOf = (working: ReadonlyArray<OnshapeFeature>, base = bracket) =>
  decodeDraft({
    manifest: {
      formatVersion: 1,
      name: "Bracket",
      source: { documentId: id, workspaceId: id, elementId: id, microversionId: id },
      accountId: id,
      apiVersion: "v17",
      serializationVersion: "1",
      libraryVersion: 1,
      featureStatuses: {},
      syncedAt: "2026-12-23T06:00:00.000Z",
    },
    baseFeatures: base,
    workingFeatures: working,
    variableTables: [],
    variableStudios: [],
    variableChanges: [],
    variableStudios: [],
    variableChanges: [],
    revision: 2,
    operations: [],
    workingFilesProblem: null,
  });
const change = (name: string, key: string, expression: string, from = bracket) =>
  from.map((feature) => (feature.name === name ? setSize(feature, key, expression) : feature));

/**
 * The recorded bracket, as solids to add and take away: a plate of 80 by 50 by 12 mm, a boss of 24 mm
 * up to 27 mm, a bore of 8 mm through both, and one drilled hole of 6 mm in a corner.
 */
const plate = ([x, y, z]: Vec3) => Math.abs(x) < 0.04 && Math.abs(y) < 0.025 && z > 0 && z < 0.012;
const round =
  (cx: number, cy: number, radius: number, top: number) =>
  ([x, y, z]: Vec3) =>
    Math.hypot(x - cx, y - cy) < radius && z > 0 && z < top;
const [boss, bore, drill] = [
  round(0, 0, 0.012, 0.027),
  round(0, 0, 0.004, 0.027),
  round(0.03, 0.017, 0.003, 0.012),
];
const isBracket = (point: Vec3) => (plate(point) || boss(point)) && !bore(point) && !drill(point);

/** Answers like the viewer, by walking along each ray in steps finer than any wall here. */
type Solid = (point: Vec3) => boolean;
const modelOf = (
  isSolid: Solid,
  boxes: Readonly<Record<string, ReturnType<typeof box>>> = {},
): HintModel => ({
  boundsOf: async (featureId) => boxes[featureId] ?? null,
  crossings: async (_partId, rays) => {
    return rays.map(({ from, toward }: CadRay) => {
      const at = (distance: number): Vec3 => [
        from[0] + toward[0] * distance,
        from[1] + toward[1] * distance,
        from[2] + toward[2] * distance,
      ];
      // Where the ray comes within 0.2 m of the middle, which is all there is.
      const near = -(from[0] * toward[0] + from[1] * toward[1] + from[2] * toward[2]);
      const found: Array<CadCrossing> = [];
      let inside = false;
      for (let step = 0; step <= 4000; step++) {
        const distance = near - 0.2 + step * 0.0001 + 0.00005;
        if (isSolid(at(distance)) === inside) continue;
        inside = !inside;
        // The real one is exact on flat walls, and the walls here are on whole steps.
        found.push({ at: distance - 0.00005, enters: inside });
      }
      return found;
    });
  },
  outlineOf: async () => null,
});
const box = (min: Vec3, max: Vec3, partId = PART) => ({ min, max, partIds: [partId] });
const BOXES = {
  [named("Base").featureId]: box([-0.04, -0.025, 0], [0.04, 0.025, 0.012]),
  [named("Boss").featureId]: box([-0.012, -0.012, 0.012], [0.012, 0.012, 0.027]),
  [named("Bore").featureId]: box([-0.004, -0.004, 0], [0.004, 0.004, 0.027]),
  [named("Drill").featureId]: box([0.027, 0.014, 0], [0.033, 0.02, 0.012]),
  [named("Drill pattern").featureId]: box([-0.033, -0.02, 0], [0.033, 0.02, 0.012]),
  [named("Corner fillet").featureId]: box([-0.04, -0.025, 0], [0.04, 0.025, 0.012]),
  [named("Root fillet").featureId]: box([-0.014, -0.014, 0.012], [0.014, 0.014, 0.014]),
};
const model = modelOf(isBracket, BOXES);

/** What a list of volumes covers, in whole tenths of millimeters. */
const extent = (volumes: ReadonlyArray<CadHintVolume>) =>
  volumes.map(({ effect, loops, along }) => {
    const points = loops[0]!.flatMap((point) => [
      point,
      point.map((value, axis) => value + along[axis]!),
    ]);
    const side = (pick: (...values: ReadonlyArray<number>) => number) =>
      // Never -0, which is another number to a test.
      [0, 1, 2].map(
        (axis) => 0 + Math.round(pick(...points.map((point) => point[axis]!)) * 1e4) / 10,
      );
    return { effect, min: side(Math.min), max: side(Math.max), holes: loops.length - 1 };
  });
const hintOf = async (name: string, working: ReadonlyArray<OnshapeFeature>, shape = model) => {
  const hint = await hintForFeature({
    draft: draftOf(working),
    featureId: named(name).featureId,
    model: shape,
  });
  return hint !== null && "volumes" in hint ? extent(hint.volumes) : hint;
};

describe("evaluated sizes", () => {
  it("works out what is certain and nothing else", () => {
    const at = (expression: string) =>
      evaluateSize(expression, draftOf(bracket), bracket.length, "length");
    const known = [
      "9 mm",
      "0.25 in",
      "(1 + 2) * 3 mm",
      "#thk + 15 mm",
      "#width / 2",
      "-3 mm",
      "3/8 in",
    ];
    expect(known.map((text) => Math.round((at(text) ?? NaN) * 1e7) / 1e4)).toEqual([
      9, 6.35, 9, 27, 40, -3, 9.525,
    ]);
    const unknown = [
      "9",
      "45 deg",
      "9 mm mm",
      "",
      "#gone",
      "sqrt(4) * 1 mm",
      "2 mm * 3 mm",
      "1 mm / 0",
      "12 mm / 2 mm",
    ];
    expect(unknown.filter((text) => at(text) !== null)).toEqual([]);
    // Only what stands above a feature counts for it.
    expect(evaluateSize("#thk", draftOf(bracket), 1, "length")).toBeNull();
  });
});

describe("a changed size", () => {
  it("cuts a ring for a bigger bore", async () => {
    expect(await hintOf("Bore", change("Bore", "holeDiameterV3", "14 mm"))).toEqual([
      { effect: "cut", min: [-7, -7, 0], max: [7, 7, 27], holes: 1 },
    ]);
  });

  it("says nothing about taking something back, which depends on what was there before", async () => {
    expect(await hintOf("Bore", change("Bore", "holeDiameterV3", "5 mm"))).toEqual({
      none: "unsure",
    });
  });

  it("gives no hint when nothing changed, and says so when it is not sure", async () => {
    expect(await hintOf("Boss", bracket)).toBeNull();
    // The pattern repeats this one, so there would be three more places.
    expect(await hintOf("Drill", change("Drill", "depth", "5 mm"))).toEqual({ none: "unsure" });
    expect(await hintOf("Corner fillet", change("Corner fillet", "radius", "4 mm"))).toEqual({
      none: "fillet",
    });
    expect(await hintOf("#thk", change("#thk", "lengthValue", "14 mm"))).toEqual({
      none: "unsure",
    });
    // The bore would leave the boss, so its wall is not the same all around.
    expect(await hintOf("Bore", change("Bore", "holeDiameterV3", "30 mm"))).toEqual({
      none: "unsure",
    });
    // A longer boss would need all that was built after it.
    expect(await hintOf("Boss", change("Boss", "depth", "39 mm"))).toEqual({ none: "unsure" });
  });
});

/** What a hand-made Part Studio can hold around a change that looks simple. */
describe("everything else in the same space", () => {
  const unsure = { none: "unsure" };
  const like = (name: string, featureId: string, inputs: Readonly<Record<string, unknown>>) => ({
    ...named(name),
    featureId: named(name).featureId.constructor(featureId),
    parameters: [
      ...(named(name).parameters as ReadonlyArray<{ parameterId: string }>).filter(
        ({ parameterId }) => !(parameterId in inputs),
      ),
      ...Object.entries(inputs).map(([parameterId, value]) => ({ parameterId, value })),
    ],
  });
  const hintIn = async (
    base: ReadonlyArray<OnshapeFeature>,
    name: string,
    key: string,
    expression: string,
    shape: HintModel,
  ) => {
    const hint = await hintForFeature({
      draft: draftOf(change(name, key, expression, base), base),
      featureId: named(name).featureId,
      model: shape,
    });
    return hint !== null && "volumes" in hint ? extent(hint.volumes) : hint;
  };

  it("notices a pending change that goes through the same space without a link to it", async () => {
    expect(await widerBore(change("Boss", "depth", "39 mm", unlinked))).toEqual(unsure);
    expect(await widerBore(unlinked)).toHaveLength(1);
  });

  /** The bore's point on the Top plane, as for a hole drawn before the boss was thought of. */
  const unlinked = bracket.map((feature): OnshapeFeature =>
    feature.name === "Bore point"
      ? ({ ...feature, parameters: named("Boss sketch").parameters } as OnshapeFeature)
      : feature,
  );
  const widerBore = async (
    working: ReadonlyArray<OnshapeFeature>,
    base: ReadonlyArray<OnshapeFeature> = unlinked,
    shape = model,
  ) => {
    const hint = await hintForFeature({
      draft: draftOf(change("Bore", "holeDiameterV3", "14 mm", working), base),
      featureId: named("Bore").featureId,
      model: shape,
    });
    return hint !== null && "volumes" in hint ? extent(hint.volumes) : hint;
  };

  it("follows a pending sketch or variable to the feature it drives", async () => {
    const thinner = unlinked.map((feature) =>
      feature.name === "Boss sketch"
        ? (JSON.parse(
            JSON.stringify(feature).replace('"radius":0.012', '"radius":0.006'),
          ) as typeof feature)
        : feature,
    );
    expect(thinner).not.toEqual(unlinked);
    expect(await widerBore(thinner)).toEqual(unsure);
    // Here a variable drives the boss and nothing else.
    const driven = [
      { ...like("#thk", "Tall", { name: "tall" }), name: "#tall" } as OnshapeFeature,
      ...change("Boss", "depth", "#tall + 15 mm", unlinked),
    ];
    const taller = driven.map((feature) =>
      feature.name === "#tall" ? setSize(feature, "lengthValue", "24 mm") : feature,
    );
    expect(await widerBore(driven, driven)).toHaveLength(1);
    expect(await widerBore(taller, driven)).toEqual(unsure);
  });

  it("does not cut a hole into what was built after it", async () => {
    const later = [...unlinked, like("Boss", "Block", {}) as OnshapeFeature];
    const withBlock = (at: number) =>
      modelOf(isBracket, { ...BOXES, Block: box([at, -0.01, 0], [at + 0.01, 0.01, 0.012]) });
    expect(await widerBore(later, later, withBlock(0.006))).toEqual(unsure);
    expect(await widerBore(later, later, withBlock(0.02))).toHaveLength(1);
    // The same block far away, and a mirror that puts its copy beside the bore.
    const copy = {
      ...like("Drill pattern", "Copy", {}),
      featureType: "mirror",
    } as OnshapeFeature;
    const mirrored = [
      ...later,
      JSON.parse(
        JSON.stringify(copy).replaceAll(String(named("Drill").featureId), "Block"),
      ) as OnshapeFeature,
    ];
    const shape = modelOf(isBracket, {
      ...BOXES,
      Block: box([0.02, -0.01, 0], [0.03, 0.01, 0.012]),
      Copy: box([0.006, -0.01, 0], [0.016, 0.01, 0.012]),
    });
    expect(await widerBore(mirrored, mirrored, shape)).toEqual(unsure);
    // The mirror can also name a pattern of the block instead of the block.
    const [pattern, mirror] = ["Row", "Copy"].map((id, index) => {
      const source = index === 0 ? "Block" : "Row";
      const text = JSON.stringify({ ...copy, featureId: id });
      return JSON.parse(
        text.replaceAll(String(named("Drill").featureId), source),
      ) as OnshapeFeature;
    });
    const nested = [...later, pattern!, mirror!];
    expect(await widerBore(nested, nested, shape)).toEqual(unsure);
  });

  it("does not show one place when the whole part is copied or changed later", async () => {
    const later = (featureType: string, inputs: Readonly<Record<string, unknown>>) => [
      ...bracket,
      { ...like("Drill pattern", "Later", inputs), featureType } as OnshapeFeature,
    ];
    const bigger = ["Bore", "holeDiameterV3", "14 mm", model] as const;
    expect(await hintIn(later("mirror", { patternType: "PART" }), ...bigger)).toEqual(unsure);
    expect(await hintIn(later("linearPattern", { patternType: "FACE" }), ...bigger)).toEqual(
      unsure,
    );
    expect(await hintIn(later("moveFace", {}), ...bigger)).toEqual(unsure);
    expect(await hintIn(later("mirror", { patternType: "FEATURE" }), ...bigger)).toHaveLength(1);
  });

  it("does not stop at the first of several parts", async () => {
    const other = box([-0.04, -0.025, -0.01], [0.04, 0.025, 0], "Other");
    const under = [...unlinked, like("Boss sketch", "Under", {}) as OnshapeFeature];
    expect(await widerBore(under, under, modelOf(isBracket, { ...BOXES, Under: other }))).toEqual(
      unsure,
    );
  });

  it("does not trust a shape that lacks a feature the user just switched back on", async () => {
    const off = [...unlinked, { ...like("Boss", "Block", {}), suppressed: true } as OnshapeFeature];
    const on = off.map((feature) => ({ ...feature, suppressed: false }) as OnshapeFeature);
    expect(await widerBore(off, off)).toHaveLength(1);
    expect(await widerBore(on, off)).toEqual(unsure);
  });

  it("does not widen a through hole into a rib, an opening or a chamfer", async () => {
    const bigger = ["Bore", "holeDiameterV3", "14 mm"] as const;
    const rib: Solid = (p) =>
      isBracket(p) || (p[0] > 0.005 && p[0] < 0.02 && p[2] > -0.01 && p[2] < 0);
    const chamfer: Solid = (p) => isBracket(p) && !(p[2] > 0.026 && Math.hypot(p[0], p[1]) < 0.005);
    const opening: Solid = (p) =>
      isBracket(p) ||
      (p[2] > 0.027 && p[2] < 0.03 && Math.hypot(p[0], p[1]) > 0.005 && boss([p[0], p[1], 0.02]));
    for (const solid of [rib, opening, chamfer]) {
      const bore1 = solid === chamfer ? 0.026 : 0.027;
      const boxes = {
        ...BOXES,
        [named("Bore").featureId]: box([-0.004, -0.004, 0], [0.004, 0.004, bore1]),
      };
      expect(await hintIn(bracket, ...bigger, modelOf(solid, boxes))).toEqual(unsure);
    }
  });

  it("measures a blind hole's depth from its sketch, which only the tip gives away", async () => {
    const tip = 0.002 / Math.tan((59 * Math.PI) / 180);
    const blind = (
      surface: number,
      depth: number,
    ): readonly [ReadonlyArray<OnshapeFeature>, HintModel] => {
      const hole = like("Bore", String(named("Bore").featureId), {
        endStyleV2: "BLIND",
      }) as OnshapeFeature;
      const withDepth = {
        ...hole,
        parameters: [
          ...(hole.parameters as ReadonlyArray<object>),
          { btType: "BTMParameterQuantity-147", parameterId: "holeDepthV3", expression: "6 mm" },
        ],
      } as OnshapeFeature;
      const base = [
        named("Base sketch"),
        named("Base"),
        setSize(withDepth, "holeDiameterV3", "4 mm"),
      ];
      const bottom = surface - depth;
      const inHole: Solid = ([x, y, z]) => {
        const across = Math.hypot(x, y);
        return z < surface && across < 0.002 && z > bottom - tip * (1 - across / 0.002);
      };
      return [
        base,
        modelOf((point) => plate(point) && !inHole(point) && point[2] < surface, {
          [named("Base").featureId]: box([-0.04, -0.025, 0], [0.04, 0.025, surface]),
          [named("Bore").featureId]: box([-0.002, -0.002, bottom - tip], [0.002, 0.002, surface]),
        }),
      ];
    };
    const [base, onSurface] = blind(0.012, 0.006);
    expect(await hintIn(base, "Bore", "holeDepthV3", "8 mm", onSurface)).toEqual([
      { effect: "cut", min: [-2, -2, 4], max: [2, 2, 6], holes: 0 },
    ]);
    expect(await hintIn(base, "Bore", "holeDiameterV3", "8 mm", onSurface)).toEqual([
      { effect: "cut", min: [-4, -4, 6], max: [4, 4, 12], holes: 1 },
    ]);
    // The tip would come out below.
    expect(await hintIn(base, "Bore", "holeDepthV3", "11.5 mm", onSurface)).toEqual(unsure);
    // The sketch floats a millimeter above, so the hole is that much shallower than it says.
    const [, recessed] = blind(0.012, 0.005);
    expect(await hintIn(base, "Bore", "holeDepthV3", "8 mm", recessed)).toEqual(unsure);
  });
});

describe("a new feature", () => {
  const hole = (input: Partial<Extract<FeatureTool, { kind: "hole" }>> = {}): FeatureTool => ({
    kind: "hole",
    pick: {
      kind: "face",
      id: "JXK",
      partId: PART,
      point: [0.022, 0, 0.012],
      normal: [0, 0, 1],
      featureIds: [named("Base").featureId],
    },
    spot: { x: 0.022, y: 0 },
    unread: {},
    size: "4 mm",
    through: true,
    depth: "",
    ...input,
  });
  const toolHint = async (tool: FeatureTool, shape = model, working = bracket) => {
    const hint = await hintForTool({ draft: draftOf(working), tool, model: shape });
    return hint !== null && "volumes" in hint ? extent(hint.volumes) : hint;
  };

  it("goes through the part and no further, or as deep as typed", async () => {
    expect(await toolHint(hole())).toEqual([
      { effect: "cut", min: [20, -2, 0], max: [24, 2, 12], holes: 0 },
    ]);
    expect(await toolHint(hole({ through: false, depth: "4 mm" }))).toEqual([
      { effect: "cut", min: [20, -2, 8], max: [24, 2, 12], holes: 0 },
    ]);
    // The tip goes 1.2 mm deeper, which would come out below.
    expect(await toolHint(hole({ through: false, depth: "11 mm" }))).toEqual({ none: "unsure" });
    // Deeper than the plate is thick.
    expect(await toolHint(hole({ through: false, depth: "40 mm" }))).toEqual([
      { effect: "cut", min: [20, -2, 0], max: [24, 2, 12], holes: 0 },
    ]);
    // Typing a position moves it.
    expect(await toolHint(hole({ spot: { x: -0.02, y: 0.01 } }))).toEqual([
      { effect: "cut", min: [-22, 8, 0], max: [-18, 12, 12], holes: 0 },
    ]);
  });

  it("drills from the side it was clicked on, in one piece for every wall", async () => {
    const box2: (point: Vec3) => boolean = (point) =>
      plate(point) && !(Math.abs(point[1]) < 0.015 && Math.abs(point[0]) < 0.035);
    const front = hole({
      pick: {
        kind: "face",
        id: "JWS",
        partId: PART,
        point: [0.01, -0.025, 0.006],
        normal: [0, -1, 0],
        featureIds: [named("Base").featureId],
      },
      spot: { x: 0.01, y: 0.006 },
    });
    expect(await toolHint(front, modelOf(box2))).toEqual([
      { effect: "cut", min: [8, -25, 4], max: [12, -15, 8], holes: 0 },
      { effect: "cut", min: [8, 15, 4], max: [12, 25, 8], holes: 0 },
    ]);
  });

  it("gives no hint where the hole would not be whole, or is not finished", async () => {
    // Half over the edge, half in the drilled hole, and half in the boss.
    for (const spot of [
      { x: 0.04, y: 0 },
      { x: 0.031, y: 0.02 },
      { x: 0.013, y: 0 },
    ]) {
      expect([spot, await toolHint(hole({ spot }))]).toEqual([spot, { none: "unsure" }]);
    }
    expect(await toolHint(hole({ size: "" }))).toBeNull();
    expect(await toolHint(hole({ size: "4" }))).toBeNull();
    expect(await toolHint(hole({ through: false }))).toBeNull();
    expect(await toolHint(hole({ unread: { x: "#a" } }))).toBeNull();
    expect(await toolHint(hole({ pick: null, spot: null }))).toBeNull();
    expect(await toolHint({ kind: "fillet", picks: [], size: "2 mm" })).toBeNull();
    const edge = { kind: "edge", id: "KWRB", partId: PART, point: [0, 0, 0] } as const;
    expect(await toolHint({ kind: "fillet", picks: [edge], size: "2 mm" })).toEqual({
      none: "fillet",
    });
    expect(await toolHint({ kind: "chamfer", picks: [edge], size: "2 mm" })).toEqual({
      none: "chamfer",
    });
  });

  it("does not look up every feature for a new hole", async () => {
    // On a model with many faces that would hold up clicks.
    const asked: Array<string> = [];
    const counting: HintModel = {
      ...model,
      boundsOf: (featureId) => {
        asked.push(featureId);
        return model.boundsOf(featureId);
      },
    };
    expect(await toolHint(hole(), counting)).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  it("gives no hint on a face that another change moves", async () => {
    const thicker = change("#thk", "lengthValue", "14 mm");
    expect(await toolHint(hole(), model, thicker)).toEqual({ none: "unsure" });
    const taller = change("Boss", "depth", "39 mm");
    expect(await toolHint(hole(), model, taller)).toHaveLength(1);
    const across = change("Corner fillet", "radius", "4 mm");
    expect(await toolHint(hole(), model, across)).toEqual({ none: "unsure" });
  });

  it("pushes and cuts a clicked face by its own outline", async () => {
    const square: ReadonlyArray<Vec3> = [
      [0.02, -0.02, 0.012],
      [0.035, -0.02, 0.012],
      [0.035, -0.01, 0.012],
      [0.02, -0.01, 0.012],
    ];
    const withOutline: HintModel = { ...model, outlineOf: async () => [square] };
    const { pick } = hole() as Extract<FeatureTool, { kind: "hole" }>;
    const extrude = (operation: "ADD" | "REMOVE", size: string): FeatureTool => ({
      kind: "extrude",
      pick,
      size,
      operation,
    });
    expect(await toolHint(extrude("ADD", "5 mm"), withOutline)).toEqual([
      { effect: "add", min: [20, -20, 12], max: [35, -10, 17], holes: 0 },
    ]);
    expect(await toolHint(extrude("REMOVE", "5 mm"), withOutline)).toEqual([
      { effect: "cut", min: [20, -20, 7], max: [35, -10, 12], holes: 0 },
    ]);
    expect(await toolHint(extrude("ADD", "5 mm"))).toEqual({ none: "unsure" });
  });
});
