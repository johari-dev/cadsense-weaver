import { expect, it, vi } from "vite-plus/test";

import blockUrl from "../store/fixtures/block.cadm?url";
import { readCadModel } from "../viewer/cadGeometry";
import { drawCadPicture } from "./picturePage";

// Everything else about these pictures is tested with the built page, in the server's
// CadPictures.test.ts: drawing many of them here slows down the tests that run beside them.

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CI draws the real viewer in software, and the first picture also waits for the viewer's worker to be transformed.
vi.setConfig({ testTimeout: 60_000 });

/** Answers the page's reads the way the server does. */
function serve(file: ArrayBuffer) {
  vi.stubGlobal("fetch", async (path: string) => {
    const [from, to] = path.replace("/model/", "").split("-").map(Number);
    return new Response(file.slice(from, to));
  });
  return { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
}

it("starts no view after the first that cannot be done in time", async () => {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  using _server = serve(file);
  const result = await drawCadPicture({
    byteLength: file.byteLength,
    views: ["isometric", "front", "top"],
    fit: [],
    only: [],
    hide: [],
    highlight: [],
    highlightCaption: "",
    names: false,
    caption: [],
    timeForViewsMs: 0,
  });
  expect(result).toMatchObject({ _tag: "drawn", cameras: [{ elevation: 35.3 }] });
});

it("T6 draws and frames a part where it is now, whether its file has room for that or not", async () => {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  using _server = serve(file);
  const request = {
    byteLength: file.byteLength,
    views: ["front"] as const,
    fit: [],
    only: [],
    hide: [],
    highlight: [],
    highlightCaption: "",
    names: false,
    caption: [],
    timeForViewsMs: 0,
  };
  const { parts } = readCadModel(file).header;
  const [{ partId, transform }] = parts as [(typeof parts)[number]];
  const targetOf = async (x: number) => {
    const places = { [partId]: transform.with(12, x) };
    const result = await drawCadPicture({ ...request, places });
    if (result._tag === "failed") throw new Error(result.detail);
    return result.cameras[0]!.target![0];
  };
  const before = await targetOf(0);
  // The second number is far longer than what the file has.
  expect(await targetOf(1)).toBeCloseTo(before + 1_000, 1);
  expect(await targetOf(1.123456789012345)).toBeCloseTo(before + 1_123.46, 1);
});

it("draws a ring around a marked spot, and says in which views it cannot", async () => {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  using _server = serve(file);
  const { bounds } = readCadModel(file).header;
  // A corner, so a mark in the middle of the picture would not do.
  const corner = [bounds.max[0], bounds.min[1], bounds.max[2]] as const;
  const spot = corner.map((meters) => meters * 1000) as [number, number, number];
  const request = {
    byteLength: file.byteLength,
    views: ["front"] as const,
    fit: [],
    only: [],
    hide: [],
    highlight: [],
    highlightCaption: "",
    names: false,
    caption: [],
    timeForViewsMs: 0,
  };
  /** Where the ring is, as the middle of its color, and null without one. */
  const ringIn = async (mark?: typeof spot) => {
    const result = await drawCadPicture({ ...request, ...(mark && { mark }) });
    if (result._tag === "failed") throw new Error(result.detail);
    const jpeg = Uint8Array.from(atob(result.jpeg), (byte) => byte.charCodeAt(0));
    const image = await createImageBitmap(new Blob([jpeg]));
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const found: Array<readonly [number, number]> = [];
    for (let at = 0; at < data.length; at += 4)
      if (data[at]! > 200 && data[at + 1]! < 120 && data[at + 2]! > 150)
        found.push([(at / 4) % image.width, Math.floor(at / 4 / image.width)]);
    const mean = (axis: 0 | 1) =>
      found.reduce((sum, point) => sum + point[axis], 0) / Math.max(1, found.length);
    // The view is at the bottom, under the caption.
    const top = image.height - 840;
    return {
      ring: found.length === 0 ? null : { x: mean(0), y: mean(1) - top },
      camera: result.cameras[0]!,
    };
  };
  expect((await ringIn()).ring).toBeNull();
  const { ring, camera } = await ringIn(spot);
  // From the front, X goes right and Z goes up.
  const depth = camera.distance! + (spot[1] - camera.target![1]);
  const scale = 840 / (2 * Math.tan((12 * Math.PI) / 180) * depth);
  expect(Math.abs(ring!.x - 560 - (spot[0] - camera.target![0]) * scale)).toBeLessThan(3);
  expect(Math.abs(ring!.y - 420 + (spot[2] - camera.target![2]) * scale)).toBeLessThan(3);
  // Far beside the model, and behind the eye.
  expect((await ringIn([spot[0] + 1e4, 0, 0])).ring).toBeNull();
  expect((await ringIn([0, -1e6, 0])).ring).toBeNull();
});
