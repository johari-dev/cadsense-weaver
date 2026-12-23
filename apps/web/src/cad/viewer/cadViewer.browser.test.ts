import type { CadColor, CadModelHeader, CadPart } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import { createCadViewer } from "./cadViewer";
import type { CadCamera, CadMeasurement, CadPick, CadViewer } from "./cadViewerTypes";

const RED: CadColor = [220, 30, 30, 255];
const GREEN: CadColor = [30, 200, 30, 255];
const BLUE: CadColor = [30, 60, 220, 255];

interface TestPart {
  readonly id: string;
  readonly at: readonly [number, number, number];
  readonly color: CadColor;
  readonly paint?: CadPart["faceColors"];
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
const [LEFT, RIGHT, FRONT, TOP] = [0, 1, 2, 5];
/** Pairs of corners that differ along one axis, then a circle of 16 points around the top. */
const EDGES = CORNERS.flatMap((_, a) =>
  [1, 2, 4].flatMap((bit) => (a & bit ? [] : [[a, a | bit]])),
);
const CIRCLE = EDGES.length;

/**
 * A model file in which every part is the same 10 mm cube, so they are all instances of one mesh.
 * Each cube also has a circular edge of radius 3 mm on its top face.
 */
function cubes(parts: ReadonlyArray<TestPart>): ArrayBuffer {
  const place = (corner: number) => CORNERS[corner]!.map((v) => (v - 0.5) * 0.01);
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
  const edgePoints = [...EDGES.flatMap((edge) => edge.flatMap(place)), ...circle.flat()];
  const arrays = {
    positions: new Float32Array(positions),
    normals: new Int16Array(normals),
    indices: new Uint32Array(indices),
    faceEnds: new Uint32Array(SIDES.map((_, side) => (side + 1) * 6)),
    edgePoints: new Float32Array(edgePoints),
    edgeEnds: new Uint32Array([...EDGES.map((_, edge) => (edge + 1) * 2), CIRCLE * 2 + 17]),
  };
  const whole = (array: { length: number }) => ({ start: 0, count: array.length });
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
    meshes: [
      {
        positions: whole(arrays.positions),
        indices: whole(arrays.indices),
        faces: whole(arrays.faceEnds),
        edgePoints: whole(arrays.edgePoints),
        edges: whole(arrays.edgeEnds),
        bounds: { min: [-0.005, -0.005, -0.005], max: [0.005, 0.005, 0.005] },
      },
    ],
    parts: parts.map(({ id, at, color, paint = [] }) => ({
      partId: id,
      name: id,
      mesh: 0,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...at, 1],
      color,
      faceColors: paint,
      faceIds: SIDES.map((_, side) => `${id}-face${side}`),
      faceFeatureIds: SIDES.map(() => []),
      edgeIds: [...EDGES, []].map((_, edge) => `${id}-edge${edge}`),
    })),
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

/** Software rendering, which tests use, can take a second to bring the camera to rest. */
const SLOW = { timeout: 5_000 };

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
/** Which color channel is strongest at a spot given in CSS pixels, or null where it is dark. */
function hueAt({ canvas }: CadViewer, x: number, y: number) {
  const data = pixels(canvas, canvas.width, canvas.height);
  const ratio = canvas.width / 400;
  const at = (Math.round(y * ratio) * canvas.width + Math.round(x * ratio)) * 4;
  const rgb = data.slice(at, at + 3);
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

it("picks the part, face or edge under the pointer by its Onshape id", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  await click(viewer, 210, 145);
  await vi.waitFor(() =>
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
  await vi.waitFor(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "edge", id: `beside-edge${leftFrontEdge}` }),
    ),
  );

  // On the edge itself, not where the pointer was beside it.
  expect(picks.select.mock.lastCall![0]!.point[0]).toBeCloseTo(0.025, 7);

  viewer.setPickMode("part");
  await click(viewer, 210, 145);
  await vi.waitFor(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "part", id: "near" }),
    ),
  );
  await click(viewer, 60, 40);
  await vi.waitFor(() => expect(picks.select).toHaveBeenLastCalledWith(null));
});

it("reports what the pointer enters and leaves", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  await userEvent.hover(viewer.canvas, { position: { x: 200, y: 150 } });
  await vi.waitFor(() =>
    expect(picks.hover).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `near-face${FRONT}` }),
    ),
  );
  await userEvent.hover(viewer.canvas, { position: { x: 60, y: 40 } });
  await vi.waitFor(() => expect(picks.hover).toHaveBeenLastCalledWith(null));
});

it("highlights selected ids, ignores unknown ones, and leaves highlights out of a capture", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  viewer.select(["near", "consumed-by-a-later-feature"]);
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  const { image, camera } = (await viewer.capture())!;
  expect(camera).toEqual(FRONT_CAMERA);
  expect([image.width, image.height]).toEqual([viewer.canvas.width, viewer.canvas.height]);
  const captured = pixels(image, image.width, image.height);

  viewer.select([]);
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
  expect(changed(captured, pixels(viewer.canvas, image.width, image.height))).toBeLessThan(
    SAME_PICTURE,
  );
});

it("hides what a section cuts away from the picture and from picking", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  await click(viewer, 210, 145);
  await vi.waitFor(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `behind-face${FRONT}` }),
    ),
  );
  expect(await viewer.capture()).toBeNull();

  // Halfway through the first cube, the cut face belongs to the part and has no id of its own.
  viewer.setSection({ normal: [0, -1, 0], offset: 0 });
  await click(viewer, 210, 145);
  await vi.waitFor(() =>
    expect(picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "part", id: "near" }),
    ),
  );
  expect(picks.select.mock.lastCall![0]!.point[1]).toBeCloseTo(0, 6);

  viewer.setSection(null);
  await vi.waitFor(async () => expect(await viewer.capture()).not.toBeNull());
});

it("moves parts apart and still reports points of the assembled model", async () => {
  using opened = await openCubes(THREE_CUBES.slice(0, 2));
  const { viewer, picks } = opened;
  expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("green");
  viewer.setExplode(0.3);
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBeNull());
  expect(await viewer.capture()).toBeNull();
  // The first cube moved left: 15 mm from the center of the pair, plus a share of the pair's size.
  const moved = 0.3 * (0.8 * 0.015 + 0.2 * Math.hypot(0.04, 0.01, 0.01));
  await click(viewer, 200 - moved * PIXELS_PER_METER, 150);
  await vi.waitFor(() =>
    expect(picks.select).toHaveBeenLastCalledWith(expect.objectContaining({ partId: "near" })),
  );
  expect(picks.select.mock.lastCall![0]!.point[0]).toBeCloseTo(0, 4);
});

it("measures one pick, and the distance between two", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  const measured = vi.fn<(measurement: CadMeasurement | null) => void>();
  viewer.onMeasure(measured);
  viewer.setMeasuring(true);
  await click(viewer, 200, 150);
  await vi.waitFor(() => expect(measured.mock.lastCall?.[0]?.area).toBeCloseTo(1e-4, 8));
  await click(viewer, 200 + 0.03 * PIXELS_PER_METER, 150);
  await vi.waitFor(() => expect(measured.mock.lastCall?.[0]?.picks).toHaveLength(2));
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
    await vi.waitFor(() => expect(measured.mock.lastCall?.[0]?.picks).toHaveLength(count));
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
  await vi.waitFor(() => expect(settled).toHaveBeenCalled(), SLOW);
  const turned = (await viewer.capture())!.camera;
  expect(turned.azimuth).toBeLessThan(FRONT_CAMERA.azimuth - 0.1);
  expect(turned.elevation).toBeGreaterThan(0.1);
  expect(turned.distance).toBe(FRONT_CAMERA.distance);

  await viewer.show("cubes", JSON.parse(JSON.stringify(FRONT_CAMERA)));
  // Away from the pointer, which highlights what it rests on.
  await commands.resetPointer();
  await vi.waitFor(() =>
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
    await vi.waitFor(() => expect(settled).toHaveBeenCalled(), SLOW);
    for (const { at } of THREE_CUBES) {
      const { x, y } = viewer.project(at)!;
      expect(x > 0 && x < 400 && y > 0 && y < 300).toBe(true);
    }
    const { at, id } = THREE_CUBES[view === "right" ? 1 : 0]!;
    const center = viewer.project(at)!;
    await click(viewer, center.x, center.y);
    await vi.waitFor(() =>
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
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBeNull());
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
  await vi.waitFor(() => expect(shown).toHaveBeenCalled());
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
  await vi.waitFor(() => expect(shown).toHaveBeenCalled());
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
  await vi.waitFor(
    () => expect(viewer.project([0, 0, 0])!.y).toBeCloseTo(viewer.project([0, 0, 0.005])!.y, 1),
    SLOW,
  );
});

it("keeps what it is told while the canvas is hidden or has no height", async () => {
  using opened = await openCubes();
  const { viewer, host } = opened;
  host.style.height = "0";
  const shown = vi.fn<() => void>();
  void viewer.show("cubes", null).then(shown);
  viewer.select(["near", "beside", "behind"]);
  expect(await viewer.capture()).toBeNull();
  expect(shown).not.toHaveBeenCalled();
  // Narrower than any fit made before the canvas had a shape would allow.
  host.style.cssText += ";width:120px;height:300px";
  await vi.waitFor(() => expect(shown).toHaveBeenCalled());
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
  await vi.waitFor(async () => expect(await viewer.capture()).not.toBeNull(), SLOW);
  expect(hueAt(viewer, 200, 150)).toBe("red");
});

it("draws the floor all the way to the bottom of the picture in front of a flat model", async () => {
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
  // The background's channels are 5 or 6.
  expect(data[((height - 2) * width + width / 2) * 4]).toBeGreaterThan(8);
});

it("switches to another version of a model without moving the view or going blank", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("rebuilt", cubes(THREE_CUBES.map((part) => ({ ...part, color: GREEN }))));
  expect(viewer.camera()).toEqual(FRONT_CAMERA);
  // Cuts away the first cube, which leaves the one behind it in the middle.
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));

  const shown = vi.fn<() => void>();
  const hues = new Set<ReturnType<typeof hueAt>>();
  void viewer.show("rebuilt", "current").then(shown);
  await vi.waitFor(
    () => {
      hues.add(hueAt(viewer, 200, 150));
      expect(shown).toHaveBeenCalled();
    },
    { interval: 1 },
  );
  expect(hueAt(viewer, 200, 150)).toBe("green");
  expect(hues).not.toContain(null);
  // Red would be the first cube, so the section would have been lost.
  expect(hues).not.toContain("red");
  expect(viewer.camera()).toEqual(FRONT_CAMERA);
  viewer.setSection(null);
  await vi.waitFor(async () => expect(await viewer.capture()).not.toBeNull());
});

it("carries a movement on into the other version", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  await viewer.load("rebuilt", cubes(THREE_CUBES));
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  viewer.setView("top");
  await viewer.show("rebuilt", "current");
  await vi.waitFor(() => expect(settled).toHaveBeenCalled(), SLOW);
  expect(viewer.camera()!.elevation).toBeCloseTo(Math.PI / 2, 6);
});

it("draws the camera asked for while hidden, then goes to the view asked for after it", async () => {
  using opened = await openCubes();
  const { viewer, host } = opened;
  const settled = vi.fn<() => void>();
  viewer.onCameraSettled(settled);
  host.style.height = "0";
  await vi.waitFor(async () => expect(await viewer.capture()).toBeNull());
  const { distance } = FRONT_CAMERA;
  const shown = viewer.show("cubes", FRONT_CAMERA);
  viewer.setView("bottom");
  viewer.setView("top");
  const drawn: Array<number> = [];
  viewer.onViewChange(() => drawn.push(viewer.camera()!.distance));
  host.style.height = "300px";
  await shown;
  expect(drawn[0]).toBe(distance);
  await vi.waitFor(() => expect(settled).toHaveBeenCalled(), SLOW);
  expect(viewer.camera()!.elevation).toBeCloseTo(Math.PI / 2, 6);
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
  await vi.waitFor(() => expect(viewer.camera()).toBeNull());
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
  viewer.setSection({ normal: [0, -1, 0], offset: -0.02 });
  viewer.show("green", null).catch(() => {});
  viewer.release("green");
  viewer.resume();
  // The section was never drawn before the other model was asked for.
  await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe("blue"));
  await click(viewer, 200, 150);
  await vi.waitFor(() => expect(measured.mock.lastCall?.[0]?.picks).toHaveLength(1));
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
  await vi.waitFor(() => expect(settled).toHaveBeenCalled(), SLOW);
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
    await vi.waitFor(() => expect(picks.select).toHaveBeenCalled());
    expect(picks.select.mock.lastCall![0]!.point[2]).toBeCloseTo(0.005, 6);
  }
});

it("picks only what a section leaves in sight", async () => {
  using opened = await openCubes();
  const { viewer, picks } = opened;
  const pickAt = async (x: number, y: number) => {
    picks.select.mockClear();
    await click(viewer, x, y);
    await vi.waitFor(() => expect(picks.select).toHaveBeenCalled());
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
    await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe("red"));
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
      await vi.waitFor(() => expect(picks.select).toHaveBeenCalled());
      expect(picks.select.mock.lastCall![0]?.id ?? null).toBe(id);
    }
  }
});

it("shows and picks the same part where a section meets two at once", async () => {
  const cases: ReadonlyArray<{ parts: ReadonlyArray<TestPart>; id: string; hue: string }> = [
    {
      // Like a shaft modelled through a hub without a bore. The shaft's cut face ends sooner.
      parts: [
        { id: "hub", at: [0, 0, 0], color: RED },
        { id: "shaft", at: [0, -0.002, 0], color: GREEN },
      ],
      id: "shaft",
      hue: "green",
    },
    {
      // Two halves that meet exactly on the section, which removes the blue one.
      parts: [
        { id: "kept", at: [0, 0.005, 0], color: RED },
        { id: "removed", at: [0, -0.005, 0], color: BLUE },
      ],
      id: "kept",
      hue: "red",
    },
  ];
  for (const { parts, id, hue } of cases)
    for (const ordered of [parts, parts.toReversed()]) {
      using opened = await openCubes(ordered);
      const { viewer, picks } = opened;
      viewer.setSection({ normal: [0, -1, 0], offset: 0 });
      await vi.waitFor(() => expect(hueAt(viewer, 200, 150)).toBe(hue));
      const across = [185, 200, 215];
      expect(across.map((x) => hueAt(viewer, x, 150))).toEqual([hue, hue, hue]);
      for (const x of across) {
        picks.select.mockClear();
        await click(viewer, x, 150);
        await vi.waitFor(() => expect(picks.select).toHaveBeenCalled());
        expect(picks.select.mock.lastCall![0]).toMatchObject({ kind: "part", id });
      }
    }
});

it("does not cover anything when the section is seen from the side it keeps", async () => {
  using opened = await openCubes();
  const { viewer } = opened;
  // Removes everything beyond the middle of the first cube, whose front stays as it was.
  viewer.setSection({ normal: [0, 1, 0], offset: 0 });
  await vi.waitFor(() => expect(hueAt(viewer, 200 + 0.03 * PIXELS_PER_METER, 150)).toBe("green"));
  expect(hueAt(viewer, 200, 150)).toBe("red");
  await click(viewer, 210, 145);
  await vi.waitFor(() =>
    expect(opened.picks.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: `near-face${FRONT}` }),
    ),
  );
});

it("keeps a painted face's own color under a highlight", async () => {
  using opened = await openCubes([{ ...THREE_CUBES[0]!, paint: [{ face: FRONT!, color: GREEN }] }]);
  const { viewer } = opened;
  await userEvent.hover(viewer.canvas, { position: { x: 200, y: 150 } });
  await vi.waitFor(() => expect(opened.picks.hover).toHaveBeenCalled());
  await vi.waitFor(async () => expect(await viewer.capture()).not.toBeNull());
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
  await expect(viewer.show("broken", null)).rejects.toMatchObject({ reason: "not-loaded" });
  const pending = viewer.load("cubes", file);
  viewer.dispose();
  await expect(pending).rejects.toMatchObject({ reason: "disposed" });
  await expect(viewer.capture()).rejects.toMatchObject({ reason: "disposed" });
});
