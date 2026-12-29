import {
  type CadFrameTiming,
  OnshapeFeatureId,
  type CadColor,
  type CadModelHeader,
  type CadPart,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";

import { stubGlobal } from "../../../test/render";
import { createCadViewer } from "./cadViewer";
import type { CadViewerReply } from "./cadViewerProtocol";
import {
  CAMERA_MOVED_BY_USER,
  type CadCamera,
  type CadHintVolume,
  type CadMeasurement,
  type CadPick,
  type CadSpot,
  type CadViewer,
  type Vec3,
} from "./cadViewerTypes";

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CI draws in software, where a test that draws and clicks several views took over 15 s. What it checks through `until` still has 10 s.
vi.setConfig({ testTimeout: 60_000 });

const RED: CadColor = [220, 30, 30, 255];
const GREEN: CadColor = [30, 200, 30, 255];
const BLUE: CadColor = [30, 60, 220, 255];

interface TestPart {
  readonly copyOf?: string;
  readonly id: string;
  readonly at: readonly [number, number, number];
  readonly color: CadColor;
  readonly paint?: CadPart["faceColors"];
  /** Turned a quarter around Z, so its front faces +X, or to these X, Y and Z axes. */
  readonly turned?: boolean | readonly [Vec3, Vec3, Vec3];
  /** Half the size, from a second mesh. */
  readonly half?: boolean;
  /** What the file says about it. Null leaves it out, as in files from before sections. */
  readonly isSolid?: boolean | null;
  /** The features that made each side, in the order of `SIDES`. */
  readonly makers?: ReadonlyArray<ReadonlyArray<string>>;
}

const CORNERS = Array.from({ length: 8 }, (_, i) => [i & 1, (i >> 1) & 1, i >> 2] as const);
/** Corners of each side of a cube, counterclockwise from outside: left, right, front, back, bottom, top. */
const SIDES = [
  [0, 4, 6, 2],
  [1, 3, 7, 5],
  [0, 1, 5, 4],
  [2, 6, 7, 3],
  [0, 2, 3, 1],
  [4, 5, 7, 6],
] as const;
const [LEFT, RIGHT, FRONT, BACK, BOTTOM, TOP] = [0, 1, 2, 3, 4, 5];
/** Pairs of corners that differ along one axis, then a circle of 16 points around the top. */
const EDGES = CORNERS.flatMap((_, a) =>
  [1, 2, 4].flatMap((bit) => (a & bit ? [] : [[a, a | bit]])),
);
const CIRCLE = EDGES.length;

/**
 * What a mesh stores, for a cylinder as wide and tall as a cube. Its first edge is the top rim, and its
 * faces are the wall, the top and the bottom. With `bored`, a hole of radius 2 mm goes through it.
 */
function cylinder(bored = false) {
  const steps = Array.from({ length: 33 }, (_, i) => (i / 32) * 2 * Math.PI);
  const rim = (z: number, radius = 0.005) =>
    steps.map((angle) => [
      radius * Math.cos(angle % (2 * Math.PI)),
      radius * Math.sin(angle % (2 * Math.PI)),
      z,
    ]);
  const [top, bottom] = [rim(0.005), rim(-0.005)];
  /** Between two rims, given by their first corners. It faces away from the axis, or up. */
  const band = (a: number, b: number) =>
    steps.flatMap((_, i) =>
      i === 32 ? [] : [a + i, a + i + 1, b + i + 1, a + i, b + i + 1, b + i],
    );
  const fan = (first: number, flip: boolean) =>
    steps.flatMap((_, i) => {
      if (i === 0 || i > 30) return [];
      return flip ? [first, first + i + 1, first + i] : [first, first + i, first + i + 1];
    });
  const wall = band(0, 33);
  const faces = bored
    ? [wall, band(66, 132), band(165, 99), band(198, 231)]
    : [wall, fan(66, false), fan(99, true)];
  const upright = (z: number) => steps.flatMap(() => [0, 0, z, 0]);
  const outward = (sign: number) =>
    steps.flatMap((angle) => [
      sign * 32767 * Math.cos(angle),
      sign * 32767 * Math.sin(angle),
      0,
      0,
    ]);
  const holes = [rim(0.005, 0.002), rim(-0.005, 0.002)];
  const ends: Array<number> = [];
  for (const face of faces) ends.push((ends.at(-1) ?? 0) + face.length);
  return {
    positions: [bottom, top, top, bottom, ...(bored ? [...holes, ...holes] : [])].flat(2),
    normals: [
      outward(1),
      outward(1),
      upright(32767),
      upright(-32767),
      ...(bored ? [upright(32767), upright(-32767), outward(-1), outward(-1)] : []),
    ].flat(),
    indices: faces.flat(),
    faceEnds: ends,
    edgePoints: [top, bottom].flat(2),
    edgeEnds: [33, 66],
  };
}

const axesOf = (turned: NonNullable<TestPart["turned"]>): readonly [Vec3, Vec3, Vec3] => {
  if (typeof turned !== "boolean") return turned;
  return turned
    ? [
        [0, 1, 0],
        [-1, 0, 0],
        [0, 0, 1],
      ]
    : [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ];
};

/**
 * A model file of 10 mm cubes, each with a circle of radius 3 mm on top. `bent` gives them two faces of
 * three sides each, `depth` is their size along Y, and `round` makes them cylinders, or "bored" tubes.
 * `halfFirst` stores the mesh of the `half` ones before the other.
 */
function cubes(
  parts: ReadonlyArray<TestPart>,
  {
    bent = false,
    depth = 0.01,
    round = false,
    halfFirst = false,
  }: { bent?: boolean; depth?: number; round?: boolean | "bored"; halfFirst?: boolean } = {},
): ArrayBuffer {
  const size = [0.01, depth, 0.01];
  const place = (corner: number) => CORNERS[corner]!.map((v, axis) => (v - 0.5) * size[axis]!);
  const positions = SIDES.flatMap((side) => side.flatMap(place));
  const normals = SIDES.flatMap((_, side) => {
    const normal = [0, 0, 0, 0];
    normal[side >> 1] = side & 1 ? 32767 : -32767;
    return [normal, normal, normal, normal].flat();
  });
  const indices = SIDES.flatMap((_, side) => [0, 1, 2, 0, 2, 3].map((i) => side * 4 + i));
  const circle = Array.from({ length: 17 }, (_, i) => {
    const angle = (i / 16) * 2 * Math.PI;
    return [0.003 * Math.cos(angle), 0.003 * Math.sin(angle), 0.005];
  });
  const straight = EDGES.flatMap((edge) => edge.flatMap(place));
  const faceEnds = bent ? [18, 36] : SIDES.map((_, side) => (side + 1) * 6);
  const cube = {
    positions,
    normals,
    indices,
    faceEnds,
    edgePoints: [...straight, ...circle.flat()],
    edgeEnds: [...EDGES.map((_, edge) => (edge + 1) * 2), CIRCLE * 2 + 17],
  };
  const whole = round ? cylinder(round === "bored") : cube;
  /** The other way around, so that taking one mesh's data for the other's shows. */
  const half = {
    positions: positions.map((_, i) => positions.at(-3 - i + 2 * (i % 3))! / 2),
    normals: normals.map((_, i) => normals.at(-4 - i + 2 * (i % 4))!),
    indices: indices.map((index) => positions.length / 3 - 1 - index),
    faceEnds,
    edgePoints: [...circle.flat(), ...straight].map((value) => value / 2),
    edgeEnds: [17, ...EDGES.map((_, edge) => 17 + (edge + 1) * 2)],
  };
  const halves = parts.some((part) => part.half);
  const meshes = halves ? (halfFirst ? [half, whole] : [whole, half]) : [whole];
  const all = (name: keyof typeof whole) => meshes.flatMap((mesh) => mesh[name]);
  const arrays = {
    positions: new Float32Array(all("positions")),
    normals: new Int16Array(all("normals")),
    indices: new Uint32Array(all("indices")),
    faceEnds: new Uint32Array(all("faceEnds")),
    edgePoints: new Float32Array(all("edgePoints")),
    edgeEnds: new Uint32Array(all("edgeEnds")),
  };
  const axis = (i: number) => parts.map(({ at }) => at[i]!);
  let byteOffset = 0;
  const section = (array: Float32Array | Int16Array | Uint32Array) => {
    const described = { byteOffset, length: array.length };
    byteOffset += array.byteLength;
    return described;
  };
  const header: CadModelHeader = {
    formatVersion: 1,
    bounds: {
      min: [0, 1, 2].map((i) => Math.min(...axis(i)) - 0.005) as [number, number, number],
      max: [0, 1, 2].map((i) => Math.max(...axis(i)) + 0.005) as [number, number, number],
    },
    meshes: meshes.map((mesh, index) => {
      const run = (name: keyof typeof whole) => ({
        start: meshes.slice(0, index).reduce((sum, before) => sum + before[name].length, 0),
        count: mesh[name].length,
      });
      const reach = mesh === half ? 0.0025 : 0.005;
      return {
        positions: run("positions"),
        indices: run("indices"),
        faces: run("faceEnds"),
        edgePoints: run("edgePoints"),
        edges: run("edgeEnds"),
        bounds: { min: [-reach, -reach, -reach], max: [reach, reach, reach] },
      };
    }),
    parts: parts.map(
      ({
        id,
        copyOf = id,
        at,
        color,
        paint = [],
        turned = false,
        half: small = false,
        isSolid = true,
        makers = [],
      }) => ({
        partId: id,
        name: id,
        mesh: meshes.indexOf(small ? half : whole),
        transform: [...axesOf(turned).flatMap((axis) => [...axis, 0]), ...at, 1],
        color,
        ...(isSolid !== null && { isSolid }),
        faceColors: paint,
        faceIds: SIDES.map((_, side) => `${copyOf}-face${side}`),
        faceFeatureIds: SIDES.map((_, side) =>
          (makers[side] ?? []).map((feature) => OnshapeFeatureId.make(feature)),
        ),
        edgeIds: (small ? [CIRCLE, ...EDGES.keys()] : [...EDGES.keys(), CIRCLE]).map(
          (edge) => `${copyOf}-edge${edge}`,
        ),
      }),
    ),
    sections: {
      positions: section(arrays.positions),
      normals: section(arrays.normals),
      indices: section(arrays.indices),
      faceEnds: section(arrays.faceEnds),
      edgePoints: section(arrays.edgePoints),
      edgeEnds: section(arrays.edgeEnds),
    },
  };
  const text = new TextEncoder().encode(JSON.stringify(header));
  const padded = Math.ceil(text.length / 4) * 4;
  const file = new Uint8Array(8 + padded + byteOffset).fill(32, 8, 8 + padded);
  file.set(new TextEncoder().encode("CADM"));
  new DataView(file.buffer).setUint32(4, padded, true);
  file.set(text, 8);
  for (const [name, array] of Object.entries(arrays) as Array<
    [keyof typeof arrays, (typeof arrays)[keyof typeof arrays]]
  >)
    file.set(new Uint8Array(array.buffer), 8 + padded + header.sections[name].byteOffset);
  return file.buffer;
}

/** Two cubes side by side, 20 mm apart, and one 40 mm behind the first. */
const THREE_CUBES: ReadonlyArray<TestPart> = [
  { id: "near", at: [0, 0, 0], color: RED },
  { id: "beside", at: [0.03, 0, 0], color: GREEN },
  { id: "behind", at: [0, 0.05, 0], color: BLUE },
];
/** Straight at the front of the first cube. The canvas is 400 by 300, and the picture 50 mm tall there. */
const FRONT_CAMERA: CadCamera = {
  target: [0, -0.005, 0],
  azimuth: -Math.PI / 2,
  elevation: 0,
  distance: 0.025 / Math.tan((12 * Math.PI) / 180),
};
const PIXELS_PER_METER = 300 / 0.05;

/** Without a GPU, as on CI, one frame can take longer than the second that `vi.waitFor` allows. */
const until = <Result>(check: () => Result) => vi.waitFor(check, { timeout: 10_000, interval: 10 });

function open() {
  const viewer = createCadViewer();
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0 auto auto 0;width:400px;height:300px";
  host.append(viewer.canvas);
  document.body.append(host);
  const picks = {
    hover: vi.fn<(pick: CadPick | null) => void>(),
    select: vi.fn<(pick: CadPick | null) => void>(),
  };
  viewer.onHover(picks.hover);
  viewer.onSelect(picks.select);
  return {
    viewer,
    host,
    picks,
    [Symbol.dispose]: () => {
      viewer.dispose();
      host.remove();
    },
  };
}

async function openCubes(parts = THREE_CUBES) {
  const opening = open();
  await opening.viewer.load("cubes", cubes(parts));
  await opening.viewer.show("cubes", FRONT_CAMERA);
  return opening;
}

function pixels(source: CanvasImageSource, width: number, height: number) {
  const context = new OffscreenCanvas(width, height).getContext("2d")!;
  context.drawImage(source, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}
/**
 * The share of color values that differ. Software rendering does not repeat itself exactly where an
 * edge falls between two pixels, so the same picture can differ in about 0.1% of them. Highlighting
 * one cube changes 3%.
 */
function changed(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  return a.reduce((count, value, i) => count + (Math.abs(value - b[i]!) > 2 ? 1 : 0), 0) / a.length;
}
const SAME_PICTURE = 0.005;
/** Red, green and blue at a spot given in CSS pixels. */
function colorAt({ canvas }: CadViewer, x: number, y: number) {
  const data = pixels(canvas, canvas.width, canvas.height);
  const ratio = canvas.width / 400;
  const at = (Math.round(y * ratio) * canvas.width + Math.round(x * ratio)) * 4;
  const [red = 0, green = 0, blue = 0] = data.slice(at, at + 3);
  return [red, green, blue] as const;
}
/** Which color channel is strongest at a spot given in CSS pixels, or null where it is dark. */
function hueAt(viewer: CadViewer, x: number, y: number) {
  const rgb = colorAt(viewer, x, y);
  const strongest = Math.max(...rgb);
  return strongest < 60 ? null : (["red", "green", "blue"] as const)[rgb.indexOf(strongest)];
}
const click = (viewer: CadViewer, x: number, y: number) =>
  userEvent.click(viewer.canvas, { position: { x, y } });

it("draws each instance in its own color, and painted faces in theirs", async () => {
  using opened = await openCubes([
    { ...THREE_CUBES[0]!, paint: [{ face: FRONT!, color: BLUE }] },
    THREE_CUBES[1]!,
  ]);
  const { viewer } = opened;
  expect(hueAt(viewer, 200, 150)).toBe("blue");
  expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("green");
  expect(hueAt(viewer, 60, 40)).toBeNull();
});

it("draws and finds the same whichever mesh is stored first, also before they are loaded", async () => {
  using opened = open();
  const { viewer } = opened;
  const paint = [{ face: RIGHT, color: BLUE }];
  const parts: ReadonlyArray<TestPart> = [
    { id: "whole", at: [0, 0, 0], color: RED, paint },
    { id: "half", at: [0.012, -0.002, 0], color: GREEN, paint, half: true },
  ];
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  const [first, second] = await Promise.all(
    [false, true].map(async (halfFirst) => {
      const id = `half first: ${halfFirst}`;
      const loaded = viewer.load(id, cubes(parts, { halfFirst }));
      return { id, loaded };
    }),
  );
  const look = async ({ id, loaded }: { id: string; loaded: Promise<unknown> }) => {
    // Does not wait for the load, which then has to finish at once.
    const camera = { target: [0.006, 0, 0], azimuth: -0.9, elevation: 0.5, distance: 0.1 } as const;
    await viewer.show(id, camera);
    await loaded;
    viewer.select([`whole-face${FRONT}`, `half-face${TOP}`, `half-edge${CIRCLE}`, "half-edge4"]);
    const spot = viewer.project([0.012, -0.002, 0.0025])!;
    await until(() => expect(hueAt(viewer, spot.x, spot.y)).toBe("blue"));
    const found = (await viewer.pickInside(all)).map((each) => each.id).toSorted();
    return { found, shot: pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height) };
  };
  const one = await look(first!);
  const other = await look(second!);
  expect(other.found).toEqual(one.found);
  expect(one.found).toEqual(
    expect.arrayContaining([`half-face${FRONT}`, `half-face${RIGHT}`, `half-edge${CIRCLE}`]),
  );
  expect(changed(one.shot, other.shot)).toBeLessThan(SAME_PICTURE);

  // A load that is still on its way when its model is released is answered, and leaves nothing.
  const late = viewer.load("late", cubes(parts));
  viewer.release("late");
  expect((await late).gpuBytes).toBeGreaterThan(0);
  await expect(viewer.show("late", null)).rejects.toMatchObject({ reason: "not-loaded" });
});

it("reports only timings after a visible fenced picture and skips a discarded one", async () => {
  const reportCadFrame = vi
    .fn<(sample: typeof CadFrameTiming.Type) => Promise<void>>()
    .mockResolvedValue(undefined);
  using _desktop = stubGlobal("desktopBridge", { reportCadFrame });
  using opened = await openCubes();
  const { viewer } = opened;
  expect(reportCadFrame).not.toHaveBeenCalled();
  await until(() => expect(reportCadFrame).toHaveBeenCalledTimes(1));
  expect(reportCadFrame).toHaveBeenCalledWith({
    fenceMs: expect.any(Number),
    frameEstimateMs: expect.any(Number),
  });
  const [sample] = reportCadFrame.mock.calls[0]!;
  expect(sample.fenceMs).toBeGreaterThanOrEqual(0);
  expect(sample.frameEstimateMs).toBeGreaterThanOrEqual(sample.fenceMs);
  const callbacks: FrameRequestCallback[] = [];
  using _frames = stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    callbacks.push(callback),
  );
  await viewer.show("cubes", FRONT_CAMERA);
  opened.host.remove();
  for (const callback of callbacks) callback(0);
  expect(reportCadFrame).toHaveBeenCalledTimes(1);
});

it("picks the part, face or edge under the pointer by its Onshape id", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  await click(viewer, 210, 145);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "face", id: `near-face${FRONT}`, partId: "near" }),
    ),
  );
  const { point } = picks.select.mock.lastCall![0]!;
  expect(point[0]).toBeCloseTo(10 / PIXELS_PER_METER, 4);
  expect(point[1]).toBeCloseTo(-0.005, 6);
  expect(viewer.project(point)!.x).toBeCloseTo(210, 1);
  expect(viewer.project(point)!.y).toBeCloseTo(145, 1);

  // The second cube shares the first one's mesh. Its left side is 25 mm from the center.
  await click(viewer, 200 + 0.025 * PIXELS_PER_METER + 2, 150);
  const leftFrontEdge = EDGES.findIndex(([a, b]) => a === 0 && b === 4);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "edge", id: `beside-edge${leftFrontEdge}` }),
    ),
  );

  // On the edge itself, not where the pointer was beside it.
  expect(picks.select.mock.lastCall![0]!.point[0]).toBeCloseTo(0.025, 7);

  viewer.setPickMode("part");
  await click(viewer, 210, 145);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "part", id: "near" }),
    ),
  );
  await click(viewer, 60, 40);
  await until(() => expect(picks.select).toHaveBeenLastCalledWith(null));
});

// Repeated pieces share ids. Picking, highlighting and tracing an outline must stay on the
// selected copy. Another copy must remain clickable as a part, even close to an edge.
it("edits the geometry of only one assembly copy at a time", async () => {
  using opened = await openCubes([
    THREE_CUBES[0]!,
    { ...THREE_CUBES[1]!, at: [0.01, 0, 0], copyOf: "near", turned: true },
  ]);
  const { viewer, picks } = opened;
  const beside = 200 + 0.01 * PIXELS_PER_METER;
  const pickAt = async (x: number, y: number) => {
    picks.select.mockClear();
    await click(viewer, x, y);
    await until(() => expect(picks.select).toHaveBeenCalled());
    return picks.select.mock.lastCall![0]!;
  };
  viewer.setPickMode({ partId: "beside" });
  // Two pixels inside the other part, within snapping range of the shared seam.
  expect(await pickAt(228, 150)).toMatchObject({ kind: "part", partId: "near" });
  expect(await pickAt(200, 121)).toMatchObject({ kind: "part", partId: "near" });
  expect(await pickAt(beside, 121)).toMatchObject({ kind: "edge", partId: "beside" });
  const face = await pickAt(beside, 150);
  expect(face).toMatchObject({ kind: "face", partId: "beside", id: `near-face${LEFT}` });
  const outline = await viewer.outlineOf(face.id, face.partId);
  expect(outline?.[0]).toHaveLength(4);
  for (const [, y] of outline![0]!) expect(y).toBeCloseTo(-0.005, 7);
  expect(await viewer.outlineOf(face.id, "absent")).toBeNull();
  viewer.select([`near-face${FRONT}`, face.id], face.partId);
  await until(() => expect(hueAt(viewer, beside, 150)).toBe("blue"));
  expect(hueAt(viewer, 200, 150)).toBe("red");
  viewer.setPickMode({ partId: "near" });
  expect(await pickAt(beside, 150)).toMatchObject({ kind: "part", partId: "beside" });
  expect(await pickAt(200, 150)).toMatchObject({ kind: "face", partId: "near" });
});

it("says which features made a picked face, and which way it faces if it is flat", async () => {
  const makers = [[], [], ["extrude", "pattern"]];
  using opened = await openCubes([
    { ...THREE_CUBES[0]!, makers },
    // Its left side is now in front.
    { ...THREE_CUBES[1]!, turned: true, makers: [["cut"]] },
  ]);
  const rounded = (pick: CadPick) => pick.normal!.map((v) => Math.round(v * 1e6) / 1e6 + 0);
  const { viewer, picks } = opened;
  const pickAt = async (x: number, y: number) => {
    picks.select.mockClear();
    await click(viewer, x, y);
    await until(() => expect(picks.select).toHaveBeenCalled());
    return picks.select.mock.lastCall![0]!;
  };
  const front = await pickAt(210, 145);
  expect(front).toMatchObject({ kind: "face", featureIds: ["extrude", "pattern"] });
  expect(rounded(front)).toEqual([0, -1, 0]);

  const beside = 200 + 0.03 * PIXELS_PER_METER;
  const turned = await pickAt(beside, 150);
  expect(turned).toMatchObject({ id: `beside-face${LEFT}`, featureIds: ["cut"] });
  expect(rounded(turned)).toEqual([0, -1, 0]);
  // The turned cube's front is the mesh's front too, but it points another way.
  viewer.setView("right");
  await until(async () => expect(await viewer.capture()).not.toBeNull());
  const spot = viewer.project([0.035, 0, 0])!;
  const right = await pickAt(spot.x, spot.y);
  expect(right.id).toBe(`beside-face${FRONT}`);
  expect(rounded(right)).toEqual([1, 0, 0]);
  await viewer.show("cubes", FRONT_CAMERA);

  expect(await pickAt(beside, 121)).toMatchObject({ kind: "edge", featureIds: [], normal: null });
  viewer.setPickMode("part");
  expect(await pickAt(210, 145)).toMatchObject({ kind: "part", featureIds: [], normal: null });

  await viewer.load("bent", cubes(THREE_CUBES.slice(0, 1), { bent: true }));
  await viewer.show("bent", FRONT_CAMERA);
  viewer.setPickMode("geometry");
  expect(await pickAt(210, 145)).toMatchObject({ kind: "face", id: "near-face0", normal: null });
});

it("highlights and measures the faces a feature made", async () => {
  using opened = await openCubes([
    // Three faces in a row, of which the camera sees only the last.
    { ...THREE_CUBES[0]!, makers: [["hole"], ["hole"], ["hole"], ["both"]] },
    { ...THREE_CUBES[1]!, makers: [[], ["both"], ["other"]] },
  ]);
  const { viewer } = opened;
  viewer.select(["hole"]);
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("green");
  viewer.select(["hole", "other"]);
  await until(() => expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("blue"));
  expect(hueAt(viewer, 200, 150)).toBe("blue");

  // Exploding does not move the answer, which is about the assembled model.
  viewer.setExplode(0.5);
  const { min, max, partIds } = (await viewer.boundsOf("hole"))!;
  expect(partIds).toEqual(["near"]);
  expect((await viewer.boundsOf("both"))!.partIds).toEqual(["near", "beside"]);
  for (const axis of [0, 1, 2] as const) {
    expect(min[axis]).toBeCloseTo(-0.005, 7);
    expect(max[axis]).toBeCloseTo(0.005, 7);
  }
  const corners = await viewer.cornersOfPart("beside");
  expect(corners).toHaveLength(8);
  expect(Math.max(...corners.map(([x]) => x))).toBeCloseTo(0.035, 7);
  expect(await viewer.cornersOfPart("missing")).toEqual([]);
  const other = (await viewer.boundsOf("other"))!;
  expect([other.min[0], other.max[0]].map((v) => v.toFixed(4))).toEqual(["0.0250", "0.0350"]);
  // Only the front, so the box has no depth.
  expect(other.max[1]).toBeCloseTo(other.min[1], 9);
  expect(await viewer.boundsOf("made-nothing")).toBeNull();
  viewer.release("cubes");
  expect(await viewer.boundsOf("hole")).toBeNull();
});

it("says where lines go into and out of a part", async () => {
  using opened = open();
  const { viewer } = opened;
  const parts: ReadonlyArray<TestPart> = [
    { id: "near", at: [0, 0, 0], color: RED },
    { id: "behind", at: [0.02, 0.05, 0.01], color: BLUE, turned: true },
  ];
  await viewer.load("cubes", cubes(parts));
  expect(await viewer.crossings("near", [])).toBeNull();
  await viewer.show("cubes", FRONT_CAMERA);
  // Pulling parts apart does not move the answer, which is about the assembled model.
  viewer.setExplode(1);
  const along = [0, 1, 0] as const;
  const crossed = async (id: string, from: Vec3, toward: Vec3 = along) =>
    (await viewer.crossings(id, [{ from, toward }]))![0]!.map(({ at, enters }) => [
      at.toFixed(6),
      enters ? "in" : "out",
    ]);
  const through = [
    ["0.015000", "in"],
    ["0.025000", "out"],
  ];
  // Through the middle of a side the line meets the two triangles that share a diagonal there.
  expect(await crossed("near", [0, -0.02, 0])).toEqual(through);
  expect(await crossed("near", [0.002, -0.02, 0.001])).toEqual(through);
  // Only one part counts, wherever it is and however it is turned.
  expect(await crossed("behind", [0.021, 0.03, 0.012])).toEqual(through);
  expect(await crossed("behind", [0, 0, 0])).toEqual([]);
  // From inside, only what is ahead, and nothing beside the part.
  expect(await crossed("near", [0.002, 0, 0.001])).toEqual([["0.005000", "out"]]);
  expect(await crossed("near", [0.006, -0.02, 0])).toEqual([]);
  const slanted = [Math.SQRT1_2, Math.SQRT1_2, 0] as const;
  expect(await crossed("near", [-0.012, -0.01, 0.001], slanted)).toEqual([
    [(0.007 * Math.SQRT2).toFixed(6), "in"],
    [(0.015 * Math.SQRT2).toFixed(6), "out"],
  ]);
  expect(await viewer.crossings("gone", [{ from: [0, 0, 0], toward: along }])).toBeNull();
  viewer.release("cubes");
  expect(await viewer.crossings("near", [])).toBeNull();

  // Down the axis, through the side that two triangles of each lid share.
  await viewer.load("round", cubes([{ id: "pin", at: [0, 0, 0], color: RED }], { round: true }));
  await viewer.show("round", FRONT_CAMERA);
  expect(await crossed("pin", [0.005, 0, 0.02], [-1, 0, 0])).toEqual([]);
  expect(await crossed("pin", [0, 0, 0.02], [0, 0, -1])).toEqual(through);
});

it("finds both crossings through the middle of a turned part, whatever rounding does", async () => {
  using opened = open();
  const { viewer } = opened;
  // The line runs exactly along the side that two triangles share, and rounding can put it beside both.
  const [a, b, c] = [0.3, 0.4, 0.5].map((angle) => [Math.cos(angle), Math.sin(angle)] as const);
  const [x, p] = a!;
  const [y, q] = b!;
  const [z, w] = c!;
  const turned: readonly [Vec3, Vec3, Vec3] = [
    [y * z, y * w, -q],
    [p * q * z - x * w, p * q * w + x * z, p * y],
    [x * q * z + p * w, x * q * w - p * z, x * y],
  ];
  const at = [0.02, 0.05, 0.01] as const;
  await viewer.load("turned", cubes([{ id: "part", at, color: RED, turned }]));
  await viewer.show("turned", FRONT_CAMERA);
  const [, toward] = turned;
  const rays = Array.from({ length: 1000 }, (_, i) => {
    const away = 0.02 + i * 1e-5;
    const [fromX, fromY, fromZ] = at.map((value, axis) => value - toward[axis]! * away);
    return { from: [fromX!, fromY!, fromZ!] as const, toward };
  });
  const crossings = (await viewer.crossings("part", rays))!;
  expect(
    crossings.filter((each) => each.map(({ enters }) => enters).join() !== "true,false"),
  ).toEqual([]);
});

it("gives the outline of a flat face, the outer line first, and none of a curved one", async () => {
  using opened = open();
  const { viewer } = opened;
  const parts: ReadonlyArray<TestPart> = [
    { id: "near", at: [0, 0, 0], color: RED },
    { id: "beside", at: [0.03, 0, 0], color: GREEN, turned: true },
  ];
  await viewer.load("cubes", cubes(parts));
  expect(await viewer.outlineOf(`near-face${FRONT}`)).toBeNull();
  await viewer.show("cubes", FRONT_CAMERA);
  viewer.setExplode(1);
  const rounded = (loop: ReadonlyArray<Vec3>) =>
    loop.map((point) => point.map((value) => Math.round(value * 1e6) / 1e3).join(" ")).toSorted();
  const [front, ...others] = (await viewer.outlineOf(`near-face${FRONT}`))!;
  expect(others).toEqual([]);
  expect(rounded(front!)).toEqual(["-5 -5 -5", "-5 -5 5", "5 -5 -5", "5 -5 5"]);
  // In order around the face, so every step is one side long.
  for (const [i, point] of front!.entries()) {
    const next = front![(i + 1) % 4]!;
    expect(Math.hypot(...point.map((value, axis) => value - next[axis]!))).toBeCloseTo(0.01, 8);
  }
  // As placed in the model: a quarter turn makes this front face +X.
  const [turned] = (await viewer.outlineOf(`beside-face${FRONT}`))!;
  expect(new Set(turned!.map(([x]) => x.toFixed(6)))).toEqual(new Set(["0.035000"]));
  expect(await viewer.outlineOf("near")).toBeNull();

  for (const round of [true, "bored"] as const) {
    const id = `round ${round}`;
    await viewer.load(id, cubes([{ id: "pin", at: [0, 0, 0], color: RED }], { round }));
    await viewer.show(id, FRONT_CAMERA);
    expect(await viewer.outlineOf("pin-face0")).toBeNull();
    const loops = (await viewer.outlineOf("pin-face1"))!;
    expect(loops.map((loop) => loop.length)).toEqual(round === true ? [32] : [32, 32]);
    for (const [index, loop] of loops.entries())
      for (const [x, y, z] of loop) {
        expect(Math.hypot(x, y)).toBeCloseTo(index === 0 ? 0.005 : 0.002, 7);
        expect(z).toBeCloseTo(0.005, 7);
      }
  }
});

it("hides what a section cuts away from the picture and from picking", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  await click(viewer, 210, 145);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `behind-face${FRONT}` }),
    ),
  );
  // A picture to come back to shows the whole model, and leaves the cut one on screen.
  const { image } = (await viewer.capture())!;
  const captured = pixels(image, image.width, image.height);
  const middle = (Math.round(image.height / 2) * image.width + Math.round(image.width / 2)) * 4;
  expect(captured[middle]).toBeGreaterThan(captured[middle + 2]!);
  expect(hueAt(viewer, 200, 150)).toBe("blue");

  // Halfway through the first cube, the cut face belongs to the part and has no id of its own.
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  await click(viewer, 210, 145);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "part", id: "near" }),
    ),
  );
  expect(picks.select.mock.lastCall![0]!.point[1]).toBeCloseTo(0, 6);

  viewer.setSection(null);
  await click(viewer, 210, 145);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `near-face${FRONT}` }),
    ),
  );
});

it("picks only what a section leaves in sight", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  const pickAt = async (x: number, y: number) => {
    picks.select.mockClear();
    await click(viewer, x, y);
    await until(() => expect(picks.select).toHaveBeenCalled());
    return picks.select.mock.lastCall![0]?.id ?? null;
  };
  // Halfway through the first cube, whose far edges are then behind solid material.
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  const corner = viewer.project([0.005, 0.005, 0.005])!;
  expect(await pickAt(corner.x - 2, corner.y + 2)).toBe("near");
  // Just outside the cut face, where only that hidden edge is close.
  expect(await pickAt(viewer.project([0.005, 0, 0])!.x + 2, 150)).toBeNull();
  // Only 3 mm of the cube is left, so its far edge is barely behind the cut.
  viewer.setSection({ normal: [0, -1, 0], offset: -0.002 });
  expect(await pickAt(viewer.project([0.005, 0.005, 0])!.x - 1, 150)).toBe("near");
  // The top edge is cut away, right above the front face that remains.
  viewer.setSection({ normal: [0, 0, 1], offset: 0.0046 });
  expect(await pickAt(200, 123)).toBe(`near-face${FRONT}`);
  // An edge that stays in sight can still be picked.
  viewer.setSection({ normal: [0, 0, 1], offset: 0 });
  const bottom = EDGES.findIndex(([a, b]) => a === 0 && b === 1);
  expect(await pickAt(200, 179)).toBe(`near-edge${bottom}`);
  // Also from just outside, where the pointer is already past the section, right below the cube.
  viewer.setSection({ normal: [0, 0, -1], offset: 0.0051 });
  expect(await pickAt(200, 182)).toBe(`near-edge${bottom}`);
  // And from just past the end that the section leaves of it.
  viewer.setSection({ normal: [1, 0, 0], offset: -0.001 });
  const end = viewer.project([-0.001, -0.005, -0.005])!;
  expect(await pickAt(end.x + 3, end.y + 2)).toBe(`near-edge${bottom}`);
});

it("covers a cut part with its cut face when other parts touch it", async () => {
  const cut: TestPart = { id: "cut", at: [0, 0, 0], color: RED };
  const removed: TestPart = { id: "removed", at: [0, -0.01, 0], color: BLUE };
  const behind: TestPart = { id: "behind", at: [0, 0.01, 0], color: GREEN };
  // Touching faces tie in depth, and which part comes first in the file must not decide.
  for (const parts of [
    [cut, removed, behind],
    [behind, removed, cut],
  ]) {
    using opened = await openCubes(parts);
    const { viewer, picks } = opened;
    viewer.setSection({ normal: [0, -1, 0], offset: 0 });
    await until(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
    const hues = new Set<ReturnType<typeof hueAt>>();
    for (let x = 180; x <= 220; x += 4)
      for (let y = 130; y <= 170; y += 4) hues.add(hueAt(viewer, x, y));
    expect([...hues]).toEqual(["red"]);

    const outline = viewer.project([0.005, 0, 0])!.x;
    for (const [x, id] of [
      [200, "cut"],
      [outline - 3, "cut"],
      // Beside the cut face, where the far edges it hides are close.
      [outline + 2, null],
    ] as const) {
      picks.select.mockClear();
      await click(viewer, x, 150);
      await until(() => expect(picks.select).toHaveBeenCalled());
      expect(picks.select.mock.lastCall![0]?.id ?? null).toBe(id);
    }
  }
});

/** What a cut shows, as color and part, at the middle and 4 mm beside it. */
const CUTS: ReadonlyArray<{
  name: string;
  parts: ReadonlyArray<TestPart>;
  at?: number;
  middle: readonly [string, string];
  side: readonly [string, string];
}> = [
  {
    name: "a shaft modelled through a hub",
    // The hub has no bore for it. The smaller one shows.
    parts: [
      { id: "hub", at: [0, 0, 0], color: RED },
      { id: "shaft", at: [0, 0.001, 0], color: GREEN, half: true },
    ],
    middle: ["green", "shaft"],
    side: ["red", "hub"],
  },
  {
    name: "a shaft buried in a hub",
    // The section stays in front of the shaft.
    parts: [
      { id: "hub", at: [0, 0, 0], color: RED },
      { id: "shaft", at: [0, 0.001, 0], color: GREEN, half: true },
    ],
    at: -0.003,
    middle: ["red", "hub"],
    side: ["red", "hub"],
  },
  {
    name: "two halves that meet on the section",
    // It removes the blue one.
    parts: [
      { id: "kept", at: [0, 0.005, 0], color: RED },
      { id: "removed", at: [0, -0.005, 0], color: BLUE },
    ],
    middle: ["red", "kept"],
    side: ["red", "kept"],
  },
  {
    name: "two see-through parts that touch",
    parts: [
      { id: "cut", at: [0, 0, 0], color: [220, 30, 30, 120] },
      { id: "behind", at: [0, 0.01, 0], color: [30, 60, 220, 120] },
    ],
    middle: ["red", "cut"],
    side: ["red", "cut"],
  },
];
it.each(CUTS)(
  "shows the part that a section goes through: $name",
  async ({ parts, at = 0, middle, side }) => {
    using opened = open();
    const { viewer, picks } = opened;
    for (const id of ["in order", "reversed"]) {
      const ordered = id === "reversed" ? parts.toReversed() : parts;
      await viewer.load(id, cubes(ordered));
      for (const turn of [0, 0.5]) {
        await viewer.show(id, {
          ...FRONT_CAMERA,
          azimuth: FRONT_CAMERA.azimuth + turn,
          target: [0, at, 0],
        });
        viewer.select([]);
        viewer.setSection({ normal: [0, -1, 0], offset: -at });
        await userEvent.unhover(viewer.canvas);
        const spots = [
          { ...viewer.project([0, at, 0])!, shows: middle },
          { ...viewer.project([0.004, at, 0])!, shows: side },
          { ...viewer.project([-0.004, at, 0])!, shows: side },
        ];
        // All of them before the first click, because what the pointer is on changes color.
        const shows = (part: 0 | 1) => spots.map(({ shows }) => shows[part]);
        await until(() => expect(spots.map(({ x, y }) => hueAt(viewer, x, y))).toEqual(shows(0)));
        for (const { x, y, shows } of spots) {
          picks.select.mockClear();
          await click(viewer, x, y);
          await until(() => expect(picks.select).toHaveBeenCalled());
          expect(picks.select.mock.lastCall![0]).toMatchObject({ kind: "part", id: shows[1] });
        }
      }
    }
  },
);

it("hides the walls behind a cut face right up to where they meet it, seen at an angle", async () => {
  // The shaft sticks out of the hub's right side, which meets the shaft's cut face in its middle.
  using opened = await openCubes([
    { id: "hub", at: [0, 0, 0], color: RED },
    { id: "shaft", at: [0.005, 0.0005, 0], color: GREEN, half: true },
  ]);
  const { viewer } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  await viewer.show("cubes", {
    target: [0.005, 0, 0],
    azimuth: -Math.PI / 2 - 1.1,
    elevation: 0.6,
    distance: 0.05,
  });
  const steps = Array.from({ length: 41 }, (_, i) => (i - 20) / 20);
  const spots = steps.flatMap((x) =>
    steps.map((z) => viewer.project([0.005 + x * 0.002, 0, z * 0.002])!),
  );
  const { canvas } = viewer;
  const greens = () => {
    const picture = pixels(canvas, canvas.width, canvas.height);
    const ratio = canvas.width / 400;
    return spots.filter(({ x, y }) => {
      const at = (Math.round(y * ratio) * canvas.width + Math.round(x * ratio)) * 4;
      return picture[at + 1]! > picture[at]!;
    }).length;
  };
  await until(() => expect(greens()).toBeGreaterThan(spots.length / 2));
  expect(greens()).toBe(spots.length);
});

it("does not cover anything when the section is seen from the side it keeps", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  // Removes everything beyond the middle of the first cube, whose front stays as it was.
  viewer.setSection({ normal: [0, 1, 0], offset: 0 });
  await until(() => expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("green"));
  expect(hueAt(viewer, 200, 150)).toBe("red");
  await click(viewer, 210, 145);
  await until(() =>
    expect(opened.picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `near-face${FRONT}` }),
    ),
  );
});

it("picks a see-through part whose cut face lies over that of a solid one, but not an invisible one", async () => {
  for (const [opacity, hue, id] of [
    [200, "red", "hub"],
    [0, "green", "shaft"],
  ] as const) {
    using opened = await openCubes([
      { id: "hub", at: [0, 0, 0], color: [220, 30, 30, opacity] },
      { id: "shaft", at: [0, 0.001, 0], color: GREEN, half: true },
    ]);
    const { viewer, picks } = opened;
    viewer.setSection({ normal: [0, -1, 0], offset: 0 });
    await until(() => expect(hueAt(viewer, 200, 150)).toBe(hue));
    await click(viewer, 200, 150);
    await until(() =>
      expect(picks.select).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "part", id })),
    );
  }
});

it.each([
  ["a surface", false],
  ["a part of an older file", null],
] as const)("leaves %s open where a section cuts it", async (_, isSolid) => {
  using opened = await openCubes([
    { id: "near", at: [0, 0, 0], color: RED, paint: [{ face: BACK, color: GREEN }], isSolid },
  ]);
  const { viewer, picks } = opened;
  expect(hueAt(viewer, 200, 150)).toBe("red");
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  // The far side, seen from inside.
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("green"));
  await click(viewer, 210, 145);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "face", id: `near-face${BACK}` }),
    ),
  );
  const around = [
    { x: 190, y: 140 },
    { x: 210, y: 140 },
    { x: 200, y: 160 },
  ];
  expect((await viewer.pickInside(around)).map(({ id }) => id)).toContain(`near-face${BACK}`);
});

it("gives a cut face the part's own color, whatever its faces are painted", async () => {
  // Without a section the front shows, which is green.
  const paint = (alpha: number) => [
    { face: FRONT, color: GREEN },
    { face: BACK, color: [30, 60, 220, alpha] as const },
  ];
  for (const [alpha, painted] of [
    [255, 120],
    [120, 120],
  ] as const) {
    using opened = await openCubes([
      { id: "near", at: [0, 0, 0], color: [220, 30, 30, alpha], paint: paint(painted) },
    ]);
    const { viewer } = opened;
    expect(hueAt(viewer, 200, 150)).toBe("green");
    viewer.setSection({ normal: [0, -1, 0], offset: 0 });
    await until(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
    expect([185, 215].map((x) => hueAt(viewer, x, 150))).toEqual(["red", "red"]);
  }
});

it("leaves no trace of a part that a section cuts away", async () => {
  // Inside the box around the others, so that the floor and the depth range stay the same.
  const corner: TestPart = { id: "corner", at: [0, 0, 0], color: RED };
  const others: ReadonlyArray<TestPart> = [
    { id: "beside", at: [-0.03, 0, 0], color: GREEN },
    { id: "above", at: [0, 0, 0.03], color: [30, 60, 220, 120] },
  ];
  using opened = await openCubes(others);
  const { viewer } = opened;
  const camera = { target: [0, 0, 0], azimuth: -0.9, elevation: 0.7, distance: 0.2 } as const;
  const shot = () => pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  await viewer.show("cubes", camera);
  expect(hueAt(viewer, 200, 150)).not.toBe("red");
  const without = shot();
  await viewer.load("with", cubes([corner, ...others]));
  await viewer.show("with", camera);
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
  // Its edges are highlighted too, and its shadow falls on the floor.
  viewer.select(EDGES.map((_, edge) => `corner-edge${edge}`));
  viewer.setSection({ normal: [Math.SQRT1_2, 0, -Math.SQRT1_2], offset: -0.0105 });
  await until(() => expect(changed(shot(), without)).toBeLessThan(SAME_PICTURE));
  // On the empty canvas only the shadows are drawn, and only their opacity.
  const opacities = (picture: Uint8ClampedArray) => picture.filter((_, at) => at % 4 === 3);
  expect(changed(opacities(shot()), opacities(without))).toBeLessThan(0.001);
});

it("keeps the cut face of a see-through part when the face behind it is highlighted", async () => {
  using opened = await openCubes([
    { id: "near", at: [0, 0, 0], color: [220, 30, 30, 120] },
    THREE_CUBES[1]!,
  ]);
  const { viewer } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  viewer.select([`near-face${BACK}`, "beside"]);
  await until(() => expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("blue"));
  expect(hueAt(viewer, 200, 150)).toBe("red");
});

it("keeps the section when another version takes the model's place", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  await viewer.load("rebuilt", cubes(THREE_CUBES.map((part) => ({ ...part, color: GREEN }))));
  await viewer.show("rebuilt", "current");
  // The first cube is still cut away, and its place shows the one behind it.
  await click(viewer, 210, 145);
  await until(() =>
    expect(opened.picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `behind-face${FRONT}` }),
    ),
  );
  await viewer.show("cubes", FRONT_CAMERA);
  expect(hueAt(viewer, 200, 150)).toBe("red");
});

it("keeps a cut part highlighted after looking inside an outline", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  viewer.select(["near"]);
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  await viewer.pickInside([
    { x: 190, y: 140 },
    { x: 210, y: 140 },
    { x: 200, y: 160 },
  ]);
  // Another camera, so that it is drawn again.
  await viewer.show("cubes", { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance * 0.9 });
  await until(() => expect(viewer.camera()!.distance).toBeLessThan(FRONT_CAMERA.distance));
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
});

it("finds only what a section leaves in sight inside an outline", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  const seen = async () => {
    const found = (await viewer.pickInside(all)).map(({ id }) => id);
    return { faces: found.filter((id) => id.includes("face")), found };
  };
  expect((await seen()).faces).toContain(`near-face${FRONT}`);
  // Halfway through both front cubes. Their cut faces have no id, and hide the rest of them.
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  await until(async () => expect((await seen()).faces).not.toContain(`near-face${FRONT}`));
  const { found } = await seen();
  expect(found.filter((id) => id.startsWith("near-"))).toEqual([]);

  // The cut face of a see-through part hides its other faces as well.
  await viewer.load("glass", cubes([{ id: "glass", at: [0, 0, 0], color: [220, 30, 30, 120] }]));
  await viewer.show("glass", FRONT_CAMERA);
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  await until(async () => expect((await seen()).faces).toEqual([]));
  await viewer.show("cubes", FRONT_CAMERA);

  // Past them, only the one behind is left, and whole.
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  await until(async () => expect((await seen()).faces).toEqual([`behind-face${FRONT}`]));

  // Seen from the side it keeps, a section hides nothing in front.
  viewer.setSection({ normal: [0, 1, 0], offset: 0 });
  await until(async () => expect((await seen()).faces).toContain(`near-face${FRONT}`));
  expect((await seen()).found.some((id) => id.startsWith("behind-"))).toBe(false);
});

it("finds no face behind a cut face, from any side", async () => {
  using opened = await openCubes([{ id: "near", at: [0, 0, 0], color: RED }]);
  const { viewer } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  for (const [index, turn] of [-1.2, -0.83, -0.41, 0.23, 0.57, 0.97, 1.31].entries()) {
    const elevation = [0.78, 0.31, -0.52][index % 3]!;
    await viewer.show("cubes", {
      target: [0, 0, 0],
      azimuth: -Math.PI / 2 + turn,
      elevation,
      distance: 0.08,
    });
    const faces = (await viewer.pickInside(all)).filter(({ kind }) => kind === "face");
    const sides = [turn < 0 ? LEFT : RIGHT, elevation > 0 ? TOP : BOTTOM];
    expect(faces.map(({ id }) => id).toSorted()).toEqual(
      sides.map((side) => `near-face${side}`).toSorted(),
    );
  }
});

it("finds every face and edge in sight inside an outline, and nothing hidden", async () => {
  const see: CadColor = [230, 230, 60, 120];
  using opened = await openCubes([
    { ...THREE_CUBES[0]!, makers: [[], [], ["extrude"]] },
    { ...THREE_CUBES[1]!, paint: [{ face: FRONT!, color: BLUE }] },
    // Right behind the first cube, so out of sight, and one beside it behind see-through material.
    { id: "hidden", at: [0, 0.03, 0], color: BLUE },
    { id: "window", at: [-0.03, 0, 0], color: see },
    { id: "through", at: [-0.034, 0.03, 0], color: RED },
  ]);
  const { viewer } = opened;
  const box = (x: number, y: number, width: number, height: number) => [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
  const idsIn = async (outline: ReadonlyArray<{ x: number; y: number }>) =>
    (await viewer.pickInside(outline)).map(({ id }) => id);

  // Well inside the first cube's front.
  expect(await viewer.pickInside(box(190, 140, 20, 20))).toEqual([
    { kind: "face", id: `near-face${FRONT}`, partId: "near", featureIds: ["extrude"] },
  ]);
  // Its whole front, with the four edges around it. The cube behind it stays out.
  const front = await viewer.pickInside(box(165, 115, 70, 70));
  expect(front.filter(({ kind }) => kind === "face").map(({ id }) => id)).toEqual([
    `near-face${FRONT}`,
  ]);
  const around = EDGES.flatMap(([a, b], edge) =>
    CORNERS[a!]![1] === 0 && CORNERS[b!]![1] === 0 ? [`near-edge${edge}`] : [],
  );
  expect(front.filter(({ kind }) => kind === "edge").map(({ id }) => id)).toEqual(around);

  // The second cube shares the mesh, has a painted front and shows a sliver of its left side.
  const beside = 0.03 * PIXELS_PER_METER;
  expect(await idsIn(box(190 + beside, 140, 20, 20))).toEqual([`beside-face${FRONT}`]);
  expect(await idsIn(box(160 + beside, 140, 50, 20))).toContain(`beside-face${LEFT}`);

  // From an angle, the hidden sides and edges stay out, even where they meet the outline.
  await viewer.show("cubes", { ...FRONT_CAMERA, azimuth: -1.1, elevation: 0.5 });
  const corner = (await viewer.pickInside(box(0, 0, 400, 300))).filter(
    ({ partId }) => partId === "near",
  );
  expect(corner.filter(({ kind }) => kind === "face").map(({ id }) => id)).toEqual(
    [RIGHT, FRONT, TOP].map((side) => `near-face${side}`),
  );
  const behind = EDGES.flatMap(([a, b], edge) =>
    // The back left bottom corner is the one out of sight, with the edges that end there.
    a === 2 || b === 2 ? [`near-edge${edge}`] : [],
  );
  expect(corner.filter(({ id }) => behind.includes(id))).toEqual([]);
  expect(corner.filter(({ kind }) => kind === "edge")).toHaveLength(EDGES.length - 3 + 1);
  await viewer.show("cubes", FRONT_CAMERA);

  // Two cubes that touch share the edges between them.
  const pair = [THREE_CUBES[0]!, { id: "touching", at: [0.01, 0, 0] as const, color: GREEN }];
  await viewer.load("pair", cubes(pair));
  await viewer.show("pair", FRONT_CAMERA);
  const joint = (await viewer.pickInside(box(225, 130, 10, 40))).flatMap(({ kind, id }) =>
    kind === "edge" ? [id] : [],
  );
  const [ofFirst, ofSecond] = [
    [1, 5],
    [0, 4],
  ].map(([from, to]) => EDGES.findIndex(([a, b]) => a === from && b === to));
  expect(joint).toContain(`near-edge${ofFirst}`);
  expect(joint).toContain(`touching-edge${ofSecond}`);
  await viewer.show("cubes", FRONT_CAMERA);

  // See-through material and what is behind it are both in sight.
  const through = await idsIn(box(5, 130, 40, 40));
  expect(through).toContain(`window-face${FRONT}`);
  expect(through).toContain(`through-face${FRONT}`);

  // A U around the first cube, from the second to the see-through one, does not reach it.
  const around1 = [
    { x: 20, y: 100 },
    { x: 380, y: 100 },
    { x: 380, y: 200 },
    { x: 300, y: 200 },
    { x: 300, y: 110 },
    { x: 100, y: 110 },
    { x: 100, y: 200 },
    { x: 20, y: 200 },
  ];
  const partsAround = new Set((await viewer.pickInside(around1)).map(({ partId }) => partId));
  expect(partsAround).toEqual(new Set(["beside", "window", "through"]));

  expect(await idsIn(box(60, 10, 40, 40))).toEqual([]);
  expect(await idsIn(box(-500, -500, 100, 100))).toEqual([]);
  expect(await idsIn([])).toEqual([]);

  // It looks at the picture on the canvas, also while exploded or suspended.
  viewer.setExplode(0.5);
  await until(() => expect(viewer.project([0, 0, 0])).toBeNull());
  viewer.suspend();
  expect(await idsIn(box(0, 0, 400, 300))).toContain(`near-face${FRONT}`);
  viewer.resume();
  viewer.release("cubes");
  expect(await idsIn(box(0, 0, 400, 300))).toEqual([]);
});

it("does not see a block's edges through the thin sheet in front of it", async () => {
  using opened = open();
  const { viewer } = opened;
  const box = [
    { x: 190, y: 140 },
    { x: 212, y: 140 },
    { x: 212, y: 160 },
    { x: 190, y: 160 },
  ];
  // Thinner than a pixel, which is 0.17 mm wide there. Whether an edge that close to the sheet's own
  // is found depends on which side of a pixel's center it falls, so a new size needs new numbers.
  for (const [depth, turn] of [
    [0.00006, 0],
    [0.0001, Math.PI / 4],
  ] as const) {
    const parts = [
      { id: "sheet", at: [0, 0, 0] as const, color: RED },
      { id: "block", at: [0.005, depth, 0] as const, color: GREEN },
    ];
    await viewer.load(`sheet ${depth}`, cubes(parts, { depth }));
    await viewer.show(`sheet ${depth}`, {
      ...FRONT_CAMERA,
      target: [0, 0, 0],
      azimuth: FRONT_CAMERA.azimuth + turn,
    });
    const found = await viewer.pickInside(box);
    expect(found.map(({ id }) => id)).toEqual([`sheet-face${FRONT}`]);
  }
});

it("finds every edge in sight close up on a small part far from the origin", async () => {
  const at = [0.5, 0.3, 0.6] as const;
  using opened = open();
  const { viewer } = opened;
  await viewer.load(
    "far",
    cubes([
      { id: "far", at: [-0.5, -0.4, -0.5], color: BLUE },
      { id: "small", at, color: RED },
    ]),
  );
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  // From above each corner in turn, where only the three edges at the opposite corner are hidden.
  for (const quarter of [0, 1, 2, 3])
    for (const turn of [0.4, 0.8, 1.2]) {
      const azimuth = quarter * (Math.PI / 2) + turn;
      await viewer.show("far", { target: at, azimuth, elevation: 0.5, distance: 0.05 });
      const opposite = CORNERS.findIndex(
        ([x, y, z]) => x === +(Math.cos(azimuth) < 0) && y === +(Math.sin(azimuth) < 0) && z === 0,
      );
      const inSight = EDGES.flatMap((edge, i) =>
        edge.includes(opposite) ? [] : [`small-edge${i}`],
      );
      const found = (await viewer.pickInside(all)).map(({ id }) => id);
      expect(inSight.filter((id) => !found.includes(id))).toEqual([]);
    }
});

it("lists an edge for both of the parts that share it, close up and far from the origin", async () => {
  using opened = open();
  const { viewer } = opened;
  const at = [0.222538, -0.166251, -0.203969] as const;
  const next = [at[0] + 0.01, at[1], at[2]] as const;
  const parts = [
    { id: "a", at, color: RED },
    { id: "b", at: next, color: GREEN },
    { id: "low", at: [-0.5, -0.5, -0.5] as const, color: BLUE },
    { id: "high", at: [0.5, 0.5, 0.5] as const, color: BLUE },
  ];
  await viewer.load("touching", cubes(parts));
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  // Both edges at the bottom of the joint that run toward the eye or up, on either cube.
  const twins = (part: string, side: 0 | 1) =>
    EDGES.flatMap(([a, b], i) =>
      [a, b].every((corner) => (corner! & 1) === side) && (a! & b! & 2 || !((a! | b!) & 4))
        ? [`${part}-edge${i}`]
        : [],
    );
  const elevation = -0.65;
  // Also with the camera's target well in front of them, where depth is less precise.
  for (const [closer, distance] of [
    [0, 0.05],
    [0.03, 0.01],
  ] as const)
    for (let azimuth = 0.7; azimuth < 1.05; azimuth += 0.04) {
      const across = closer * Math.cos(elevation);
      await viewer.show("touching", {
        target: [
          at[0] + 0.005 + across * Math.cos(azimuth),
          at[1] + across * Math.sin(azimuth),
          at[2] + closer * Math.sin(elevation),
        ],
        azimuth,
        elevation,
        distance,
      });
      const found = (await viewer.pickInside(all)).map(({ id }) => id);
      expect(found).toEqual(expect.arrayContaining([...twins("a", 1), ...twins("b", 0)]));
    }
});

it("copes with a scribble that crosses every row thousands of times", async () => {
  using opened = await openCubes();
  const scribble = Array.from({ length: 3000 }, (_, i) => ({ x: i * 0.132, y: i % 2 ? 299 : 1 }));
  const found = await opened.viewer.pickInside(scribble);
  expect(found.map(({ id }) => id)).toContain(`near-face${FRONT}`);
});

const boxAround = (x: number, y: number, width: number, height: number) => [
  { x, y },
  { x: x + width, y },
  { x: x + width, y: y + height },
  { x, y: y + height },
];
/** Within 0.3 mm, which is two pixels in these views. An outline is not looked at in every pixel. */
const expectNear = (point: CadSpot["min"], expected: Vec3, within = 3e-4) => {
  for (const [axis, value] of point.entries())
    expect(
      Math.abs((value ?? Infinity) - expected[axis]!),
      `${point} is not ${expected}`,
    ).toBeLessThan(within);
};

it("says where on a face an outline is, and how far it reaches there", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const [spot, ...others] = await viewer.spotsInside(boxAround(190, 135, 30, 20));
  expect(others).toEqual([]);
  expect(spot).toMatchObject({ partId: "near", faceId: `near-face${FRONT}`, isMiddleOnIt: true });
  const [x, z] = [5 / PIXELS_PER_METER, 5 / PIXELS_PER_METER];
  expectNear(spot!.middle, [x, -0.005, z]);
  expectNear(spot!.min, [x - 0.0025, -0.005, z - 10 / PIXELS_PER_METER]);
  expectNear(spot!.max, [x + 0.0025, -0.005, z + 10 / PIXELS_PER_METER]);

  // Half beside the part, only the half on it counts.
  const [partly] = await viewer.spotsInside(boxAround(215, 140, 60, 20));
  expectNear(partly!.middle, [0.00375, -0.005, 0]);
  expectNear(partly!.max, [0.005, -0.005, 20 / 2 / PIXELS_PER_METER]);

  expect(await viewer.spotsInside(boxAround(250, 20, 40, 40))).toEqual([]);
  expect(await viewer.spotsInside([])).toEqual([]);
});

it("gives each surface in an outline a place of its own, the largest first", async () => {
  using opened = await openCubes([
    ...THREE_CUBES.slice(0, 2),
    // In front of the middle of the first one, and one right behind it, out of sight.
    { id: "knob", at: [0, -0.0075, 0], color: BLUE, half: true },
    { id: "hidden", at: [0, 0.02, 0], color: BLUE },
  ]);
  const spots = await opened.viewer.spotsInside(boxAround(160, 110, 200, 80));
  const fronts = spots.filter(({ faceId }) => faceId?.endsWith(`face${FRONT}`));
  expect(fronts.map(({ partId }) => partId)).toEqual(["near", "knob", "beside"]);
  expect(spots.map(({ partId }) => partId)).not.toContain("hidden");
  // The knob stands there, so the middle of what is around it cannot be seen. A place is within a few
  // percent of the outline's size, which is 33 mm here.
  expectNear(fronts[0]!.middle, [0, -0.005, 0], 6e-4);
  expect(fronts[0]!.isMiddleOnIt).toBe(false);
  expect(fronts[2]!.isMiddleOnIt).toBe(true);
  expectNear(fronts[2]!.max, [0.03 - 0.005 + 10 / PIXELS_PER_METER, -0.005, 0.005], 6e-4);
});

it("finds the true middle from an angle, on a turned part, and while exploded", async () => {
  const [cos, sin] = [Math.cos(0.4), Math.sin(0.4)];
  using opened = await openCubes([
    { id: "near", at: [0, 0, 0], color: RED },
    {
      id: "tilted",
      at: [0.03, 0, 0],
      color: GREEN,
      turned: [
        [cos, 0, sin],
        [0, 1, 0],
        [-sin, 0, cos],
      ],
    },
  ]);
  const { viewer } = opened;
  const middle: Vec3 = [0.031, -0.005, 0.0005];
  const around = () =>
    Array.from({ length: 40 }, (_, i) => {
      const angle = (i / 40) * 2 * Math.PI;
      const [x, z] = [0.003 * Math.cos(angle), 0.003 * Math.sin(angle)];
      return viewer.project([middle[0] + x, middle[1], middle[2] + z], "tilted")!;
    });
  const check = async () => {
    const [spot] = await viewer.spotsInside(around());
    expect(spot).toMatchObject({ partId: "tilted", isMiddleOnIt: true });
    expectNear(spot!.middle, middle);
    expectNear(spot!.min, [0.028, -0.005, -0.0025]);
    expectNear(spot!.max, [0.034, -0.005, 0.0035]);
  };
  // Close by and flat, where the near half takes far more of the picture than the other.
  const camera = { target: middle, azimuth: -Math.PI / 2 + 0.9, elevation: 0.3, distance: 0.03 };
  await viewer.show("cubes", camera);
  await check();
  viewer.setExplode(1);
  await until(() => expect(viewer.project(middle)).toBeNull());
  await viewer.show("cubes", { ...camera, target: [0.045, 0, 0], distance: 0.08 });
  await check();
});

it("says that the middle of a ring is in its hole, and finds one on a round wall", async () => {
  using opened = open();
  const { viewer } = opened;
  const parts: ReadonlyArray<TestPart> = [{ id: "tube", at: [0, 0, 0], color: RED }];
  await viewer.load("tube", cubes(parts, { round: "bored" }));
  await viewer.show("tube", {
    ...FRONT_CAMERA,
    target: [0, 0, 0.005],
    elevation: Math.PI / 2,
  });
  const [top, bore] = await viewer.spotsInside(boxAround(170, 120, 60, 60));
  // The wall of the hole goes around that middle as well, so no point of it is the middle.
  expect([top!.isMiddleOnIt, bore!.isMiddleOnIt]).toEqual([false, false]);
  expectNear([bore!.middle[0], bore!.middle[1], 0], [0, 0, 0]);
  expectNear(top!.middle, [0, 0, 0.005]);
  expectNear(top!.max, [0.005, 0.005, 0.005]);

  await viewer.show("tube", FRONT_CAMERA);
  const [wall] = await viewer.spotsInside(boxAround(185, 140, 30, 20));
  expect(wall!.isMiddleOnIt).toBe(true);
  expectNear(wall!.middle, [0, -0.005, 0]);
});

it("finds the cut face of a section, and nothing that it took away", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  const middle = boxAround(190, 140, 20, 20);
  await until(async () => {
    const [cut, ...others] = await viewer.spotsInside(middle);
    // The cut face has no id in the model.
    expect(cut).toMatchObject({ partId: "near", faceId: null, isMiddleOnIt: true });
    expectNear(cut!.middle, [0, 0, 0]);
    expect(others).toEqual([]);
  });
  // Past the first cube, the one behind is in sight.
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  await until(async () => {
    const [behind] = await viewer.spotsInside(middle);
    expect(behind).toMatchObject({ partId: "behind", faceId: `behind-face${FRONT}` });
    expect(behind!.middle[1]).toBeCloseTo(0.045, 5);
  });
});

/** Turned so that a cube's Y, which `depth` makes thin, points up. */
const LYING: TestPart["turned"] = [
  [1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
];

it("tells how thick a thin face is, however large the outline, or that it cannot tell", async () => {
  using opened = open();
  const { viewer } = opened;
  const thin: TestPart = { id: "strip", at: [0, 0, 0], color: RED, turned: LYING };
  // 12 pixels high and 3 pixels high, both 10 mm wide.
  for (const [id, depth] of [
    ["thicker", 0.002],
    ["thinner", 0.0005],
  ] as const) {
    await viewer.load(id, cubes([thin], { depth }));
    for (const height of [0, 0.0011, 0.0023, 0.0037]) {
      await viewer.show(id, { ...FRONT_CAMERA, target: [0, -0.005, height] });
      const [front] = await viewer.spotsInside(boxAround(5, 5, 390, 290));
      expect(front).toMatchObject({ partId: "strip", isMiddleOnIt: true });
      expectNear(front!.middle, [0, -0.005, 0], 1e-4);
      const { min, max } = front!;
      // It is flat, so it is known to have no depth.
      expectNear([min[0], min[1], 0], [-0.005, -0.005, 0], 2e-4);
      expectNear([max[0], max[1], 0], [0.005, -0.005, 0], 2e-4);
      if (id === "thinner") expect([min[2], max[2]]).toEqual([null, null]);
      else expectNear([min[2], max[2], 0], [-0.001, 0.001, 0], 1.7e-4);
    }
  }
});

it("tells the whole length of a thin edge or cut that lies across the picture, or none", async () => {
  using opened = open();
  const { viewer } = opened;
  const sheet: TestPart = { id: "sheet", at: [0, 0, 0], color: RED, turned: LYING };
  // At this distance 10 mm are about 200 pixels, so these are about 1, 2 and 6 pixels thick.
  for (const depth of [0.00005, 0.0001, 0.0003]) {
    await viewer.load(`${depth}`, cubes([sheet], { depth }));
    for (const azimuth of [-0.8, -1.2]) {
      const camera = { target: [0, 0, 0] as const, azimuth, elevation: 0.6, distance: 0.035 };
      await viewer.show(`${depth}`, camera);
      const all = boxAround(1, 1, 398, 298);
      const edges = (await viewer.spotsInside(all)).slice(1);
      expect(edges.length).toBeGreaterThan(0);
      for (const { middle, min, max } of edges) {
        // Along X or along Y, whichever it is not at the end of.
        const [from, to, at] =
          Math.abs(middle[0]) > 0.0049 ? [min[1], max[1], middle[1]] : [min[0], max[0], middle[0]];
        if (from === null) continue;
        expectNear([from, to, at], [-0.005, 0.005, 0], 5e-4);
      }

      viewer.setSection({ normal: [1, 0, 0], offset: 0 });
      const isCutAway = async () =>
        (await viewer.spotsInside(all)).every(({ middle }) => middle[0] < 0.001);
      await until(async () => expect(await isCutAway()).toBe(true));
      const cut = (await viewer.spotsInside(all)).find(({ faceId }) => faceId === null);
      // Thinner than a pixel, it can be missed.
      if (depth > 0.0002) expect(cut?.min[1]).toBeTypeOf("number");
      if (cut && cut.min[1] !== null)
        expectNear([cut.min[1], cut.max[1], cut.middle[1]], [-0.005, 0.005, 0], 5e-4);
      viewer.setSection(null);
    }
  }
});

it("leaves out the size along a face that is seen nearly edge-on", async () => {
  using opened = await openCubes([{ id: "near", at: [0, 0, 0], color: RED }]);
  const { viewer } = opened;
  // The top is about 4 pixels high in the picture and 10 mm deep.
  await viewer.show("cubes", { ...FRONT_CAMERA, target: [0, 0, 0.005], elevation: 0.07 });
  const spots = await viewer.spotsInside(boxAround(150, 100, 100, 100));
  const top = spots.find(({ faceId }) => faceId === `near-face${TOP}`)!;
  expect([top.min[1], top.max[1]]).toEqual([null, null]);
  expectNear([top.min[0], 0, top.min[2]], [-0.005, 0, 0.005]);
  expectNear([top.max[0], 0, top.max[2]], [0.005, 0, 0.005]);

  // The smallest outline that the circle tool takes still has a size, also on a tilted face.
  await viewer.show("cubes", { ...FRONT_CAMERA, azimuth: -0.8, elevation: 0.6 });
  const { x, y } = viewer.project([0, 0, 0.005])!;
  const [small] = await viewer.spotsInside(boxAround(x - 6, y - 6, 12, 12));
  expect([...small!.min, ...small!.max]).not.toContain(null);
});

it("finds the middle of a hole's wall at its true depth, also from beside the hole", async () => {
  using opened = open();
  const { viewer } = opened;
  await viewer.load("tube", cubes([{ id: "tube", at: [0, 0, 0], color: RED }], { round: "bored" }));
  for (const beside of [0.004, 0.008, 0.015]) {
    await viewer.show("tube", {
      target: [beside, 0, 0.005],
      azimuth: -Math.PI / 2,
      elevation: Math.PI / 2,
      distance: 0.06,
    });
    const { x, y } = viewer.project([0, 0, 0.005])!;
    const spots = await viewer.spotsInside(boxAround(x - 45, y - 45, 90, 90));
    // Its faces are the outer wall, the top, the bottom and the wall of the hole.
    const wall = spots.find(({ faceId }) => faceId === "tube-face3")!;
    expect(Math.abs(wall.middle[2])).toBeLessThan(0.0015);
    if (wall.isMiddleOnIt) expect(Math.hypot(wall.middle[0], wall.middle[1])).toBeCloseTo(0.002, 4);
  }
});

it("finds what is behind a see-through part too, and says which one is", async () => {
  using opened = await openCubes([
    { id: "glass", at: [0, -0.02, 0], color: [230, 230, 60, 120] },
    { id: "bearing", at: [0, 0, 0], color: RED, half: true },
    { id: "wall", at: [0, 0.03, 0], color: BLUE },
  ]);
  const { viewer } = opened;
  const seen = async (outline: ReturnType<typeof boxAround>) =>
    (await viewer.spotsInside(outline)).map((spot) => [
      spot.partId,
      spot.isSeeThrough,
      spot.isMiddleOnIt,
      Math.round(spot.middle[1] * 1e4) / 10,
    ]);
  expect(await seen(boxAround(195, 145, 10, 10))).toEqual([
    ["glass", true, true, -25],
    ["bearing", false, true, -2.5],
  ]);
  // Cut open, both parts show a cut face, one behind the other.
  viewer.setSection({ normal: [1, 0, 0], offset: 0 });
  await viewer.show("cubes", { ...FRONT_CAMERA, azimuth: -0.5, distance: 0.2 });
  const { x, y } = viewer.project([0, -0.02, 0])!;
  await until(async () =>
    expect((await viewer.spotsInside(boxAround(x - 4, y - 4, 8, 8)))[0]).toMatchObject({
      partId: "glass",
      faceId: null,
      isSeeThrough: true,
    }),
  );
});

it("finds the places in a scribble over everything", async () => {
  using opened = await openCubes();
  const scribble = Array.from({ length: 3000 }, (_, i) => ({ x: i * 0.132, y: i % 2 ? 299 : 1 }));
  const spots = await opened.viewer.spotsInside(scribble);
  expect(spots.map(({ faceId }) => faceId)).toContain(`near-face${FRONT}`);
});

it("has no place for points while exploded, and says when that changes", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const changed = vi.fn<() => void>();
  viewer.onViewChange(changed);
  for (const amount of [0.4, 0]) {
    changed.mockClear();
    viewer.setExplode(amount);
    await until(() => expect(changed).toHaveBeenCalled());
    expect(viewer.project([0, 0, 0]) === null).toBe(amount > 0);
  }
});

it("follows a part's points while exploded, also into another version", async () => {
  const pair = THREE_CUBES.slice(0, 2);
  using opened = await openCubes(pair);
  const { viewer } = opened;
  // The middle of its front, which is where the camera's scale holds.
  const front = [0, -0.005, 0] as const;
  expect(viewer.project(front, "near")).toEqual(viewer.project(front));
  expect(viewer.project(front, "gone")).toBeNull();

  viewer.setExplode(0.3);
  await until(() => expect(viewer.project([0, 0, 0])).toBeNull());
  // 15 mm from the center of the pair, plus a share of the pair's size.
  const moved = 0.3 * (0.8 * 0.015 + 0.2 * Math.hypot(0.04, 0.01, 0.01));
  const { x, y } = viewer.project(front, "near")!;
  expect(x).toBeCloseTo(200 - moved * PIXELS_PER_METER, 3);
  expect(y).toBeCloseTo(150, 3);
  await until(() => expect(hueAt(viewer, x, y)).toBe("red"));

  // Two parts traded ids, so the same camera and explode give another answer.
  const traded = pair.map((part, index) => ({ ...part, id: pair[1 - index]!.id }));
  await viewer.load("traded", cubes(traded));
  const changed = vi.fn<() => void>();
  viewer.onViewChange(changed);
  await viewer.show("traded", "current");
  expect(changed).toHaveBeenCalledOnce();
  expect(viewer.project([0, 0, 0], "near")!.x).toBeGreaterThan(200);
  viewer.release("traded");
  await until(() => expect(viewer.project([0, 0, 0], "near")).toBeNull());
});

type Cover = [red: number, green: number, blue: number, cover: number];
/** Red, green, blue and how much of the page is covered, at a spot given in CSS pixels. */
function coverAt({ canvas }: CadViewer, x: number, y: number) {
  const data = pixels(canvas, canvas.width, canvas.height);
  const ratio = canvas.width / 400;
  const at = (Math.round(y * ratio) * canvas.width + Math.round(x * ratio)) * 4;
  return Array.from(data.slice(at, at + 4)) as Cover;
}

it("fades parts that are not in focus, which still hide what is behind them", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  const shot = () => pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  const before = shot();
  // The blue one is right behind the red one, and the green one is beside them.
  const painted = Promise.withResolvers<void>();
  viewer.setFocus({ clear: ["behind", "unknown"], marked: ["beside"] }, painted.resolve);
  await painted.promise;
  await until(() => expect(coverAt(viewer, 200, 150)[3]).toBeLessThan(110));
  const [red, green, blue, cover] = coverAt(viewer, 200, 150);
  expect(cover).toBeGreaterThan(60);
  expect(Math.max(green, blue)).toBeLessThan(red);
  const side = 200 + 0.027 * PIXELS_PER_METER;
  const orange = coverAt(viewer, side, 150);
  expect(orange[3]).toBe(255);
  expect(orange[0]).toBeGreaterThan(orange[1] * 1.2);
  expect(orange[1]).toBeGreaterThan(orange[2] * 1.5);

  // Only the picture is another one.
  await click(viewer, 200, 150);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ partId: "near", kind: "face" }),
    ),
  );
  await userEvent.unhover(viewer.canvas);
  await until(() => expect(coverAt(viewer, 200, 150)[3]).toBe(255));
  viewer.select([]);
  await until(() => expect(coverAt(viewer, 200, 150)[3]).toBeLessThan(110));
  viewer.select(["near"]);
  await until(() => expect(coverAt(viewer, 200, 150)[3]).toBe(255));
  expect(hueAt(viewer, 200, 150)).toBe("blue");
  viewer.select([]);
  const captured = await viewer.capture();
  const { width, height } = viewer.canvas;
  expect(changed(pixels(captured!.image, width, height), before)).toBeLessThan(SAME_PICTURE);
  await until(() => expect(coverAt(viewer, 200, 150)[3]).toBeLessThan(170));

  // It stays for another version of this model, and not for another model.
  await viewer.load("next", cubes([...THREE_CUBES, { id: "new", at: [-0.03, 0, 0], color: BLUE }]));
  await viewer.show("next", "current");
  const newSide = 200 - 0.027 * PIXELS_PER_METER;
  expect(coverAt(viewer, newSide, 150)[3]).toBeLessThan(110);
  viewer.setFocus(null);
  await until(() => expect(coverAt(viewer, 200, 150)[3]).toBe(255));
  expect(hueAt(viewer, 200, 150)).toBe("red");
  viewer.setFocus({ clear: [] });
  await until(() => expect(coverAt(viewer, newSide, 150)[3]).toBeLessThan(110));
  await viewer.show("cubes", FRONT_CAMERA);
  expect(changed(shot(), before)).toBeLessThan(SAME_PICTURE);
});

it("marks single faces and frames places, and fades nothing for it", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const shot = () => pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  const before = shot();
  const isOrange = (x: number, y: number) => {
    const [red, green, blue] = colorAt(viewer, x, y);
    return red > green * 1.2 && green > blue * 1.4;
  };
  viewer.setFocus({ clear: "all", marked: [`near-face${FRONT!}`, "unknown"] });
  await until(() => expect(isOrange(200, 150)).toBe(true));
  // The rest is as it was: the green one beside it, also in its strength.
  const side = 200 + 0.027 * PIXELS_PER_METER;
  expect(hueAt(viewer, side, 150)).toBe("green");
  expect(coverAt(viewer, side, 150)[3]).toBe(255);
  viewer.select([`near-face${FRONT!}`]);
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  viewer.select([]);
  await until(() => expect(isOrange(200, 150)).toBe(true));

  // A place without a face of its own, off to the left of the cubes.
  const left = -0.022;
  viewer.setFocus({
    clear: "all",
    boxes: [{ min: [left - 0.004, -0.004, -0.004], max: [left + 0.004, 0.004, 0.004] }],
  });
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
  const around = 200 + (left - 0.0043) * PIXELS_PER_METER;
  await until(() =>
    expect([-2, -1, 0, 1, 2].some((off) => isOrange(around + off, 150))).toBe(true),
  );
  // An edit's hint comes and goes beside it.
  const isFramed = () => [-2, -1, 0, 1, 2].some((off) => isOrange(around + off, 150));
  const base: ReadonlyArray<Vec3> = [
    [0.014, 0.014, 0.005],
    [0.026, 0.014, 0.005],
    [0.026, 0.026, 0.005],
    [0.014, 0.026, 0.005],
  ];
  const withFrame = shot();
  viewer.setHint([{ effect: "add", loops: [base], along: [0, 0, 0.002] }]);
  await until(() => expect(changed(shot(), withFrame)).toBeGreaterThan(SAME_PICTURE));
  expect(isFramed()).toBe(true);
  viewer.setHint(null);
  await until(() => expect(changed(shot(), withFrame)).toBeLessThan(SAME_PICTURE));
  expect(isFramed()).toBe(true);
  viewer.setFocus(null);
  await until(() => expect(changed(shot(), before)).toBeLessThan(SAME_PICTURE));
});

it("draws every part in one light material as clay, except for colors that mean something", async () => {
  const BLACK: CadColor = [20, 20, 22, 255];
  const GLASS: CadColor = [20, 20, 220, 90];
  using opened = await openCubes([
    { id: "near", at: [0, 0, 0], color: BLACK },
    { id: "beside", at: [0.02, 0, 0], color: GREEN, paint: [{ face: FRONT, color: RED }] },
    { id: "glass", at: [-0.02, 0, 0], color: GLASS },
  ]);
  const { viewer, picks } = opened;
  const [middle, right, left] = [0, 0.018, -0.018].map((at) => 200 + at * PIXELS_PER_METER) as [
    number,
    number,
    number,
  ];
  const spots = () => [middle, right, left].map((x) => coverAt(viewer, x, 160));
  const shot = () => pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  const [plain, before] = [spots(), shot()];
  expect(plain[0]![0]).toBeLessThan(60);
  expect(viewer.isClay()).toBe(false);
  expect((await viewer.capture())!.inColor).toBeNull();

  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  viewer.setClay(false);
  viewer.setClay(true);
  await until(() => expect(coverAt(viewer, middle, 160)[0]).toBeGreaterThan(120));
  const [black, painted, glass] = spots() as [Cover, Cover, Cover];
  // Both solid ones the same light gray, whatever they are painted with.
  for (const channel of [0, 1, 2] as const) {
    expect(Math.abs(black[channel] - painted[channel])).toBeLessThan(12);
    expect(Math.abs(black[channel] - black[0])).toBeLessThan(30);
  }
  expect(glass[3]).toBeLessThan(200);
  expect(glass[3]).toBeGreaterThan(50);
  expect(Math.abs(glass[0] - glass[2])).toBeLessThan(40);

  // Pictures are of what is on screen, with one in color beside it.
  const { width, height } = viewer.canvas;
  const clay = shot();
  const taken = (await viewer.capture())!;
  // Its answer comes after everything said before. Once, and not for the value it had already.
  expect(settled).toHaveBeenCalledTimes(1);
  expect(changed(pixels(taken.image, width, height), clay)).toBeLessThan(SAME_PICTURE);
  expect(changed(pixels(taken.inColor!, width, height), before)).toBeLessThan(SAME_PICTURE);
  expect(changed(shot(), clay)).toBeLessThan(SAME_PICTURE);

  await click(viewer, middle, 160);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(expect.objectContaining({ partId: "near" })),
  );
  await userEvent.unhover(viewer.canvas);
  viewer.select(["near"]);
  await until(() => expect(hueAt(viewer, middle, 160)).toBe("blue"));
  viewer.select([]);
  viewer.setFocus({ clear: ["near"], marked: ["beside"] });
  await until(() => {
    const [red, green, blue] = coverAt(viewer, right, 160);
    expect(red).toBeGreaterThan(green * 1.2);
    expect(green).toBeGreaterThan(blue * 1.2);
  });
  viewer.setFocus(null);

  // A setting of the viewer, so the next model has it too.
  await viewer.load("next", cubes([{ id: "next", at: [0, 0, 0], color: BLACK }]));
  await viewer.show("next", FRONT_CAMERA);
  expect(coverAt(viewer, middle, 160)[0]).toBeGreaterThan(120);
  await viewer.show("cubes", FRONT_CAMERA);
  viewer.setClay(false);
  await until(() => expect(changed(shot(), before)).toBeLessThan(SAME_PICTURE));
});

it("puts parts at other places as if the file had them there", async () => {
  const [near, beside, behind] = THREE_CUBES as [TestPart, TestPart, TestPart];
  const tilt = 0.4;
  const [cos, sin] = [Math.cos(tilt), Math.sin(tilt)];
  const turned: TestPart["turned"] = [
    [cos, 0, sin],
    [0, 1, 0],
    [-sin, 0, cos],
  ];
  const moved = { ...beside, at: [0.012, -0.004, 0.016] as const, turned };
  // They keep both models equally large, by which shadows in creases are measured.
  const corners = [
    { id: "low", at: [-0.02, -0.01, -0.02] as const, color: BLUE },
    { id: "high", at: [0.04, 0.06, 0.02] as const, color: BLUE },
  ];
  using opened = open();
  const { viewer, picks } = opened;
  await viewer.load("cubes", cubes([near, beside, behind, ...corners]));
  await viewer.load("there", cubes([near, moved, behind, ...corners]));
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  /** All that can be asked about what is on screen. */
  const answers = async () => {
    const settled = vi.fn<() => void>();
    const picture = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
    const inside = await viewer.pickInside(all);
    const crossings = await viewer.crossings("beside", [
      { from: [0.012, -0.05, 0.016], toward: [0, 1, 0] },
    ]);
    const outline = await viewer.outlineOf(`beside-face${TOP}`);
    const spot = viewer.project(moved.at, "beside")!;
    picks.select.mockClear();
    await click(viewer, spot.x, spot.y);
    await until(() => expect(picks.select).toHaveBeenCalled());
    const pick = picks.select.mock.lastCall![0]!;
    viewer.select([]);
    await userEvent.unhover(viewer.canvas);
    const stop = viewer.onCameraSettled(settled);
    viewer.setView("fit");
    await until(() => expect(settled).toHaveBeenCalled());
    stop();
    return {
      picture,
      seen: { inside, crossings, outline, pick, model: viewer.model() },
      fit: viewer.camera()!,
    };
  };
  await viewer.show("there", FRONT_CAMERA);
  const file = await answers();
  await viewer.show("cubes", FRONT_CAMERA);
  const before = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  const transform = [...turned.flatMap((axis) => [...axis, 0]), ...moved.at, 1];
  const places = new Map([
    ["beside", transform],
    ["unknown", transform],
  ]);
  viewer.setPlaces(places);
  await until(() => {
    const now = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
    expect(changed(now, file.picture)).toBeLessThan(SAME_PICTURE);
  });
  expect(changed(before, file.picture)).toBeGreaterThan(SAME_PICTURE);
  const here = await answers();
  expect(here.seen).toEqual(file.seen);
  expect(here.fit.distance).toBeCloseTo(file.fit.distance, 6);
  for (const axis of [0, 1, 2] as const)
    expect(here.fit.target[axis]).toBeCloseTo(file.fit.target[axis], 6);

  // A capture is of the file, and another version keeps the places of the parts it still has.
  await viewer.show("cubes", FRONT_CAMERA);
  const captured = await viewer.capture();
  const image = pixels(captured!.image, viewer.canvas.width, viewer.canvas.height);
  expect(changed(image, before)).toBeLessThan(SAME_PICTURE);
  const now = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  expect(changed(now, file.picture)).toBeLessThan(SAME_PICTURE);
  await viewer.load("next", cubes([...corners, near, behind, beside]));
  await viewer.show("next", "current");
  const next = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  expect(changed(next, file.picture)).toBeLessThan(SAME_PICTURE);

  viewer.setPlaces(null);
  await until(() => {
    const back = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
    expect(changed(back, before)).toBeLessThan(SAME_PICTURE);
  });
});

it("fits and picks the model where its parts are now, also after a capture while suspended", async () => {
  using opened = await openCubes([
    {
      ...THREE_CUBES[0]!,
      turned: [
        [0.6, 0, 0.8],
        [0, 1, 0],
        [-0.8, 0, 0.6],
      ],
    },
  ]);
  const { viewer } = opened;
  const model = viewer.model();
  const to = (x: number, y: number) =>
    new Map([["near", [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1]]]);
  viewer.setPlaces(new Map([["unknown", to(1, 1).get("near")!]]));
  viewer.setPlaces(to(0, 0.1));
  await until(() => expect(viewer.model()?.min[1]).toBeCloseTo(0.095, 6));
  viewer.setView("fit");
  await until(() => expect(viewer.camera()!.target[1]).toBeCloseTo(0.1, 6));
  // Exploded, a part is farther from the middle of the file, and that is where the camera turns around it.
  viewer.setExplode(1);
  viewer.setView("fit");
  await until(() => expect(viewer.camera()!.target[1]).toBeGreaterThan(0.17));
  const apart = viewer.project([0, 0.1, 0], "near")!;
  expect(Math.hypot(apart.x - 200, apart.y - 150)).toBeLessThan(10);
  viewer.setExplode(0);
  // What nobody has does not count, not even for how large the model is.
  viewer.setPlaces(new Map([["unknown", to(1, 1).get("near")!]]));
  await until(() => expect(viewer.model()).toEqual(model));

  await viewer.show("cubes", FRONT_CAMERA);
  viewer.suspend();
  viewer.setPlaces(to(0.015, 0));
  await viewer.capture();
  const right = 200 + 0.015 * PIXELS_PER_METER;
  const around = (x: number) => [
    { x: x - 5, y: 145 },
    { x: x + 5, y: 145 },
    { x: x + 5, y: 155 },
    { x: x - 5, y: 155 },
  ];
  expect((await viewer.pickInside(around(right))).map(({ id }) => id)).toEqual([
    `near-face${FRONT}`,
  ]);
  expect(await viewer.pickInside(around(140))).toEqual([]);
  expect(viewer.model()?.max[0]).toBeCloseTo(0.02, 6);
});

it("tells when the user moves the camera, and takes no click or view of the app for that", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const moved = vi.fn<() => void>();
  viewer.canvas.parentElement!.addEventListener(CAMERA_MOVED_BY_USER, moved);
  await click(viewer, 200, 150);
  viewer.setView("front");
  const wheel = (deltaX: number, deltaY: number) =>
    viewer.canvas.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, cancelable: true }));
  wheel(100, 0);
  expect(moved).not.toHaveBeenCalled();
  await userEvent.dragAndDrop(viewer.canvas, viewer.canvas, {
    sourcePosition: { x: 200, y: 150 },
    targetPosition: { x: 260, y: 170 },
  });
  expect(moved).toHaveBeenCalledTimes(1);
  wheel(0, 100);
  expect(moved).toHaveBeenCalledTimes(2);
});

it("zooms out, never in, once a part is far from where the file has it or back there", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  /** Where the camera comes to rest. */
  const distanceAfter = async (move: () => void) => {
    settled.mockClear();
    move();
    await until(() => expect(settled).toHaveBeenCalled());
    return viewer.camera()!.distance;
  };
  const zoomOut = () =>
    viewer.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, cancelable: true }));
  viewer.setPlaces(new Map([["beside", [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]]]));
  await distanceAfter(() => viewer.setView("front"));
  const fits = await distanceAfter(() => viewer.setView("fit"));
  const farther = await distanceAfter(zoomOut);
  expect(farther).toBeGreaterThan(fits * 1.1);
  viewer.setPlaces(null);
  await until(() => expect(viewer.model()?.max[0]).toBeCloseTo(0.035, 6));
  expect(await distanceAfter(zoomOut)).toBeGreaterThan(farther * 0.999);
});

it("forgets a measurement of a part that moves, and no other", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const measured = vi.fn<(measurement: CadMeasurement | null) => void>();
  viewer.onMeasure(measured);
  viewer.setMeasuring(true);
  await click(viewer, 200, 150);
  await until(() => expect(measured).toHaveBeenLastCalledWith(expect.anything()));
  const to = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
  viewer.setPlaces(new Map([["beside", to(0.02)]]));
  await until(() => expect(viewer.model()?.max[0]).toBeCloseTo(0.025, 6));
  expect(measured).toHaveBeenLastCalledWith(expect.anything());
  viewer.setPlaces(new Map([["near", to(-0.01)]]));
  await until(() => expect(measured).toHaveBeenLastCalledWith(null));
});

it("reports what the pointer enters and leaves", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  await userEvent.hover(viewer.canvas, { position: { x: 200, y: 150 } });
  await until(() =>
    expect(picks.hover).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `near-face${FRONT}` }),
    ),
  );
  await userEvent.hover(viewer.canvas, { position: { x: 60, y: 40 } });
  await until(() => expect(picks.hover).toHaveBeenLastCalledWith(null));
});

it("picks a round edge by the side in sight, also where the other side is closer", async () => {
  using opened = open();
  const { viewer, picks } = opened;
  await viewer.load("round", cubes([{ id: "pin", at: [0, 0, 0], color: RED }], { round: true }));
  // Slightly from below, the back of the top rim is just under its front, and behind the wall. In the
  // middle the two are apart, and near the sides the edge runs from one to the other within reach.
  await viewer.show("round", {
    ...FRONT_CAMERA,
    target: [0, 0, 0],
    elevation: -0.1,
    distance: 0.4,
  });
  const spots = [0, 0.0045].map((x) => {
    const y = Math.sqrt(0.005 ** 2 - x ** 2);
    const [front, back] = [viewer.project([x, -y, 0.005])!, viewer.project([x, y, 0.005])!];
    expect(Math.hypot(front.x - back.x, front.y - back.y)).toBeLessThan(4);
    return back;
  });
  // And one from which the edge only gets farther on its way to the side in sight.
  for (const { x, y } of [...spots, { x: 192, y: 142 }]) {
    picks.select.mockClear();
    await click(viewer, x, y);
    await until(() =>
      expect(picks.select).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "edge", id: "pin-edge0" }),
      ),
    );
    // The spot picked is one in sight, on the front or right at the side.
    expect(picks.select.mock.lastCall![0]!.point[1]).toBeLessThan(1e-6);
  }
});

it("looks through invisible parts, and no others", async () => {
  const all = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  const visible = [{ face: FRONT, color: GREEN }];
  const unseen = SIDES.map((_, face) => ({ face, color: [0, 0, 0, 0] as const }));
  for (const [opacity, paint, behind, id] of [
    [0, [], 255, `behind-face${FRONT}`],
    [0, [], 128, `behind-face${FRONT}`],
    [255, unseen, 255, `behind-face${FRONT}`],
    [1, [], 255, `near-face${FRONT}`],
    [0, visible, 255, `near-face${FRONT}`],
  ] as const) {
    using opened = await openCubes([
      { id: "near", at: [0, 0, 0], color: [220, 30, 30, opacity], paint },
      { ...THREE_CUBES[2]!, color: [30, 60, 220, behind] },
    ]);
    const { viewer, picks } = opened;
    expect(hueAt(viewer, 200, 150)).toBe(paint === visible ? "green" : "blue");
    const clicked = async () => {
      picks.select.mockClear();
      await click(viewer, 210, 145);
      await until(() => expect(picks.select).toHaveBeenCalled());
      return picks.select.mock.lastCall![0]!;
    };
    expect(await clicked()).toMatchObject({ kind: "face", id });
    viewer.setPickMode("part");
    expect(await clicked()).toMatchObject({ kind: "part", id: id.split("-")[0] });
    const faces = (await viewer.pickInside(all)).filter(({ kind }) => kind === "face");
    const near = faces.filter(({ partId }) => partId === "near").map((face) => face.id);
    expect(near).toEqual(id.startsWith("near") ? [`near-face${FRONT}`] : []);
    // The painted face is solid, so it hides what is behind it.
    expect(faces.some(({ partId }) => partId === "behind")).toBe(paint !== visible);
  }
});

it("highlights selected ids, ignores unknown ones, and leaves highlights out of a capture", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  viewer.select(["near", "consumed-by-a-later-feature"]);
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  const { image, camera } = (await viewer.capture())!;
  expect(camera).toEqual(FRONT_CAMERA);
  expect([image.width, image.height]).toEqual([viewer.canvas.width, viewer.canvas.height]);
  const captured = pixels(image, image.width, image.height);

  viewer.select([]);
  await until(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
  expect(changed(captured, pixels(viewer.canvas, image.width, image.height))).toBeLessThan(
    SAME_PICTURE,
  );
});

it("moves parts apart and still reports points of the assembled model", async () => {
  using opened = await openCubes(THREE_CUBES.slice(0, 2));
  const { viewer, picks } = opened;
  expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("green");
  viewer.setExplode(0.3);
  await until(() => expect(hueAt(viewer, 200, 150)).toBeNull());
  expect(await viewer.capture()).toBeNull();
  // The first cube moved left: 15 mm from the center of the pair, plus a share of the pair's size.
  const moved = 0.3 * (0.8 * 0.015 + 0.2 * Math.hypot(0.04, 0.01, 0.01));
  await click(viewer, 200 - moved * PIXELS_PER_METER, 150);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(expect.objectContaining({ partId: "near" })),
  );
  expect(picks.select.mock.lastCall![0]!.point[0]).toBeCloseTo(0, 4);
});

/** A square of this half width around the Z axis, at this height. */
const square = (half: number, z: number): ReadonlyArray<Vec3> => [
  [-half, -half, z],
  [half, -half, z],
  [half, half, z],
  [-half, half, z],
];
/** From above and in front, onto the top of the first cube. */
const TOP_CAMERA: CadCamera = { ...FRONT_CAMERA, target: [0, 0, 0], elevation: 0.7 };

it("tints what an edit would cut away, strongly in sight and faintly behind the surface", async () => {
  using opened = open();
  const { viewer, picks } = opened;
  await viewer.load("cubes", cubes([{ id: "near", at: [0, 0, 0], color: GREEN }]));
  await viewer.show("cubes", TOP_CAMERA);
  const at = (point: Vec3) => {
    const { x, y } = viewer.project(point)!;
    return colorAt(viewer, x, y);
  };
  const [ring, middle, wall, beside] = [
    // In sight on the volume, and off every edge, so that a click picks the face.
    [0.003, -0.003, 0.005],
    [0, 0, 0.005],
    [0.001, -0.005, 0.0025],
    [0.0045, -0.0045, 0.005],
  ] as const;
  const before = [ring, middle, wall, beside].map(at);
  // Through the cube, with a hole in it, as a wider bore would be.
  const cut: CadHintVolume = {
    effect: "cut",
    loops: [square(0.0035, 0.005), square(0.0015, 0.005)],
    along: [0, 0, -0.01],
  };
  viewer.setHint([cut]);
  /** How much of a spot's red comes from the tint, whose own red is 229. */
  const tinted = (point: Vec3, index: number) =>
    (at(point)[0] - before[index]![0]) / (229 - before[index]![0]);
  await until(() => expect(tinted(ring, 0)).toBeCloseTo(0.6, 1));
  // The walls behind the surface show through it, and less.
  expect(tinted(wall, 2)).toBeCloseTo(0.2, 1);
  expect(tinted(middle, 1)).toBeCloseTo(0.2, 1);
  expect(tinted(beside, 3)).toBeCloseTo(0, 1);

  // It is not part of the model or of its picture, and a capture leaves it on screen.
  await click(viewer, viewer.project(ring)!.x, viewer.project(ring)!.y);
  await until(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "face", id: `near-face${TOP}` }),
    ),
  );
  viewer.select([]);
  // Off the model, so that no highlight adds its color.
  await userEvent.hover(viewer.canvas, { position: { x: 5, y: 5 } });
  await until(() => expect(picks.hover).toHaveBeenLastCalledWith(null));
  const { image } = (await viewer.capture())!;
  const captured = pixels(image, image.width, image.height);
  const spot = viewer.project(ring)!;
  const index = (Math.round(spot.y) * image.width + Math.round(spot.x)) * 4;
  expect(Math.abs(captured[index]! - before[0]![0])).toBeLessThan(5);
  await until(() => expect(tinted(ring, 0)).toBeCloseTo(0.6, 1));

  // Not while parts are apart, and gone with nothing or another model.
  viewer.setExplode(0.5);
  await until(() => expect(viewer.project([0, 0, 0])).toBeNull());
  await until(() => expect(colorAt(viewer, spot.x, spot.y)[0]).toBeLessThan(before[0]![0] + 5));
  viewer.setExplode(0);
  await until(() => expect(tinted(ring, 0)).toBeCloseTo(0.6, 1));
  viewer.setHint(null);
  await until(() => expect(tinted(ring, 0)).toBeCloseTo(0, 1));
  viewer.setHint([cut]);
  await until(() => expect(tinted(ring, 0)).toBeCloseTo(0.6, 1));
  await viewer.load("other", cubes([{ id: "other", at: [0, 0, 0], color: GREEN }]));
  await viewer.show("other", "current");
  await until(() => expect(tinted(ring, 0)).toBeCloseTo(0, 1));
});

it("tints a volume on a face as in sight, also straight on and far from the origin", async () => {
  using opened = open();
  const { viewer } = opened;
  // The model and the volume add these up in another order, and rounding puts the volume behind.
  const y = 0.5002;
  await viewer.load("far", cubes([{ id: "part", at: [0, y, 0], color: GREEN }]));
  await viewer.show("far", { ...FRONT_CAMERA, target: [0, y - 0.005, 0] });
  const spot = viewer.project([0.001, y - 0.005, -0.002])!;
  const red = () => colorAt(viewer, spot.x, spot.y)[0];
  const before = red();
  const loops = (await viewer.outlineOf(`part-face${FRONT}`))!;
  viewer.setHint([{ effect: "cut", loops, along: [0, 0.002, 0] }]);
  await until(() => expect(red()).not.toBe(before));
  expect((red() - before) / (229 - before)).toBeCloseTo(0.6, 1);
});

it("tints a volume on a face as in sight in close-ups of a large model", async () => {
  using opened = open();
  const { viewer } = opened;
  const [x, y, z] = [-0.6, 0.8, 0.5];
  const parts = [
    { id: "part", at: [x, y, z], color: GREEN },
    { id: "low", at: [-1, -1, -1], color: RED },
    { id: "high", at: [1, 1, 1], color: RED },
  ] as const;
  await viewer.load("large", cubes(parts));
  await viewer.show("large", FRONT_CAMERA);
  const loops = (await viewer.outlineOf(`part-face${FRONT}`))!;
  const red = () => colorAt(viewer, 200, 150)[0];
  // Tilted from one centimeter away, where rounding is worth many steps of the depth buffer.
  for (const tilt of [0.03, 0.05, 0.06, 0.08, 0.1]) {
    const target = [x, y - 0.005, z] as const;
    const azimuth = -Math.PI / 2 + tilt;
    viewer.setHint(null);
    await viewer.show("large", { target, azimuth, elevation: tilt / 2, distance: 0.01 });
    const before = (await until(() => {
      expect(hueAt(viewer, 200, 150)).toBe("green");
      return red();
    }))!;
    viewer.setHint([{ effect: "cut", loops, along: [0, 0.002, 0] }]);
    await until(() => expect(red()).not.toBe(before));
    expect((red() - before) / (229 - before)).toBeCloseTo(0.6, 1);
  }
});

it("shows all of what an edit would add, also far out of the model", async () => {
  using opened = open();
  const { viewer } = opened;
  await viewer.load("cubes", cubes([{ id: "near", at: [0, 0, 0], color: RED }]));
  await viewer.show("cubes", TOP_CAMERA);
  // Most of the way to the eye, much nearer than any of the model.
  const up = [0, -0.055, 0.045] as const;
  viewer.setHint([{ effect: "add", loops: [square(0.004, 0.005)], along: up }]);
  // Its far end covers the empty space beside the cube, where the model has nothing.
  const end = viewer.project([-0.0035, -0.0545, 0.05])!;
  expect(hueAt(viewer, end.x, end.y)).toBeNull();
  await until(() => expect(hueAt(viewer, end.x, end.y)).toBe("green"));
  // And it lets the cube below it show through.
  const { x, y } = viewer.project([0, 0, 0.005])!;
  expect(hueAt(viewer, x, y)).toBe("red");
});

it("does not hide what an edit would add below the model behind the floor", async () => {
  using opened = open();
  const { viewer } = opened;
  await viewer.load("cubes", cubes([{ id: "near", at: [0, 0, 0], color: RED }]));
  await viewer.show("cubes", TOP_CAMERA);
  const { x, y } = viewer.project([0, -0.004, -0.015])!;
  /** How much of the page behind the canvas shows through. */
  const through = () => {
    const { canvas } = viewer;
    const ratio = canvas.width / 400;
    const at = (Math.round(y * ratio) * canvas.width + Math.round(x * ratio)) * 4;
    return 1 - pixels(canvas, canvas.width, canvas.height)[at + 3]! / 255;
  };
  const before = through();
  viewer.setHint([{ effect: "add", loops: [square(0.004, -0.005)], along: [0, 0, -0.02] }]);
  await until(() => expect(through()).toBeLessThan(before - 0.1));
  expect(1 - through() / before).toBeCloseTo(0.4, 1);
});

it("changes nothing in the picture away from what an edit would cut", async () => {
  using opened = open();
  const { viewer } = opened;
  await viewer.load("cubes", cubes(THREE_CUBES.slice(0, 2)));
  await viewer.show("cubes", { ...TOP_CAMERA, target: [0.015, 0, 0], distance: 0.16 });
  viewer.select(EDGES.map((_, edge) => `near-edge${edge}`));
  const edge = viewer.project([0, -0.005, 0.005])!;
  await until(() => expect(hueAt(viewer, edge.x, edge.y)).toBe("blue"));
  const { canvas } = viewer;
  /** The half with the first cube, its highlighted edges and the floor around it, on a white page. */
  const left = () => {
    const all = pixels(canvas, canvas.width, canvas.height);
    return Uint8ClampedArray.from(all, (value, at) => {
      if (at % 4 === 3 || (at >> 2) % canvas.width > canvas.width / 2 - 10) return 0;
      const alpha = all[at - (at % 4) + 3]! / 255;
      return value * alpha + 255 * (1 - alpha);
    });
  };
  const beside = viewer.project([0.03, 0, 0.005])!;
  const before = left();
  viewer.setHint([
    {
      effect: "cut",
      loops: [square(0.003, 0.005).map(([x, y, z]) => [x + 0.03, y, z] as const)],
      along: [0, 0, -0.008],
    },
  ]);
  await until(() => expect(hueAt(viewer, beside.x, beside.y)).toBe("red"));
  // Lines that write depth change 0.3% here, and a floor that does not 0.2%.
  expect(changed(left(), before)).toBeLessThan(0.0015);
});

it("tells hidden outlines apart without their color: dashed for a cut, solid for an addition", async () => {
  using opened = open();
  const { viewer } = opened;
  await viewer.load("cubes", cubes([{ id: "near", at: [0, 0, 0], color: [150, 150, 150, 255] }]));
  await viewer.show("cubes", { ...FRONT_CAMERA, elevation: 0.2 });
  const coverage = async (effect: CadHintVolume["effect"]) => {
    viewer.setHint([{ effect, loops: [square(0.003, 0.005)], along: [0, 0, -0.01] }]);
    const channel = effect === "cut" ? 0 : 1;
    const strongest = (x: number, y: number) => {
      const near = [-1, 0, 1].map((step) => {
        const color = colorAt(viewer, x + step, y);
        return color[channel]! - color[2]!;
      });
      return Math.max(...near);
    };
    // Down the front left corner of the volume, behind the front of the cube.
    const line = Array.from({ length: 41 }, (_, i) => 0.0035 - i * 0.00018).map((z) =>
      viewer.project([-0.003, -0.003, z])!,
    );
    return until(() => {
      const drawn = line.filter(({ x, y }) => strongest(x, y) > 45).length / line.length;
      expect(drawn).toBeGreaterThan(0.2);
      return drawn;
    });
  };
  const cut = await coverage("cut");
  expect(cut).toBeGreaterThan(0.35);
  expect(cut).toBeLessThan(0.85);
  viewer.setHint(null);
  expect(await coverage("add")).toBe(1);
});

it("measures one pick, and the distance between two", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const measured = vi.fn<(measurement: CadMeasurement | null) => void>();
  viewer.onMeasure(measured);
  viewer.setMeasuring(true);
  await click(viewer, 200, 150);
  await until(() => expect(measured.mock.lastCall?.[0]?.area).toBeCloseTo(1e-4, 8));
  await click(viewer, 200 + 0.03 * PIXELS_PER_METER, 150);
  await until(() => expect(measured.mock.lastCall?.[0]?.picks).toHaveLength(2));
  expect(measured.mock.lastCall![0]!.distance!.value).toBeCloseTo(0.02, 7);

  // From above, both cubes show the circle on their tops.
  await viewer.show("cubes", {
    ...FRONT_CAMERA,
    target: [0.015, 0, 0.005],
    elevation: Math.PI / 2,
  });
  viewer.setMeasuring(true);
  const pickCircle = async (x: number, count: number) => {
    const spot = viewer.project([x, 0.003, 0.005])!;
    await click(viewer, spot.x, spot.y);
    await until(() => expect(measured.mock.lastCall?.[0]?.picks).toHaveLength(count));
    return measured.mock.lastCall![0]!;
  };
  expect((await pickCircle(0, 1)).radius).toBeCloseTo(0.003, 6);
  expect((await pickCircle(0.03, 2)).centerDistance).toBeCloseTo(0.03, 6);
});

it("orbits by dragging and comes back to a captured camera", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  const before = pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height);
  await userEvent.dragAndDrop(viewer.canvas, viewer.canvas, {
    sourcePosition: { x: 200, y: 150 },
    targetPosition: { x: 260, y: 190 },
  });
  await until(() => expect(settled).toHaveBeenCalled());
  const turned = (await viewer.capture())!.camera;
  expect(turned.azimuth).toBeLessThan(FRONT_CAMERA.azimuth - 0.1);
  expect(turned.elevation).toBeGreaterThan(0.1);
  expect(turned.distance).toBe(FRONT_CAMERA.distance);

  await viewer.show("cubes", JSON.parse(JSON.stringify(FRONT_CAMERA)));
  // Away from the pointer, which highlights what it rests on.
  await commands.resetPointer();
  await until(() =>
    expect(
      changed(before, pixels(viewer.canvas, viewer.canvas.width, viewer.canvas.height)),
    ).toBeLessThan(SAME_PICTURE),
  );
});

it("goes to standard views that fit the whole model", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  for (const [view, side] of [
    ["left", LEFT],
    ["right", RIGHT],
    ["top", TOP],
  ] as const) {
    settled.mockClear();
    viewer.setView(view);
    await until(() => expect(settled).toHaveBeenCalled());
    for (const { at } of THREE_CUBES) {
      const { x, y } = viewer.project(at)!;
      expect(x > 0 && x < 400 && y > 0 && y < 300).toBe(true);
    }
    const { at, id } = THREE_CUBES[view === "right" ? 1 : 0]!;
    const center = viewer.project(at)!;
    await click(viewer, center.x, center.y);
    await until(() =>
      expect(picks.select).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: `${id}-face${side}` }),
      ),
    );
  }
});

it("shows the model asked for last, exactly when show resolves", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("green", cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]));
  expect(hueAt(viewer, 200, 150)).toBe("red");
  const captured = viewer.capture();
  const first = viewer.show("green", FRONT_CAMERA).then(
    () => "shown",
    (cause: { reason: string }) => cause.reason,
  );
  await viewer.show("cubes", FRONT_CAMERA);
  expect(hueAt(viewer, 200, 150)).toBe("red");
  expect(await first).toBe("superseded");
  await viewer.show("green", FRONT_CAMERA);
  expect(hueAt(viewer, 200, 150)).toBe("green");
  // Asked for while the first model was on screen.
  const { image } = (await captured)!;
  const [red, green] = pixels(image, image.width, image.height).slice(
    (Math.floor(image.height / 2) * image.width + image.width / 2) * 4,
  );
  expect(red).toBeGreaterThan(green!);

  // Loading what is on screen again changes nothing, and one release is still enough.
  const again = () => viewer.load("green", cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]));
  const [one, other] = await Promise.all([again(), again()]);
  expect(one).toEqual(other);
  expect(hueAt(viewer, 200, 150)).toBe("green");

  viewer.release("green");
  await until(() => expect(hueAt(viewer, 200, 150)).toBeNull());
  expect(viewer.project([0, 0, 0])).toBeNull();
  await expect(viewer.show("green", null)).rejects.toMatchObject({ reason: "not-loaded" });
  await viewer.show("cubes", FRONT_CAMERA);
  expect(hueAt(viewer, 200, 150)).toBe("red");
});

it("keeps still while suspended and catches up when resumed", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  viewer.suspend();
  viewer.select(["near"]);
  // Captures still work, and prove the worker has seen the selection.
  expect(await viewer.capture()).not.toBeNull();
  const shown = vi.fn<() => void>();
  void viewer.show("cubes", FRONT_CAMERA).then(shown);
  await viewer.load("other", cubes(THREE_CUBES));
  expect(shown).not.toHaveBeenCalled();
  viewer.resume();
  await until(() => expect(shown).toHaveBeenCalled());
  expect(hueAt(viewer, 200, 150)).toBe("blue");
});

it("waits for the canvas to have a size before it reports a picture", async () => {
  using opened = open();
  const { viewer, host } = opened;
  host.style.display = "none";
  await viewer.load("cubes", cubes(THREE_CUBES));
  const shown = vi.fn<() => void>();
  void viewer.show("cubes", FRONT_CAMERA).then(shown);
  expect(await viewer.capture()).toBeNull();
  expect(shown).not.toHaveBeenCalled();
  host.style.display = "block";
  await until(() => expect(shown).toHaveBeenCalled());
  expect(hueAt(viewer, 200, 150)).toBe("red");
});

it("draws the camera asked for before a later command moves it", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("green", cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]));
  viewer.suspend();
  const shown = viewer.show("green", FRONT_CAMERA);
  viewer.setView("top");
  // The canvas still has the first model, which is not what would be captured.
  expect(await viewer.capture()).toBeNull();
  const drawn: Array<number> = [];
  viewer.onViewChange(() => drawn.push(viewer.project([0, 0, 0.005])!.y));
  viewer.resume();
  await shown;
  // The top of the cube, seen from the front.
  expect(drawn[0]).toBeCloseTo(
    150 - (0.005 * PIXELS_PER_METER * FRONT_CAMERA.distance) / (FRONT_CAMERA.distance + 0.005),
    0,
  );
  await until(() =>
    expect(viewer.project([0, 0, 0])!.y).toBeCloseTo(viewer.project([0, 0, 0.005])!.y, 1),
  );
});

it("keeps what it is told while the canvas is hidden or has no height", async () => {
  using opened = await openCubes();
  const { viewer, host } = opened;
  host.style.height = "0";
  await until(async () => expect(await viewer.capture()).toBeNull());
  const shown = vi.fn<() => void>();
  void viewer.show("cubes", null).then(shown);
  viewer.select(["near", "beside", "behind"]);
  expect(await viewer.capture()).toBeNull();
  expect(shown).not.toHaveBeenCalled();
  // Narrower than any fit made before the canvas had a shape would allow.
  host.style.cssText += ";width:120px;height:300px";
  await until(() => expect(shown).toHaveBeenCalled());
  for (const { at } of THREE_CUBES) {
    const { x, y } = viewer.project(at)!;
    expect(x > 0 && x < 120 && y > 0 && y < 300).toBe(true);
  }
  const { image } = (await viewer.capture())!;
  expect(
    changed(
      pixels(viewer.canvas, image.width, image.height),
      pixels(image, image.width, image.height),
    ),
  ).toBeGreaterThan(SAME_PICTURE);
});

it("shows the front of a long model seen end on", async () => {
  using opened = await openCubes([
    { id: "front", at: [0, 0, 0], color: RED },
    { id: "back", at: [0, 1, 0], color: GREEN },
  ]);
  const { viewer } = opened;
  viewer.setView("front");
  await until(async () => expect(await viewer.capture()).not.toBeNull());
  expect(hueAt(viewer, 200, 150)).toBe("red");
});

it("draws only a soft black shadow around the model, and nothing else", async () => {
  // A plate of 13 by 9 cubes, seen from the default view.
  const plate = Array.from({ length: 117 }, (_, i) => ({
    id: `cube${i}`,
    at: [(i % 13) * 0.01, Math.floor(i / 13) * 0.01, 0] as const,
    color: RED,
  }));
  using opened = await openCubes(plate);
  const { viewer } = opened;
  await viewer.show("cubes", null);
  const { width, height } = viewer.canvas;
  const data = pixels(viewer.canvas, width, height);
  const spots = Array.from({ length: width * height }, (_, i) => data.slice(i * 4, i * 4 + 4));
  for (const corner of [0, width - 1, (height - 1) * width, height * width - 1])
    expect([...spots[corner]!]).toEqual([0, 0, 0, 0]);
  // Where the shadow fades out, no noise may lighten a dark panel.
  const faint = spots.filter(([, , , alpha]) => alpha! > 0 && alpha! < 20);
  expect(faint.length).toBeGreaterThan(100);
  expect(faint.every(([red, green, blue]) => Math.max(red!, green!, blue!) === 0)).toBe(true);
  // From the bottom of the picture up to the front of the plate.
  const column = Array.from(
    { length: height },
    (_, y) => spots[(height - 1 - y) * width + width / 2]!,
  );
  const front = column.slice(
    0,
    column.findIndex(([red]) => red! > 60),
  );
  const shadow = front.map(([, , , alpha]) => alpha!).filter((alpha) => alpha > 0 && alpha < 80);
  expect(shadow.length).toBeGreaterThan(3);
  expect(Math.max(...shadow)).toBeGreaterThan(20);
});

it("draws whole lines on the edges in sight", async () => {
  const [cube] = THREE_CUBES as [TestPart];
  using opened = await openCubes([cube]);
  const { viewer } = opened;
  for (const turn of [0.35, 0.8, 1.2])
    for (const elevation of [0.3, 0.7]) {
      const azimuth = FRONT_CAMERA.azimuth + turn;
      await viewer.show("cubes", { target: cube.at, azimuth, elevation, distance: 0.06 });
      const { width, height } = viewer.canvas;
      const data = pixels(viewer.canvas, width, height);
      const ratio = width / 400;
      const isDark = (x: number, y: number) =>
        [-1, 0, 1].some((down) =>
          [-1, 0, 1].some((right) => {
            const row = Math.floor(y * ratio) + down;
            const at = (row * width + Math.floor(x * ratio) + right) * 4;
            return data[at + 3]! > 100 && data[at]! < 110;
          }),
        );
      // Around the top, beside the brightest faces.
      for (const [from, to] of [
        [4, 5],
        [5, 7],
        [1, 5],
      ] as const) {
        const spots = Array.from({ length: 60 }, (_, i) => {
          const at = (axis: 0 | 1 | 2) => {
            const [start, end] = [CORNERS[from]![axis], CORNERS[to]![axis]];
            return (start + ((end - start) * (i + 2)) / 64 - 0.5) * 0.01;
          };
          return viewer.project([at(0), at(1), at(2)])!;
        });
        expect(spots.filter(({ x, y }) => isDark(x, y)).length).toBeGreaterThan(55);
      }
    }
});

it("outlines a black part, which a dark panel would swallow, and no other", async () => {
  /** How many pixels at the border of a cube are light gray, as only the outline is there. */
  const outlined = async (color: CadColor, camera: CadCamera) => {
    using opened = await openCubes([{ ...THREE_CUBES[0]!, color }]);
    const { viewer } = opened;
    await viewer.show("cubes", camera);
    const { width, height } = viewer.canvas;
    const data = pixels(viewer.canvas, width, height);
    return Array.from({ length: width * height }, (_, i) => data.slice(i * 4, i * 4 + 4)).filter(
      ([red, green, blue, alpha]) =>
        alpha! < 250 &&
        Math.min(red!, green!, blue!) > 100 &&
        Math.max(red!, green!, blue!) - Math.min(red!, green!, blue!) < 40,
    ).length;
  };
  const fromBelow = { ...FRONT_CAMERA, azimuth: -1, elevation: -0.5 };
  expect(await outlined([18, 18, 20, 255], fromBelow)).toBeGreaterThan(100);
  // Poorly lit, and so small that there is little more of it than the lines on its edges.
  expect(await outlined([150, 0, 0, 255], fromBelow)).toBe(0);
  expect(await outlined(RED, { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance * 30 })).toBe(0);
});

it("switches to another version of a model without moving the view or going blank", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("rebuilt", cubes(THREE_CUBES.map((part) => ({ ...part, color: GREEN }))));
  expect(viewer.camera()).toEqual(FRONT_CAMERA);
  // Moves the first cube off the middle, to where nothing was.
  viewer.setExplode(0.3);
  await until(() => expect(hueAt(viewer, 165, 150)).toBe("red"));

  const shown = vi.fn<() => void>();
  const hues = new Set<ReturnType<typeof hueAt>>();
  void viewer.show("rebuilt", "current").then(shown);
  await until(() => {
    hues.add(hueAt(viewer, 165, 150));
    expect(shown).toHaveBeenCalled();
  });
  expect(hueAt(viewer, 165, 150)).toBe("green");
  expect(hues).not.toContain(null);
  // Assembled, the first cube would be here.
  expect(hueAt(viewer, 200, 150)).toBeNull();
  expect(viewer.camera()).toEqual(FRONT_CAMERA);
});

/** Two cubes, each so far from the middle, and along Y too if they are `aslant`. */
const pair = (away: number, aslant = false): ReadonlyArray<TestPart> => [
  { id: "one", at: [-away, aslant ? away : 0, 0], color: RED },
  { id: "other", at: [away, aslant ? -away : 0, 0], color: GREEN },
];
/** Whether the middles of the cubes are in the picture. */
const isInPicture = (viewer: CadViewer, parts: ReadonlyArray<TestPart>) =>
  parts.every(({ at }) => {
    const { x, y } = viewer.project(at)!;
    return x > 0 && x < 400 && y > 0 && y < 300;
  });
/** The camera once nothing is on its way any more. */
const restingCamera = (viewer: CadViewer) =>
  until(async () => {
    const view = await viewer.capture();
    expect(view).not.toBeNull();
    return view!.camera;
  });
/** Three versions of a part, of which only the small one fits `FRONT_CAMERA`. */
async function openPair() {
  const opening = await openCubes(pair(0.01));
  await opening.viewer.load("large", cubes(pair(0.05)));
  await opening.viewer.load("huge", cubes(pair(0.2)));
  return opening;
}

// The first frame can need a wider view. A close correction must not fit again,
// even when the estimate is tight. Only the final picture accepts clicks.
it("fits a growing estimate once, keeps its camera for the correction and picks only the real part", async () => {
  using opened = await openPair();
  const { viewer, picks } = opened;
  await viewer.load("near", cubes(pair(0.0508)));
  await viewer.show("large", "in-view", false, false, true);
  const fitted = viewer.camera()!;
  expect(fitted.distance).toBeGreaterThan(FRONT_CAMERA.distance);
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
  const at = viewer.project(pair(0.05)[0]!.at)!;
  await click(viewer, at.x, at.y);
  expect(await viewer.capture()).toBeNull();
  expect(picks.select).not.toHaveBeenCalled();
  await viewer.show("near", "rebuilt");
  expect(viewer.camera()).toEqual(fitted);
  await click(viewer, at.x, at.y);
  await until(() =>
    expect(picks.select).toHaveBeenCalledWith(expect.objectContaining({ partId: "one" })),
  );
  // A 110 mm estimate just fits, while a correction to 111.6 mm crosses the edge.
  const tight = { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance * (110.5 / ((50 * 4) / 3)) };
  await viewer.show("large", tight, false, false, true);
  await viewer.show("near", "rebuilt");
  expect(viewer.camera()).toEqual(tight);
  await viewer.show("huge", "in-view", false, false, true);
  expect(isInPicture(viewer, pair(0.2))).toBe(true);
});

it("keeps the estimate fit after eviction and still fits substantial growth", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  const tight = { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance * (110.5 / ((50 * 4) / 3)) };
  await viewer.load("near", cubes(pair(0.0508)));
  await viewer.show("large", tight, false, false, true);
  viewer.release("large", "keep-picture");
  await viewer.show("near", "rebuilt");
  expect(viewer.camera()).toEqual(tight);
  await viewer.load("again", cubes(pair(0.05)));
  await viewer.show("again", tight, false, false, true);
  viewer.release("again", "keep-picture");
  await viewer.show("huge", "rebuilt");
  expect(viewer.camera()!.distance).toBeGreaterThan(tight.distance);
  expect(isInPicture(viewer, pair(0.2))).toBe(true);
});

it("cannot outline an estimate while its replacement has yet to draw", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  const outline = [
    { x: 0, y: 0 },
    { x: 400, y: 0 },
    { x: 400, y: 300 },
    { x: 0, y: 300 },
  ];
  await viewer.show("large", "in-view", false, false, true);
  viewer.suspend();
  const real = viewer.show("huge", "rebuilt");
  const picks = await viewer.pickInside(outline);
  const spots = await viewer.spotsInside(outline);
  viewer.resume();
  await real;
  expect(picks).toEqual([]);
  expect(spots).toEqual([]);
  expect(isInPicture(viewer, pair(0.2))).toBe(true);
  expect(await viewer.pickInside(outline)).not.toHaveLength(0);
});

// A part that outgrows the view. The failures (V1 to V24) are in the lane's list.
it("V1 V3 fits a part that has outgrown the view from the same side, and no smaller one", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await viewer.show("large", "in-view");
  const fitted = await restingCamera(viewer);
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
  expect(fitted.azimuth).toBe(FRONT_CAMERA.azimuth);
  expect(fitted.elevation).toBe(FRONT_CAMERA.elevation);
  await viewer.show("cubes", "in-view");
  expect(await restingCamera(viewer)).toEqual(fitted);
  await viewer.show("large", "in-view");
  expect(await restingCamera(viewer)).toEqual(fitted);
});

it("fits a draft against the last whole assembly, respecting a close-up of that assembly", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  // The first pieces fit. The full assembly no longer does. The user keeps this close-up.
  await viewer.show("large", "current");
  await viewer.show("huge", "assembly-draft");
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  // The smaller robot fits again. A tower that grows out of view follows it.
  await viewer.show("cubes", "current");
  await viewer.show("large", "assembly-draft");
  // Main can take over immediately, even evicting this drawing before another frame.
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
  const first = viewer.camera()!;
  expect(first.azimuth).toBe(FRONT_CAMERA.azimuth);
  expect(await restingCamera(viewer)).toEqual(first);
});

it("V2 stays with somebody who has moved closer", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  const close = { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance / 4 };
  await viewer.show("cubes", close);
  await viewer.show("large", "in-view");
  expect(await restingCamera(viewer)).toEqual(close);
});

it("V10 V11 keeps a chosen view even while it is moving", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  // From so far away that each of them is still in the picture when it comes.
  await viewer.show("cubes", { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance * 10 });
  viewer.setView("top");
  await viewer.show("large", "in-view");
  await viewer.show("huge", "in-view");
  const { elevation } = await restingCamera(viewer);
  expect(elevation).toBeCloseTo(Math.PI / 2, 6);
  expect(isInPicture(viewer, pair(0.2))).toBe(false);
});

/** The right button in the viewer, which the browser stops calling active once its menu was due. */
const rightButton = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number) => {
  const frame = window.frameElement?.getBoundingClientRect();
  return cdp().send("Input.dispatchMouseEvent", {
    type,
    x: (frame?.x ?? 0) + x,
    y: (frame?.y ?? 0) + 100,
    button: "right",
    buttons: type === "mouseReleased" ? 0 : 2,
    clickCount: 1,
  });
};

it("V4 V12 does not take the part from the hand that turns it, whichever button that uses", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await rightButton("mousePressed", 100);
  await rightButton("mouseMoved", 140);
  await until(() => expect(viewer.camera()!.azimuth).not.toBe(FRONT_CAMERA.azimuth));
  await viewer.show("large", "in-view");
  await rightButton("mouseMoved", 150);
  await rightButton("mouseReleased", 150);
  expect((await restingCamera(viewer)).distance).toBe(FRONT_CAMERA.distance);
});

it("V20 does not take it from a hand that starts to turn before the new version is drawn", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await rightButton("mousePressed", 100);
  viewer.suspend();
  const shown = viewer.show("large", "in-view");
  await rightButton("mouseMoved", 140);
  viewer.resume();
  await shown;
  await rightButton("mouseReleased", 140);
  expect((await restingCamera(viewer)).distance).toBe(FRONT_CAMERA.distance);
});

it("V24 leaves it alone when the hand lets go just before the decision", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await rightButton("mousePressed", 100);
  await rightButton("mouseMoved", 140);
  await until(() => expect(viewer.camera()!.azimuth).not.toBe(FRONT_CAMERA.azimuth));
  viewer.suspend();
  const shown = viewer.show("large", "in-view");
  await rightButton("mouseReleased", 140);
  viewer.resume();
  await shown;
  expect((await restingCamera(viewer)).distance).toBe(FRONT_CAMERA.distance);
});

it("V13 counts only the bodies, not an empty corner of the box around all of them", async () => {
  using opened = open();
  const { viewer } = opened;
  await viewer.load("near", cubes(pair(0.04, true)));
  await viewer.load("far", cubes(pair(0.125, true)));
  await viewer.show("near", null);
  const before = await restingCamera(viewer);
  // Both cubes are in the picture, and this corner of the box is not.
  expect(isInPicture(viewer, pair(0.04, true))).toBe(true);
  expect(isInPicture(viewer, [{ id: "corner", at: [0.045, 0.045, 0], color: RED }])).toBe(false);
  await viewer.show("far", "in-view");
  expect((await restingCamera(viewer)).distance).toBeGreaterThan(before.distance);
  expect(isInPicture(viewer, pair(0.125, true))).toBe(true);
});

it("V14 V15 V16 is not moved by a look at another version in between", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  // At a larger one, and back.
  await viewer.show("large", "current");
  await viewer.show("cubes", "in-view");
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  // Close to the large one, at a small one, and back.
  await viewer.show("large", FRONT_CAMERA);
  await viewer.show("cubes", "current");
  await viewer.show("large", "in-view");
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  // The part has grown meanwhile.
  await viewer.show("cubes", FRONT_CAMERA);
  await viewer.show("huge", "current");
  await viewer.show("large", "in-view");
  await restingCamera(viewer);
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
});

it("V17 V21 judges a version that comes while the canvas has no size once it has one", async () => {
  using opened = await openPair();
  const { viewer, host } = opened;
  await viewer.load("same", cubes(pair(0.011)));
  const showHidden = async (modelId: string) => {
    host.style.height = "0";
    await until(async () => expect(await viewer.capture()).toBeNull());
    const shown = viewer.show(modelId, "in-view");
    host.style.height = "300px";
    await shown;
    return restingCamera(viewer);
  };
  expect(await showHidden("same")).toEqual(FRONT_CAMERA);
  await showHidden("large");
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
});

it.each(["in-view", "current"] as const)(
  "V19 forgets a larger version that was replaced before it was drawn, by one shown with %s",
  async (camera) => {
    using opened = await openPair();
    const { viewer } = opened;
    viewer.suspend();
    viewer.show("large", "in-view").catch(() => {});
    const shown = viewer.show("cubes", camera);
    viewer.resume();
    await shown;
    expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  },
);

it("V22 still knows what was there before a look when the next version never came", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await viewer.load("gone", cubes(pair(0.02)));
  await viewer.show("huge", "current");
  viewer.suspend();
  viewer.show("gone", "in-view").catch(() => {});
  viewer.release("gone");
  viewer.resume();
  await viewer.show("large", "in-view");
  await restingCamera(viewer);
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
});

// Measure the composited page. Reading canvas pixels alone misses stretching by CSS.
async function redCube(host: HTMLElement, name: string) {
  const frame = window.frameElement!.getBoundingClientRect();
  const { data: base64 } = await cdp().send("Page.captureScreenshot", {
    clip: { x: frame.x, y: frame.y, width: host.clientWidth, height: host.clientHeight, scale: 1 },
  });
  await commands.writeFile(`./__screenshots__/resize/${name}.png`, base64, "base64");
  const image = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${base64}`)).blob(),
  );
  const { width, height } = image;
  const data = pixels(image, width, height);
  image.close();
  let left = width,
    right = 0,
    top = height,
    bottom = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i]! - data[i + 1]! < 60) continue;
    const x = (i / 4) % width;
    const y = Math.floor(i / 4 / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  return { width: right - left + 1, height: bottom - top + 1, offset: left + right + 1 - width };
}

it.each([1, 1.25, 1.5])(
  "keeps the last frame square during a slow resize at %sx",
  async (scale) => {
    const client = cdp();
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 900,
      height: 600,
      deviceScaleFactor: scale,
      mobile: false,
    });
    try {
      using opened = await openCubes(THREE_CUBES.slice(0, 1));
      const { host, viewer } = opened;
      expect(devicePixelRatio).toBe(scale);
      await until(() => expect(viewer.canvas.width).toBe(400 * scale));
      // A busy worker cannot read its next message until the current draw finishes.
      const waiting: Array<() => void> = [];
      const settled = vi.fn<() => void>();
      viewer.onCameraSettled(settled);
      const captures = [];
      const post = Worker.prototype.postMessage;
      const held = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
        this: Worker,
        ...args
      ) {
        waiting.push(() => Reflect.apply(post, this, args));
      });

      const check = async (name: string) => {
        const cube = await redCube(host, `${scale}-${name}`);
        expect.soft(Math.abs(cube.width - cube.height), name).toBeLessThanOrEqual(2);
        expect.soft(Math.abs(cube.height - 60 * scale), name).toBeLessThanOrEqual(3);
        expect.soft(Math.abs(cube.offset), name).toBeLessThanOrEqual(3);
      };
      try {
        for (const width of [420, 440, 460, 480, 455, 430, 405, 380, 355, 330, 305, 280]) {
          host.style.width = `${width}px`;
          await check(String(width));
          // Under load the store can think a resize has settled between two steps.
          viewer.followSize();
          captures.push(viewer.capture());
        }
      } finally {
        held.mockRestore();
      }
      const pickCenter = async () => {
        opened.picks.select.mockClear();
        const frame = window.frameElement!.getBoundingClientRect();
        for (const type of ["mousePressed", "mouseReleased"] as const) {
          await client.send("Input.dispatchMouseEvent", {
            type,
            x: frame.x + 140,
            y: frame.y + 150,
            button: "left",
            clickCount: 1,
          });
        }
        await until(() => expect(opened.picks.select).toHaveBeenCalled());
        expect.soft(opened.picks.select.mock.lastCall![0]?.partId).toBe("near");
      };
      const area = boxAround(130, 140, 20, 20);
      expect.soft(viewer.project(FRONT_CAMERA.target)?.x).toBeCloseTo(140);
      expect.soft((await viewer.pickInside(area))[0]?.partId).toBe("near");
      expect.soft((await viewer.spotsInside(area))[0]?.partId).toBe("near");
      await pickCenter();
      viewer.select([]);
      await userEvent.unhover(viewer.canvas);
      expect.soft(waiting.length).toBe(1);
      const frames: number[] = [];
      viewer.onViewChange(() => frames.push(viewer.project(FRONT_CAMERA.target)!.x * 2));
      for (const deliver of waiting) deliver();
      // The worker can report its draw before the browser updates the placeholder canvas.
      await until(() => {
        expect(frames.at(-1)).toBeCloseTo(280);
        expect(viewer.canvas.width).toBe(280 * scale);
      });
      expect(frames).toHaveLength(1);
      expect(settled).toHaveBeenCalledTimes(1);
      expect((await Promise.all(captures)).every((capture) => capture === null)).toBe(true);
      expect(viewer.camera()).toEqual(FRONT_CAMERA);
      await check("final");
      await pickCenter();
    } finally {
      await client.send("Emulation.clearDeviceMetricsOverride");
    }
  },
);

function holdDraw(to: number) {
  const delayed = Promise.withResolvers<() => void>();
  const post = Worker.prototype.postMessage;
  const start = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (
    this: Worker,
    ...args
  ) {
    // The compositor can get the resized surface before the page hears from the worker.
    this.addEventListener("message", function hold(event: MessageEvent<CadViewerReply>) {
      if (event.data.type !== "drawn" || event.data.width !== to) return;
      event.stopImmediatePropagation();
      this.removeEventListener("message", hold);
      delayed.resolve(() => this.dispatchEvent(new MessageEvent("message", { data: event.data })));
    });
    return Reflect.apply(post, this, args);
  });
  return { promise: delayed.promise, [Symbol.dispose]: () => start.mockRestore() };
}

// Surface widths on the three stretched frames of the desktop drag, and their predecessors.
it.each([
  [893, 955],
  [812, 730],
  [831, 881],
])(
  "keeps the last bitmap at native size from %i to %i across both orders of resize and delivery",
  async (from, to) => {
    await page.viewport(1100, 680);
    using delayed = holdDraw(to);
    using opened = open();
    const { host, viewer } = opened;
    host.style.width = from + "px";
    await viewer.load("cube", cubes(THREE_CUBES.slice(0, 1)));
    await viewer.show("cube", FRONT_CAMERA);
    await until(() => expect(viewer.canvas.width).toBe(from * devicePixelRatio));
    const check = async (name: string, width: number) => {
      const cube = await redCube(host, from + "-" + name);
      const visible = host.querySelector<HTMLCanvasElement>("canvas[data-resize]") ?? viewer.canvas;
      expect.soft(visible.width, name).toBe(width * devicePixelRatio);
      expect.soft(Math.abs(cube.width - cube.height), name).toBeLessThanOrEqual(2);
      expect.soft(Math.abs(cube.height - 60 * devicePixelRatio), name).toBeLessThanOrEqual(3);
      expect.soft(Math.abs(cube.offset), name).toBeLessThanOrEqual(3);
    };
    host.style.width = to + "px";
    const deliver = await delayed.promise;
    await until(() => expect(viewer.canvas.width).toBe(to * devicePixelRatio));
    await check("before-delivery", from);
    deliver();
    await until(() => expect(host.querySelector("[data-resize]")).toBeNull());
    await check("after-delivery", to);
    // On the way back, let the worker report before the placeholder exposes its new width.
    const resized = Promise.withResolvers<void>();
    const stop = viewer.onViewChange(() => {
      if (host.querySelector("[data-resize]")) resized.resolve();
    });
    using width = vi.spyOn(viewer.canvas, "width", "get").mockReturnValue(to * devicePixelRatio);
    host.style.width = from + "px";
    await resized.promise;
    stop();
    await check("before-surface", to);
    width.mockRestore();
    await until(() => {
      expect(viewer.canvas.width).toBe(from * devicePixelRatio);
      expect(host.querySelector("[data-resize]")).toBeNull();
    });
    await check("after-surface", from);
  },
);

it("picks the visible copy while the worker has already restored a wider view", async () => {
  using delayed = holdDraw(420);
  using opened = await openCubes(pair(0.025));
  const { host, viewer, picks } = opened;
  await narrow(opened, 120);
  const left = viewer.project([-0.025, 0, 0])!;
  const narrowView = viewer.camera()!;
  host.style.width = "420px";
  const deliver = await delayed.promise;
  await until(() => expect(viewer.canvas.width).toBe(420 * devicePixelRatio));
  const x = left.x + 150;
  await click(viewer, x, left.y);
  await until(() => expect(picks.select).toHaveBeenCalled());
  expect.soft(picks.select.mock.lastCall![0]?.partId).toBe("one");
  const area = boxAround(x - 5, left.y - 5, 10, 10);
  expect.soft((await viewer.pickInside(area))[0]?.partId).toBe("one");
  using width = vi.spyOn(viewer.canvas, "width", "get").mockReturnValue(120 * devicePixelRatio);
  deliver();
  expect(viewer.camera()).toEqual(narrowView);
  expect(viewer.project([-0.025, 0, 0])!.x).toBeCloseTo(x);
  const changes = vi.fn<() => void>();
  viewer.onViewChange(changes);
  width.mockRestore();
  await until(() => expect(host.querySelector("[data-resize]")).toBeNull());
  expect(changes).toHaveBeenCalled();
  expect(viewer.camera()!.distance).toBeLessThan(narrowView.distance);
  expect(viewer.project([-0.025, 0, 0])!.x).toBeLessThan(x);
});

it("does not apply a covered part to the model replacing it", async () => {
  using delayed = holdDraw(420);
  using opened = await openCubes(pair(0.01));
  const { host, viewer, picks } = opened;
  await viewer.load("single", cubes(THREE_CUBES.slice(0, 1)));
  const right = viewer.project([0.01, 0, 0])!;
  const previous = viewer.model();
  host.style.width = "420px";
  const shown = viewer.show("single", FRONT_CAMERA);
  const deliver = await delayed.promise;
  expect(host.querySelector("[data-resize]")).not.toBeNull();
  await click(viewer, right.x + 10, right.y);
  expect(await viewer.pickInside(boxAround(right.x + 5, right.y - 5, 10, 10))).toEqual([]);
  expect(picks.select).not.toHaveBeenCalled();
  using width = vi.spyOn(viewer.canvas, "width", "get").mockReturnValue(400 * devicePixelRatio);
  deliver();
  expect(host.querySelector("[data-resize]")).not.toBeNull();
  expect(viewer.model()).toBe(previous);
  viewer.release("cubes", "keep-picture");
  await click(viewer, 210, 150);
  expect(await viewer.pickInside(boxAround(205, 145, 10, 10))).toEqual([]);
  expect(picks.select).not.toHaveBeenCalled();
  width.mockRestore();
  await shown;
  expect(viewer.model()).not.toBe(previous);
  await until(() => expect(host.querySelector("[data-resize]")).toBeNull());
  await click(viewer, 210, 150);
  await until(() => expect(picks.select.mock.lastCall?.[0]?.partId).toBe("near"));
});

it("returns to the live canvas after resizing during an orbit", async () => {
  using opened = await openCubes(THREE_CUBES.slice(0, 1));
  const { host, viewer } = opened;
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  const client = cdp();
  const frame = window.frameElement!.getBoundingClientRect();
  const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number) =>
    client.send("Input.dispatchMouseEvent", {
      type,
      x: frame.x + x,
      y: frame.y + 150,
      button: "right",
      buttons: type === "mouseReleased" ? 0 : 2,
      clickCount: 1,
    });
  await mouse("mousePressed", 200);
  await mouse("mouseMoved", 220);
  host.style.width = "340px";
  await mouse("mouseMoved", 245);
  await mouse("mouseReleased", 245);
  await until(() => {
    expect(settled).toHaveBeenCalled();
    expect(viewer.canvas.width).toBe(340 * devicePixelRatio);
    expect(viewer.canvas.style.opacity).toBe("");
    expect(host.querySelector("[data-resize]")).toBeNull();
  });
  expect(viewer.camera()!.azimuth).toBeCloseTo(FRONT_CAMERA.azimuth - 45 * 0.007);
  const turned = await redCube(host, "turned");
  expect(turned.width).toBeGreaterThan(turned.height);
  expect(turned.height).toBeGreaterThan(55 * devicePixelRatio);
  expect((await viewer.pickInside(boxAround(160, 140, 20, 20)))[0]?.partId).toBe("near");
});

// A panel that is made narrower. The failures (W1 to W13) are in the lane's list.
const narrow = async (opened: ReturnType<typeof open>, width: number) => {
  const drawn = vi.fn<() => void>();
  opened.viewer.onViewChange(drawn);
  opened.host.style.width = `${width}px`;
  await until(() => {
    expect(drawn).toHaveBeenCalled();
    expect(opened.viewer.canvas.width).toBe(Math.round(width * devicePixelRatio));
    expect(opened.host.querySelector("[data-resize]")).toBeNull();
  });
};
/** Whether the middles of the cubes are in a picture this wide. */
const isWithin = (viewer: CadViewer, width: number, parts: ReadonlyArray<TestPart>) =>
  parts.every(({ at }) => {
    const { x } = viewer.project(at)!;
    return x > 0 && x < width;
  });

it("fits the last assembly draft against the last drawn robot when requests overlap", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  viewer.suspend();
  viewer.show("large", "assembly-draft").catch(() => {});
  const shown = viewer.show("huge", "assembly-draft");
  viewer.resume();
  await shown;
  expect(isInPicture(viewer, pair(0.2))).toBe(true);
});

// Let the worker receive the size but prevent the corresponding frame until resume.
async function resizeWhileSuspended({ viewer, host }: ReturnType<typeof open>, width: number) {
  viewer.suspend();
  using post = vi.spyOn(Worker.prototype, "postMessage");
  host.style.width = `${width}px`;
  await until(() =>
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "resize", width: width * devicePixelRatio }),
      [],
    ),
  );
}

it("keeps the drawn camera if a panel goes wider and back before redraw", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await narrow(opened, 80);
  const narrowCamera = viewer.camera();
  await resizeWhileSuspended(opened, 400);
  await resizeWhileSuspended(opened, 80);
  viewer.resume();
  expect(await restingCamera(viewer)).toEqual(narrowCamera);
});

it("picks an off-center cube on the last picture before the new fit draws", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer, picks } = opened;
  await narrow(opened, 120);
  const left = viewer.project([-0.025, 0, 0])!.x;
  await resizeWhileSuspended(opened, 400);
  await click(viewer, left + 140, 150);
  await until(() => expect(picks.select).toHaveBeenCalled());
  expect(picks.select.mock.lastCall![0]?.partId).toBe("one");
});

it("fits a larger revision when the panel widens before its next frame", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await narrow(opened, 80);
  await resizeWhileSuspended(opened, 400);
  const shown = viewer.show("large", "in-view");
  viewer.resume();
  await shown;
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
});

it("restores the original fit if a revision arrives as the panel widens", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer } = opened;
  await viewer.show("cubes", null);
  const original = viewer.camera();
  await viewer.load("equal", cubes(pair(0.025)));
  await narrow(opened, 120);
  await resizeWhileSuspended(opened, 400);
  const shown = viewer.show("equal", "in-view");
  viewer.resume();
  await shown;
  expect(viewer.camera()).toEqual(original);
});

it("resolves an outline against the picture drawn while the request was in flight", async () => {
  using opened = await openCubes(THREE_CUBES.slice(0, 1));
  const { viewer } = opened;
  await resizeWhileSuspended(opened, 280);
  const deliver: Array<() => void> = [];
  const post = Worker.prototype.postMessage;
  const area = boxAround(130, 140, 20, 20);
  const held = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    ...args
  ) {
    deliver.push(() => Reflect.apply(post, this, args));
  });
  const result = Promise.all([viewer.pickInside(area), viewer.spotsInside(area)]);
  held.mockRestore();
  const drawn = vi.fn<() => void>();
  viewer.onViewChange(drawn);
  viewer.resume();
  await until(() => expect(drawn).toHaveBeenCalled());
  for (const send of deliver) send();
  for (const hits of await result) expect(hits[0]?.partId).toBe("near");
});

it("keeps a cropped comparison when resizing an already narrow panel", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await narrow(opened, 80);
  const before = viewer.camera();
  await viewer.show("huge", "current");
  await narrow(opened, 81);
  expect(viewer.camera()).toEqual(before);
});

it("defers a resize still until the dispatched size has been drawn", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await resizeWhileSuspended(opened, 280);
  viewer.followSize();
  expect(await viewer.capture()).toBeNull();
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  viewer.resume();
  await until(() => expect(settled).toHaveBeenCalledTimes(1));
  expect((await viewer.capture())?.image.width).toBe(280 * devicePixelRatio);
});

it("W1 W3 W4 fits an untouched view on the first narrower frame and restores it on widening", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer } = opened;
  await viewer.show("cubes", null);
  const original = viewer.camera();
  await narrow(opened, 160);
  const fitted = viewer.camera()!;
  expect(fitted.distance).toBeGreaterThan(original!.distance);
  expect(isWithin(viewer, 160, pair(0.025))).toBe(true);
  viewer.followSize();
  expect(await restingCamera(viewer)).toEqual(fitted);
  await narrow(opened, 120);
  expect(viewer.camera()!.distance).toBeGreaterThan(fitted.distance);
  expect(isWithin(viewer, 120, pair(0.025))).toBe(true);
  await narrow(opened, 160);
  expect(viewer.camera()).toEqual(fitted);
  await narrow(opened, 400);
  expect(viewer.camera()).toEqual(original);
  await narrow(opened, 640);
  expect(viewer.camera()).toEqual(original);
});

it("leaves a chosen view alone during a resize and a model change", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  viewer.setView("front");
  const chosen = await restingCamera(viewer);
  await narrow(opened, 130);
  viewer.followSize();
  expect(await restingCamera(viewer)).toEqual(chosen);
  await viewer.show("large", "in-view");
  expect(await restingCamera(viewer)).toEqual(chosen);
  await viewer.show("huge", "assembly-draft");
  expect(await restingCamera(viewer)).toEqual(chosen);
  // The saved view also survives returning to a thread whose model changed.
  await viewer.show("cubes", null);
  await viewer.show("huge", chosen, true);
  expect(await restingCamera(viewer)).toEqual(chosen);
});

it("frames a larger part on its first draw in an untouched view", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  await viewer.show("cubes", null);
  const frames: boolean[] = [];
  viewer.onViewChange(() => frames.push(isInPicture(viewer, pair(0.05))));
  await viewer.show("large", "in-view");
  expect(frames).toEqual([true]);
});

it("W2 W7 stays with somebody who has moved closer, or who is turning the part", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer } = opened;
  const close = { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance / 3 };
  await viewer.show("cubes", close);
  await narrow(opened, 200);
  viewer.followSize();
  expect(await restingCamera(viewer)).toEqual(close);

  await narrow(opened, 400);
  await viewer.show("cubes", FRONT_CAMERA);
  await rightButton("mousePressed", 50);
  await rightButton("mouseMoved", 90);
  await until(() => expect(viewer.camera()!.azimuth).not.toBe(FRONT_CAMERA.azimuth));
  await narrow(opened, 200);
  viewer.followSize();
  await rightButton("mouseReleased", 90);
  expect((await restingCamera(viewer)).distance).toBe(FRONT_CAMERA.distance);
});

it("W5 W6 judges no canvas without a size, and leaves a view alone that was brought here", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer, host } = opened;
  await viewer.load("other", cubes(pair(0.024)));
  host.style.width = "0";
  await until(async () => expect(await viewer.capture()).toBeNull());
  viewer.followSize();
  host.style.width = "400px";
  viewer.followSize();
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  // As another thread's part does that was left like this in a wider panel.
  host.style.width = "200px";
  await viewer.show("other", FRONT_CAMERA);
  viewer.followSize();
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
});

it("W9 keeps the selected view when resizing mid-turn", async () => {
  using opened = await openCubes(pair(0.05));
  const { viewer } = opened;
  // From so far away that it is in the picture at both sizes on the way there.
  await viewer.show("cubes", { ...FRONT_CAMERA, distance: FRONT_CAMERA.distance * 10 });
  viewer.setView("top");
  await narrow(opened, 200);
  viewer.followSize();
  expect((await restingCamera(viewer)).elevation).toBeCloseTo(Math.PI / 2, 6);
  expect(isWithin(viewer, 200, pair(0.05))).toBe(false);
});

it("W10 W12 fits a part that has grown while the canvas was made narrower", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer } = opened;
  await viewer.load("large", cubes(pair(0.05)));
  await narrow(opened, 200);
  await viewer.show("large", "in-view");
  viewer.followSize();
  await restingCamera(viewer);
  expect(isWithin(viewer, 200, pair(0.05))).toBe(true);
});

it("W14 leaves the view alone when an equal version comes while the canvas is being resized", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer } = opened;
  await viewer.load("equal", cubes(pair(0.025)));
  await narrow(opened, 200);
  const before = await restingCamera(viewer);
  await viewer.show("equal", "in-view");
  expect(await restingCamera(viewer)).toEqual(before);
});

it("W16 leaves a part alone that has grown and fits the wider canvas, until that is narrow again", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer } = opened;
  const before = await restingCamera(viewer);
  await viewer.load("larger", cubes(pair(0.033)));
  await narrow(opened, 800);
  await viewer.show("larger", "in-view");
  expect(await restingCamera(viewer)).toEqual(before);
  expect(isWithin(viewer, 800, pair(0.038))).toBe(true);
  await narrow(opened, 400);
  expect(isWithin(viewer, 400, pair(0.038))).toBe(true);
  viewer.followSize();
  expect((await restingCamera(viewer)).distance).toBeGreaterThan(before.distance);
  expect(isWithin(viewer, 400, pair(0.038))).toBe(true);
});

it.each(["a part that has grown", "somebody"])(
  "W17 fits again in a narrow canvas what %s had fitted into the wide one just before",
  async (who) => {
    using opened = await openCubes(pair(0.025));
    const { viewer } = opened;
    const grows = who !== "somebody";
    await viewer.load("huge", cubes(pair(0.075)));
    await narrow(opened, 800);
    if (grows) await viewer.show("huge", "in-view");
    else viewer.setView("fit");
    const wide = await restingCamera(viewer);
    const corners = pair(grows ? 0.08 : 0.03);
    expect(isWithin(viewer, 800, corners)).toBe(true);
    await narrow(opened, 400);
    expect(isWithin(viewer, 400, corners)).toBe(true);
    viewer.followSize();
    expect((await restingCamera(viewer)).distance).toBeGreaterThan(wide.distance);
    expect(isWithin(viewer, 400, corners)).toBe(true);
  },
);

// oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- gives the worker time to draw at the last size. That it does not has no event to wait for
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
it.each([
  ["a view that was left there", 200, pair(0.025), pair(0.024), FRONT_CAMERA, false],
  [
    "a part that has changed and is all in view there",
    800,
    pair(0.025),
    pair(0.05),
    FRONT_CAMERA,
    true,
  ],
] as const)(
  "W18 W20 leaves %s as it is in the panel of another thread, however late its size is known",
  async (_, width, before, brought, camera, wasInView) => {
    let news: Array<() => void> | null = null;
    const Shipped = ResizeObserver;
    using _observer = stubGlobal(
      "ResizeObserver",
      class extends Shipped {
        constructor(report: ResizeObserverCallback) {
          super((entries, observer) => {
            if (news === null) report(entries, observer);
            else news.push(() => report(entries, observer));
          });
        }
      },
    );
    using opened = await openCubes(before);
    const { viewer, host } = opened;
    await viewer.load("other", cubes(brought));
    news = [];
    host.style.width = `${width}px`;
    const shown = viewer.show("other", camera, wasInView);
    await until(() => expect(news).not.toHaveLength(0));
    for (let frames = 0; frames < 10; frames += 1) await nextFrame();
    const late = news;
    news = null;
    for (const report of late) report();
    await shown;
    viewer.followSize();
    expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  },
);

it("W21 shows a part although the canvas got its last size back before anybody was told", async () => {
  using opened = await openCubes(pair(0.025));
  const { viewer, host } = opened;
  await viewer.load("other", cubes(pair(0.024)));
  host.style.width = "200px";
  const shown = viewer.show("other", FRONT_CAMERA);
  host.style.width = "400px";
  await shown;
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
  expect(isWithin(viewer, 400, pair(0.024))).toBe(true);
});

it("W13 leaves a zoom alone that came after the new size", async () => {
  using opened = await openCubes(pair(0.01));
  const { viewer } = opened;
  await narrow(opened, 200);
  // So close that it would still have fitted the width before, and does not fit this one.
  expect(isWithin(viewer, 200, pair(0.015))).toBe(true);
  viewer.canvas.dispatchEvent(
    new WheelEvent("wheel", { deltaY: -240, clientX: 100, clientY: 150, cancelable: true }),
  );
  await until(() => expect(viewer.camera()!.distance).toBeLessThan(FRONT_CAMERA.distance * 0.9));
  const closer = await restingCamera(viewer);
  viewer.followSize();
  expect(await restingCamera(viewer)).toEqual(closer);
  await narrow(opened, 400);
  expect(isWithin(viewer, 400, pair(0.015))).toBe(true);
  await narrow(opened, 120);
  expect(await restingCamera(viewer)).toEqual(closer);
});

// A part that grew while its thread was closed. The failures (G1 to G13) are in the lane's list.
it("G1 G4 G6 opens a part that has grown since fitted, from its first picture on", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  const seen = new Set<CadCamera>();
  viewer.onViewChange(() => seen.add(viewer.camera()!));
  await viewer.show("large", FRONT_CAMERA, true);
  const fitted = await restingCamera(viewer);
  expect([...seen]).toEqual([fitted]);
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
  expect(fitted.azimuth).toBe(FRONT_CAMERA.azimuth);
  expect(fitted.elevation).toBe(FRONT_CAMERA.elevation);
  // From there the small one is in view too, and stays as it is.
  await viewer.show("cubes", fitted, true);
  expect(await restingCamera(viewer)).toEqual(fitted);
  await viewer.show("large", FRONT_CAMERA);
  expect(await restingCamera(viewer)).toEqual(FRONT_CAMERA);
});

it("G10 waits for the canvas to have a size before it judges a part that has grown since", async () => {
  using opened = await openPair();
  const { viewer, host } = opened;
  host.style.height = "0";
  await until(async () => expect(await viewer.capture()).toBeNull());
  const shown = viewer.show("large", FRONT_CAMERA, true);
  host.style.height = "300px";
  await shown;
  await restingCamera(viewer);
  expect(isInPicture(viewer, pair(0.05))).toBe(true);
});

it("G3 G11 says of a picture whether all of the model is in it, as the file has it", async () => {
  using opened = await openPair();
  const { viewer } = opened;
  const isWhole = async () => {
    await restingCamera(viewer);
    return (await viewer.capture())!.isWhole;
  };
  expect(await isWhole()).toBe(true);
  // Neither is in the picture that is taken.
  viewer.setSection({ normal: [1, 0, 0], offset: 0 });
  viewer.setPlaces(new Map([["other", [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.3, 0, 0, 1]]]));
  await until(() => expect(viewer.model()!.max[0]).toBeCloseTo(0.305, 6));
  expect(await isWhole()).toBe(true);
  await viewer.show("large", FRONT_CAMERA);
  expect(await isWhole()).toBe(false);
});

it("carries a movement on into the other version", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("rebuilt", cubes(THREE_CUBES));
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  viewer.setView("top");
  await viewer.show("rebuilt", "current");
  await until(() => expect(settled).toHaveBeenCalled());
  expect(viewer.camera()!.elevation).toBeCloseTo(Math.PI / 2, 6);
});

it("draws the camera asked for while hidden, then goes to the view asked for after it", async () => {
  using opened = await openCubes();
  const { viewer, host } = opened;
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  host.style.height = "0";
  await until(async () => expect(await viewer.capture()).toBeNull());
  const { distance } = FRONT_CAMERA;
  const shown = viewer.show("cubes", FRONT_CAMERA);
  viewer.setView("bottom");
  viewer.setView("top");
  const drawn: Array<number> = [];
  viewer.onViewChange(() => drawn.push(viewer.camera()!.distance));
  host.style.height = "300px";
  await shown;
  expect(drawn[0]).toBe(distance);
  await until(() => expect(settled).toHaveBeenCalled());
  expect(viewer.camera()!.elevation).toBeCloseTo(Math.PI / 2, 6);
});

// Large consecutive assemblies cannot always coexist. Freeing the first must
// leave its pixels, but no active picks, until the replacement actually draws.
it.each([false, true])(
  "selects the same occurrence on the first frame after eviction %s",
  async (evict) => {
    using opened = await openCubes();
    const { viewer } = opened;
    viewer.select(["near"]);
    await until(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
    if (evict) viewer.release("cubes", "keep-picture");
    await viewer.load("next", cubes([...THREE_CUBES].reverse()));
    await viewer.show("next", evict ? FRONT_CAMERA : "current", false, true);
    expect(hueAt(viewer, 200, 150)).toBe("blue");
    await viewer.load("other", cubes(THREE_CUBES));
    await viewer.show("other", FRONT_CAMERA);
    expect(hueAt(viewer, 200, 150)).toBe("red");
  },
);

it("keeps the last frame when making room for a replacement", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const { canvas } = viewer;
  const before = pixels(canvas, canvas.width, canvas.height);
  viewer.release("cubes", "keep-picture");
  await until(() => expect(viewer.camera()).toBeNull());
  expect(viewer.project([0, 0, 0])).toBeNull();
  await expect(viewer.show("cubes", null)).rejects.toMatchObject({ reason: "not-loaded" });
  await viewer.load("green", cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]));
  expect(changed(before, pixels(canvas, canvas.width, canvas.height))).toBeLessThan(SAME_PICTURE);
  viewer.suspend();
  const replacement = viewer.show("green", FRONT_CAMERA);
  await click(viewer, 210, 145);
  viewer.resume();
  await replacement;
  expect(opened.picks.select).not.toHaveBeenCalled();
  expect(hueAt(viewer, 200, 150)).toBe("green");
  await click(viewer, 210, 145);
  await until(() => expect(opened.picks.select).toHaveBeenCalledOnce());
});

it("keeps the picture when the model that would replace it is released", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const green = () => cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]);
  await viewer.load("green", green());
  viewer.suspend();
  const replaced = viewer.show("green", null).catch((cause: { reason: string }) => cause.reason);
  viewer.release("green");
  expect(await replaced).toBe("superseded");
  viewer.resume();
  expect((await viewer.capture())?.camera).toEqual(FRONT_CAMERA);
  expect(hueAt(viewer, 200, 150)).toBe("red");

  // The other way around, the picture goes and the one asked for still comes.
  await viewer.load("green", green());
  viewer.suspend();
  const shown = viewer.show("green", FRONT_CAMERA);
  viewer.release("cubes");
  await until(() => expect(viewer.camera()).toBeNull());
  viewer.resume();
  await shown;
  expect(hueAt(viewer, 200, 150)).toBe("green");
});

it("goes back to everything the first model had when its replacement is released", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const measured = vi.fn<(measurement: CadMeasurement | null) => void>();
  viewer.onMeasure(measured);
  await viewer.load("green", cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]));
  viewer.setMeasuring(true);
  viewer.suspend();
  viewer.setExplode(0.3);
  viewer.show("green", null).catch(() => {});
  viewer.release("green");
  viewer.resume();
  // Exploding was never drawn before the other model was asked for.
  await until(() => expect(hueAt(viewer, 165, 150)).toBe("red"));
  await click(viewer, 165, 150);
  await until(() => expect(measured.mock.lastCall?.[0]?.picks).toHaveLength(1));
});

it("finishes a movement that a model never drawn interrupted", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("green", cubes([{ id: "only", at: [0, 0, 0], color: GREEN }]));
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  viewer.setView("top");
  viewer.show("green", null).catch(() => {});
  viewer.release("green");
  await until(() => expect(settled).toHaveBeenCalled());
  expect(viewer.camera()!.elevation).toBeCloseTo(Math.PI / 2, 6);
});

it("carries on from the picture on screen, not from one never drawn", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("rebuilt", cubes(THREE_CUBES));
  await viewer.load("other", cubes(THREE_CUBES.slice(0, 1)));
  viewer.suspend();
  viewer.show("other", null).catch(() => {});
  const shown = viewer.show("rebuilt", "current");
  viewer.resume();
  await shown;
  expect(viewer.camera()).toEqual(FRONT_CAMERA);
});

it("picks the edge in sight of a thin part, not the one hidden behind it", async () => {
  // A plate of 21 by 21 cubes is 210 mm wide and 10 mm thick, less than its edges' reach from here.
  const plate = Array.from({ length: 441 }, (_, i) => ({
    id: `cube${i}`,
    at: [((i % 21) - 10) * 0.01, (Math.floor(i / 21) - 10) * 0.01, 0] as const,
    color: RED,
  }));
  using opened = await openCubes(plate);
  const { viewer, picks } = opened;
  await viewer.show("cubes", {
    target: [0, 0, 0],
    azimuth: -Math.PI / 2,
    elevation: Math.PI / 2,
    distance: 1.2,
  });
  // The left edge of the plate's top, picked from just inside it.
  const { x, y } = viewer.project([-0.105, 0.002, 0.005])!;
  for (const inside of [1, 2, 3, 4]) {
    picks.select.mockClear();
    await click(viewer, x + inside, y);
    await until(() => expect(picks.select).toHaveBeenCalled());
    expect(picks.select.mock.lastCall![0]!.point[2]).toBeCloseTo(0.005, 6);
  }
});

it("keeps a painted face's own color under a highlight", async () => {
  using opened = await openCubes([{ ...THREE_CUBES[0]!, paint: [{ face: FRONT!, color: GREEN }] }]);
  const { viewer } = opened;
  await userEvent.hover(viewer.canvas, { position: { x: 200, y: 150 } });
  await until(() => expect(opened.picks.hover).toHaveBeenCalled());
  await until(async () => expect(await viewer.capture()).not.toBeNull());
  expect(hueAt(viewer, 200, 150)).toBe("green");
});

it("says why a call failed instead of leaving it open", async () => {
  using opened = open();
  const { viewer } = opened;
  const file = cubes(THREE_CUBES);
  for (const bytes of [
    new ArrayBuffer(4),
    new ArrayBuffer(64),
    file.slice(0, 40),
    file.slice(0, -40),
  ])
    await expect(viewer.load("broken", bytes)).rejects.toMatchObject({ reason: "invalid-model" });
  // Only the upload notices that a mesh lacks its points, and nobody expected that.
  const odd = new Uint8Array(file.slice(0));
  const name = new TextDecoder("latin1").decode(odd).indexOf('"positions"');
  expect(name).toBeGreaterThan(0);
  odd[name + 1] = 113;
  await expect(viewer.load("broken", odd.buffer)).rejects.toMatchObject({ reason: "unexpected" });
  await expect(viewer.show("broken", null)).rejects.toMatchObject({ reason: "not-loaded" });
  const pending = viewer.load("cubes", file);
  viewer.dispose();
  await expect(pending).rejects.toMatchObject({ reason: "disposed" });
  await expect(viewer.capture()).rejects.toMatchObject({ reason: "disposed" });
});

it("blames the graphics only for what they did when it cannot start", async () => {
  // It arrives in the worker like a canvas, and nobody expected that it has no `getContext`.
  using _canvas = vi
    .spyOn(HTMLCanvasElement.prototype, "transferControlToOffscreen")
    .mockReturnValue(new MessageChannel().port1 as never);
  using opened = open();
  await expect(opened.viewer.load("cubes", cubes(THREE_CUBES))).rejects.toMatchObject({
    reason: "unexpected",
  });
});

it("draws at its size in a popped-out window while the main window draws nothing", async () => {
  using stack = new DisposableStack();
  // How an observer behaves whose window has nothing to draw.
  vi.stubGlobal("ResizeObserver", IdleObserver);
  stack.defer(() => vi.unstubAllGlobals());
  const { viewer } = stack.use(open());
  const child = window.open("about:blank", "", "popup")!;
  stack.defer(() => child.close());
  const host = child.document.createElement("div");
  host.style.cssText = "width:240px;height:120px";
  child.document.body.append(host);
  host.append(viewer.canvas);
  await viewer.load("cubes", cubes(THREE_CUBES));
  await viewer.show("cubes", FRONT_CAMERA);
  const drawnAt = async () => {
    const { image } = (await viewer.capture())!;
    return [image.width / child.devicePixelRatio, image.height / child.devicePixelRatio];
  };
  expect(await drawnAt()).toEqual([240, 120]);
  host.style.width = "180px";
  await until(async () => expect(await drawnAt()).toEqual([180, 120]));
});

it("fits a model to the window it moves to, not the one it came from", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const child = window.open("about:blank", "", "popup")!;
  using stack = new DisposableStack();
  stack.defer(() => child.close());
  const host = child.document.createElement("div");
  host.style.cssText = "width:120px;height:240px";
  child.document.body.append(host);
  host.append(viewer.canvas);
  await viewer.show("cubes", null);
  const first = viewer.camera();
  // Until the window has reported its size for certain, or both could be fitted to the old one.
  await until(async () => {
    const picture = await viewer.capture();
    expect(picture && picture.image.width / child.devicePixelRatio).toBe(120);
  });
  await viewer.show("cubes", null);
  expect(first).toEqual(viewer.camera());
});

class IdleObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
