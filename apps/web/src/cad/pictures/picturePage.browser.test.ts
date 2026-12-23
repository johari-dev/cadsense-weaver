import { expect, it, vi } from "vite-plus/test";

import blockUrl from "../store/fixtures/block.cadm?url";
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
