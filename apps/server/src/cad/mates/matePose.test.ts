import { expect, it } from "@effect/vitest";
import { combined } from "@t3tools/shared/cadAssembly";

import { matePose, type MateSeat } from "./matePose.ts";

// Failures to guard against: moving around the origin instead of the chosen end, replacing a
// part's rotation, reflecting it on flip, applying the offset along the wrong axis, losing a
// bracket's second hole, inventing a twist for a revolute, sliding past a stop, or pretending
// that a missing axis, a skew pair of holes or a non-rigid place can be solved.
const upright = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const moving = { at: [0.11, 0, 0], z: [0, 0, 1] } satisfies MateSeat;
const fixed = { at: [0, 0.05, 0.02], z: [-1, 0, 0] } satisfies MateSeat;
const original = upright.with(12, 0.1);
const at = (place: ReadonlyArray<number>, x: number, y: number, z: number) =>
  combined(place, [...upright.slice(0, 12), x, y, z, 1]).slice(12, 15);
const near = (numbers: ReadonlyArray<number>) => numbers.map((n) => expect.closeTo(n, 9));

it("places the end of a revolute on the bearing axis without turning about that axis", () => {
  const pose = matePose(original, moving, fixed, { kind: "revolute", offset: 0.004 });
  expect(pose?.free).toBe("turn");
  expect(at(pose!.place, 0.01, 0, 0)).toEqual(near([-0.004, 0.05, 0.02]));
  expect(pose!.place.slice(8, 11)).toEqual(near([1, 0, 0]));
  expect(pose!.place.slice(4, 7)).toEqual(near([0, 1, 0]));
  expect(pose!.radians).toBeCloseTo(Math.PI / 2);
  expect(pose!.meters).toBeCloseTo(Math.hypot(0.114, 0.05, 0.02));
});

it("flips the moving end, never the direction of the offset", () => {
  const pose = matePose(original, moving, fixed, { kind: "fastened", flip: true, offset: 0.004 });
  expect(pose?.free).toBe("none");
  expect(at(pose!.place, 0.01, 0, 0)).toEqual(near([-0.004, 0.05, 0.02]));
  expect(pose!.place.slice(8, 11)).toEqual(near([-1, 0, 0]));
  expect(pose!.place.slice(0, 3)).toEqual(near([0, 0, 1]));
});

it("uses the line to the second hole to turn a fastened bracket that is already rotated", () => {
  const place = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0.11, 0, 0, 1];
  const target = { at: [0.03, 0.04, 0], z: [0, 0, -1] } satisfies MateSeat;
  const pair = { from: [0.11, 0.02, 0], to: [0.05, 0.04, 0] } as const;
  const pose = matePose(place, moving, target, { kind: "fastened", pair });
  expect(at(pose!.place, 0, 0, 0)).toEqual(near(target.at));
  expect(at(pose!.place, 0.02, 0, 0)).toEqual(near(pair.to));
  expect(pose!.radians).toBeCloseTo(Math.PI / 2);
  for (const to of [[0.052, 0.04, 0], [0.05, 0.04, 0.001], target.at]) {
    expect(matePose(place, moving, target, { kind: "fastened", pair: { ...pair, to } })).toBeNull();
  }
});

it("matches connector x axes only for a mate that removes twist", () => {
  const from = { ...moving, x: [1, 0, 0] };
  const to = { ...moving, z: [0, 0, -1], x: [0, 1, 0] };
  const fastened = matePose(original, from, to, { kind: "fastened" });
  expect(fastened!.place.slice(0, 3)).toEqual(near([0, 1, 0]));
  expect(matePose(original, from, to, { kind: "revolute" })!.place).toEqual(near(original));
});

it("makes a half turn around a perpendicular axis and leaves a slide along the rail", () => {
  const from = { ...moving, x: [1, 0, 0] };
  const to = { ...moving, at: [0, 0, 0.1], x: [1, 0, 0] };
  const pose = matePose(original, from, to, { kind: "slider", range: [-0.04, 0.06], offset: 0.02 });
  expect(pose?.free).toBe("slide");
  expect(pose!.place).toEqual(near([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, -0.01, 0, 0.12, 1]));
  expect(pose!.radians).toBeCloseTo(Math.PI);
  expect(
    matePose(original, from, to, { kind: "slider", range: [0, 0.06], offset: -0.001 }),
  ).toBeNull();
  expect(matePose(original, from, to, { kind: "slider", range: [0, 0] })).toBeNull();
});

it("rejects non-rigid and incomplete inputs instead of making a pose", () => {
  const options = { kind: "fastened" } as const;
  for (const place of [original.with(0, -1), original.with(4, 0.2), original.slice(0, 14)])
    expect(matePose(place, moving, fixed, options)).toBeNull();
  for (const bad of [{ z: [0, 0, 0] }, { z: [0, 1] }, { x: [0, 0, 1] }, { at: [NaN, 0, 0] }])
    expect(matePose(original, { ...moving, ...bad }, fixed, options)).toBeNull();
  expect(matePose(original, moving, fixed, { ...options, offset: Infinity })).toBeNull();
});
