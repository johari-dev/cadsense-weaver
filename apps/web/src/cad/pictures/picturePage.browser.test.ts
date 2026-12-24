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
