import { CadBatch } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { isHoleAt, misplacedHoles, rememberHole } from "./batchFindings";

type Vec3 = readonly [number, number, number];

/** Measured on a real Part Studio: the clicked spot, the way the face looks, and the hole's box. */
const BUILT: ReadonlyArray<
  readonly [name: string, point: Vec3, normal: Vec3, min: Vec3, max: Vec3]
> = [
  ["topThrough", [0.022, 0, 0.012], [0, 0, 1], [0.02, -0.002, 0], [0.024, 0.002, 0.012]],
  ["topBlind", [-0.022, 0, 0.012], [0, 0, 1], [-0.024, -0.002, 0.006798], [-0.02, 0.002, 0.012]],
  ["bottomThrough", [0.025, 0.005, 0], [0, 0, -1], [0.023, 0.003, 0], [0.027, 0.007, 0.012]],
  ["bottomBlind", [-0.025, 0.005, 0], [0, 0, -1], [-0.027, 0.003, 0], [-0.023, 0.007, 0.005202]],
  [
    "frontThrough",
    [0.015, -0.025, 0.003],
    [0, -1, 0],
    [0.0135, -0.025, 0.0015],
    [0.0165, 0.025, 0.0045],
  ],
  [
    "frontBlind",
    [-0.024, -0.025, 0.006],
    [0, -1, 0],
    [-0.0255, -0.025, 0.0045],
    [-0.0225, -0.019099, 0.0075],
  ],
  [
    "backThrough",
    [-0.015, 0.025, 0.003],
    [0, 1, 0],
    [-0.0165, -0.025, 0.0015],
    [-0.0135, 0.025, 0.0045],
  ],
  [
    "backBlind",
    [0.024, 0.025, 0.006],
    [0, 1, 0],
    [0.0225, 0.019099, 0.0045],
    [0.0255, 0.025, 0.0075],
  ],
  [
    "leftThrough",
    [-0.04, -0.01, 0.009],
    [-1, 0, 0],
    [-0.04, -0.0115, 0.0075],
    [0.04, -0.0085, 0.0105],
  ],
  [
    "leftBlind",
    [-0.04, 0.002, 0.006],
    [-1, 0, 0],
    [-0.04, 0.0005, 0.0045],
    [-0.034099, 0.0035, 0.0075],
  ],
  ["rightThrough", [0.04, 0.01, 0.009], [1, 0, 0], [-0.04, 0.0085, 0.0075], [0.04, 0.0115, 0.0105]],
  [
    "rightBlind",
    [0.04, -0.002, 0.006],
    [1, 0, 0],
    [0.034099, -0.0035, 0.0045],
    [0.04, -0.0005, 0.0075],
  ],
  [
    "topThroughInches",
    [0, 0.02, 0.012],
    [0, 0, 1],
    [-0.00254, 0.01746, 0],
    [0.00254, 0.02254, 0.012],
  ],
];

const decodeBatch = Schema.decodeUnknownSync(CadBatch);
/** A batch with a plate this thick, a hole in it, what `after` adds, and a sketch deleted. */
const sent = (
  thickness: string,
  {
    after = [],
    ...changed
  }: { readonly after?: ReadonlyArray<string>; readonly checkedAgainst?: string } = {},
) =>
  decodeBatch({
    batchId: "batch-1",
    plan: {
      source: Object.fromEntries(
        ["documentId", "workspaceId", "elementId", "microversionId"].map((key) => [
          key,
          "0123456789abcdef01234567",
        ]),
      ),
      draftRevision: 3,
      operations: [
        ...["Base", "Hole point", "Hole", ...after].map((name) => ({
          _tag: "add-feature",
          afterFeatureId: null,
          feature: {
            btType: "BTMFeature-134",
            featureId: `New${name.replace(" ", "")}`,
            featureType: name === "Hole" ? "hole" : name === "Hole point" ? "newSketch" : "extrude",
            name,
            parameters: name === "Base" ? [{ parameterId: "depth", expression: thickness }] : [],
          },
        })),
        // Those come last, wherever they were.
        { _tag: "delete-feature", featureId: "FOld" },
      ],
    },
    state: { _tag: "ready-to-merge", problems: [] },
    branchWorkspaceId: null,
    checkedAgainst: "0123456789abcdef01234567",
    checkedBranch: "0123456789abcdef01234567",
    replacedBranchIds: [],
    featureIds: { NewBase: "FBase", NewHolepoint: "FPoint", NewHole: "FHole" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...changed,
  });

describe("hole position check", () => {
  it("finds a sealed pocket on a face with a name, unless the face can have moved", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    });
    using _storage = { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
    const [base, , , deletion] = sent("12 mm").plan.operations;
    rememberHole(
      "NewHole",
      {
        kind: "face",
        id: "T65",
        partId: "B1",
        point: [0.022, 0, 0.012],
        normal: [0, 0, 1],
        named: { face: "the top", part: "the plate", isCertain: true },
      },
      { operations: [base!, deletion!], variableChanges: [] },
    );
    /** What the check says of a hole that ends at this height. Onshape is asked about new holes only. */
    const found = (batch: CadBatch, top: number, x = 0.022) =>
      misplacedHoles(batch, {
        boundsOf: async (id) =>
          id === "FHole"
            ? { min: [x - 0.002, -0.002, 0], max: [x + 0.002, 0.002, top], partIds: ["JHD"] }
            : null,
      });
    expect(await found(sent("12 mm"), 0.012)).toEqual([]);
    expect(await found(sent("12 mm"), 0.009)).toEqual(["Hole"]);
    // The plate got thicker since, so only the place on its face counts.
    expect(await found(sent("14 mm"), 0.014)).toEqual([]);
    expect(await found(sent("14 mm"), 0.014, 0.03)).toEqual(["Hole"]);
    // What came after can have cut into the face, and so can someone else in Onshape.
    expect(await found(sent("12 mm", { after: ["Cut"] }), 0.009)).toEqual([]);
    const elsewhere = sent("12 mm", { checkedAgainst: "f".repeat(24) });
    expect(await found(elsewhere, 0.014)).toEqual([]);
    expect(await found(elsewhere, 0.014, 0.03)).toEqual(["Hole"]);
  });

  it("does not hold a face that the draft had moved before the click against the hole", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    });
    using _storage = { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
    // Clicked on Onshape's plate of 12 mm, which the draft had made 14 mm by then.
    const named = { face: "the top", part: "the plate", isCertain: true };
    const pick = { kind: "face", id: "JXK", partId: "JHD", named } as const;
    rememberHole("NewHole", { ...pick, point: [0.022, 0, 0.012], normal: [0, 0, 1] }, null);
    const found = (x: number) =>
      misplacedHoles(sent("14 mm"), {
        boundsOf: async () => ({
          min: [x - 0.002, -0.002, 0],
          max: [x + 0.002, 0.002, 0.014],
          partIds: ["JHD"],
        }),
      });
    expect(await found(0.022)).toEqual([]);
    expect(await found(0.03)).toEqual(["Hole"]);
  });

  it("accepts every hole that Onshape built where it was clicked", () => {
    const refused = BUILT.filter(
      ([, point, normal, min, max]) => !isHoleAt({ min, max }, { point, normal }),
    );
    expect(refused.map(([name]) => name)).toEqual([]);
  });

  it("refuses the sealed pockets that Onshape built inside the part and called fine", () => {
    const front = { point: [0.01, -0.025, 0.006], normal: [0, -1, 0] } as const;
    const left = { point: [-0.04, 0.008, 0.006], normal: [-1, 0, 0] } as const;
    expect(isHoleAt({ min: [0.0085, 0, 0.0045], max: [0.0115, 0.0069, 0.0075] }, front)).toBe(
      false,
    );
    expect(isHoleAt({ min: [0, 0.0065, 0.0045], max: [0.0069, 0.0095, 0.0075] }, left)).toBe(false);
  });

  it("refuses a hole beside the spot, or one that stops short of the face", () => {
    const [, point, normal, min, max] = BUILT.find(([name]) => name === "rightThrough")!;
    const moved = (axis: 0 | 1 | 2, by: number) => ({
      min: min.with(axis, min[axis] + by) as unknown as Vec3,
      max: max.with(axis, max[axis] + by) as unknown as Vec3,
    });
    expect(isHoleAt(moved(1, 0.002), { point, normal })).toBe(false);
    expect(isHoleAt(moved(0, -0.002), { point, normal })).toBe(false);
  });

  it("does not hold a face that moved in the same Apply against the hole", () => {
    // The plate went from 12 to 14 mm, and the hole opens on its new top.
    const box = { min: [0.02, -0.002, 0], max: [0.024, 0.002, 0.014] } as const;
    const spot = { point: [0.022, 0, 0.012], normal: [0, 0, 1] } as const;
    expect(isHoleAt(box, spot)).toBe(false);
    expect(isHoleAt(box, spot, true)).toBe(true);
    expect(isHoleAt(box, { ...spot, point: [0.03, 0, 0.012] }, true)).toBe(false);
  });

  it("does so on a face that is turned too", () => {
    // A plate turned by 45 degrees went from 12 to 6 mm, with a 4 mm hole through it.
    const turned = Math.SQRT1_2;
    const reach = 0.003 * turned + 0.002 * turned;
    const at = 0.003 * turned;
    const box = {
      min: [at - reach, at - reach, 0.008],
      max: [at + reach, at + reach, 0.012],
    } as const;
    const clicked = (aside: number, z = 0.01) =>
      ({
        point: [(0.012 - aside) * turned, (0.012 + aside) * turned, z],
        normal: [turned, turned, 0],
      }) as const;
    expect(isHoleAt(box, clicked(0), true)).toBe(true);
    expect(isHoleAt(box, clicked(0))).toBe(false);
    expect(isHoleAt(box, clicked(0.002), true)).toBe(false);
    expect(isHoleAt(box, clicked(0, 0.014), true)).toBe(false);
  });
});
