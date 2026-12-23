import { describe, expect, it } from "vite-plus/test";

import { isHoleAt } from "./batchFindings";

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

describe("hole position check", () => {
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
});
