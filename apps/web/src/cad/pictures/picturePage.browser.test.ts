import type { CadModelHeader, CadPart, CadPictureRequest } from "@t3tools/contracts";
import { OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import blockUrl from "../store/fixtures/block.cadm?url";
import { drawCadPicture } from "./picturePage";

// Failures these guard against: the wrong parts drawn, or a name that does not exist ignored without a
// word; the first view without its highlight; a camera that does not lead back to its picture; a picture
// without its warning; a damaged file that never ends.

const PAINT = { red: [230, 20, 20, 255], green: [20, 200, 20, 255] } as const;
const REQUEST: Omit<CadPictureRequest, "byteLength"> = {
  views: ["isometric"],
  fit: [],
  only: [],
  hide: [],
  highlight: [],
  highlightCaption: "Blue: highlighted.",
  names: false,
  caption: [{ text: "As synced", warning: false }],
  timeForViewsMs: 60_000,
};

/** A red block and a green one 100 mm further along X. The green one's faces were made by "F1". */
async function twoBlocks(): Promise<ArrayBuffer> {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  const length = new DataView(file).getUint32(4, true);
  const header: CadModelHeader = JSON.parse(new TextDecoder().decode(file.slice(8, 8 + length)));
  const [block] = header.parts as [CadPart];
  const parts: ReadonlyArray<CadPart> = [
    { ...block, partId: "R", name: "Red block", color: PAINT.red },
    {
      ...block,
      partId: "G",
      name: "Green block",
      color: PAINT.green,
      transform: block.transform.map((value, at) => (at === 12 ? value + 0.1 : value)),
      faceFeatureIds: block.faceIds.map(() => [OnshapeFeatureId.make("F1")]),
    },
  ];
  const json = JSON.stringify({ ...header, parts });
  const text = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
  const head = new Uint8Array(8);
  head.set(new TextEncoder().encode("CADM"));
  new DataView(head.buffer).setUint32(4, text.length, true);
  return new Blob([head, text, file.slice(8 + length)]).arrayBuffer();
}

/** Answers the page's reads the way the server does. */
function serve(file: ArrayBuffer) {
  vi.stubGlobal("fetch", async (path: string) => {
    const [from, to] = path.replace("/model/", "").split("-").map(Number);
    return new Response(file.slice(from, to));
  });
  return { [Symbol.dispose]: () => void vi.unstubAllGlobals() };
}
// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CI draws the real viewer in software, and the first picture also waits for the viewer's worker to be transformed.
vi.setConfig({ testTimeout: 60_000 });

/** How much of the picture below its caption is each color, in thousandths. */
async function colorsOf(jpeg: string, top: number) {
  const image = await createImageBitmap(
    new Blob([Uint8Array.from(atob(jpeg), (letter) => letter.charCodeAt(0))]),
  );
  const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
  context.drawImage(image, 0, 0);
  // Without the axes in the corner, which are red, green and blue themselves.
  const { data } = context.getImageData(110, top, image.width - 110, image.height - top);
  const count = { red: 0, green: 0, blue: 0 };
  for (let at = 0; at < data.length; at += 4) {
    const [r, g, b] = [data[at]!, data[at + 1]!, data[at + 2]!];
    if (r > 90 && r > 2 * g && r > 2 * b) count.red += 1;
    if (g > 90 && g > 2 * r && g > 2 * b) count.green += 1;
    if (b > 90 && b > 1.6 * r && b > 1.3 * g) count.blue += 1;
  }
  const share = (pixels: number) => Math.round((pixels * 4000) / data.length);
  return { red: share(count.red), green: share(count.green), blue: share(count.blue) };
}
async function drawn(change: Partial<CadPictureRequest>) {
  const file = await twoBlocks();
  using _server = serve(file);
  const result = await drawCadPicture({ ...REQUEST, byteLength: file.byteLength, ...change });
  if (result._tag === "failed") throw new Error(`${result.reason}: ${result.detail}`);
  return { ...result, colors: await colorsOf(result.jpeg, 60) };
}

const mark = (id: string) => ({ id, name: `"${id}"` });

it("draws both parts, and only the ones asked for", async () => {
  const both = await drawn({});
  expect(both.colors.red).toBeGreaterThan(10);
  expect(both.colors.green).toBeGreaterThan(10);
  expect(both.parts.map(({ name }) => name)).toEqual(["Red block", "Green block"]);

  const hidden = await drawn({ hide: ["green BLOCK"] });
  expect(hidden.colors.green).toBe(0);
  // It fills the picture now that the other is gone.
  expect(hidden.colors.red).toBeGreaterThan(both.colors.red * 1.5);
  expect(hidden.size[0]).toBeLessThan(both.size[0]);

  const only = await drawn({ only: ["G"] });
  expect(only.colors.red).toBe(0);
  expect(only.parts.map(({ partId }) => partId)).toEqual(["G"]);
});

it("says which names it does not know, and refuses to draw nothing", async () => {
  const { unknown, unknownParts, colors } = await drawn({
    fit: ["F9"],
    // A feature's faces cannot be left out, so its id is no part here.
    hide: ["Lid", "F1"],
    highlight: [mark("R"), mark("F8")],
  });
  expect(unknown).toEqual(["F9", "F8"]);
  expect(unknownParts).toEqual(["Lid", "F1"]);
  expect(colors.green).toBeGreaterThan(10);

  // Hidden is not the same as unknown.
  const hidden = await drawn({ hide: ["G"], fit: ["F1"], highlight: [mark("G")] });
  expect(hidden).toMatchObject({ unknown: [], leftOut: ["F1", "G"] });

  const file = await twoBlocks();
  using _server = serve(file);
  const none = await drawCadPicture({
    ...REQUEST,
    byteLength: file.byteLength,
    hide: ["R", "G"],
  });
  expect(none).toMatchObject({ _tag: "failed", reason: "nothing-left" });
});

it("paints a feature's faces blue in the first view already", async () => {
  const { colors } = await drawn({ highlight: [mark("F1")] });
  expect(colors.blue).toBeGreaterThan(10);
  expect(colors.green).toBe(0);
  expect(colors.red).toBeGreaterThan(10);
});

it("zooms in on what a feature made", async () => {
  const { colors } = await drawn({ fit: ["F1"], views: ["front"] });
  const whole = await drawn({ views: ["front"] });
  expect(colors.green).toBeGreaterThan(whole.colors.green * 1.5);
});

it("gives back cameras that lead to the same picture", async () => {
  const first = await drawn({ views: [{ azimuth: 20, elevation: 25 }] });
  const again = await drawn({ views: first.cameras });
  expect(again.cameras).toEqual(first.cameras);
  expect(again.colors).toEqual(first.colors);
});

it("prints the caption on the picture, however long", async () => {
  const short = await drawn({});
  const long = await drawn({
    caption: [{ text: "NOT SHOWN: a hole ".repeat(20), warning: true }],
  });
  expect(long.height).toBeGreaterThan(short.height);
  expect(long.width).toBe(short.width);
});

it("says on the picture what is left out, not marked or not drawn", async () => {
  const plain = await drawn({ highlight: [mark("F1")] });
  const partial = await drawn({ hide: ["R"], highlight: [mark("F1"), mark("F8")] });
  // Two more lines: one for the hidden part and one for F8.
  expect(partial.height).toBe(plain.height + 48);
  expect(partial).toMatchObject({ partsInShape: 2, parts: [{ partId: "G" }] });

  const late = await drawn({ views: ["isometric", "front", "top"], timeForViewsMs: 0 });
  expect(late.cameras).toHaveLength(1);
});

it("ends with the reason when the file is damaged", async () => {
  const file = (await twoBlocks()).slice(0, 900);
  using _server = serve(file);
  const result = await drawCadPicture({ ...REQUEST, byteLength: file.byteLength });
  expect(result._tag).toBe("failed");
});
