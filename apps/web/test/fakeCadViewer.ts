// A viewer that paints each model as one color, so a test can tell from any frame which model a
// person sees. A download's bytes are the color's name.
import type { CadCamera, CadViewer } from "../src/cad/viewer/cadViewerTypes";

const COLORS = {
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  black: [0, 0, 0],
} as const;
export type Color = keyof typeof COLORS;

// Every frame is looked at, because one frame with the wrong picture is the failure.
// oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests
export const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
export const view = (azimuth: number): CadCamera => ({
  target: [0, 0, 0],
  azimuth,
  elevation: 0,
  distance: 1,
});

/** The size of a model's download, unless a test says its upload is larger. */
export const MODEL_BYTES = 1_000;
export const modelBytes = (color: string) =>
  new TextEncoder().encode(color.padEnd(MODEL_BYTES)).buffer;

/** The color a person sees in `host` now: its last canvas that is not hidden. */
export function seenIn(host: Element): Color | null {
  const top = [...host.querySelectorAll("canvas")]
    .filter((element) => getComputedStyle(element).visibility !== "hidden")
    .at(-1);
  if (!top) return null;
  const pixel = document.createElement("canvas").getContext("2d")!;
  pixel.drawImage(top, 0, 0, 1, 1);
  const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
  return (Object.keys(COLORS) as Array<Color>).find(
    (name) => COLORS[name].join() === [red, green, blue].join(),
  )!;
}

export function createFakeViewer(sizes: ReadonlyMap<string, number> = new Map()) {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "display:block;width:100%;height:100%";
  [canvas.width, canvas.height] = [40, 30];
  const context = canvas.getContext("2d")!;
  const loaded = new Map<string, { readonly color: Color; readonly bytes: number }>();
  const settled = new Set<() => void>();
  const lost = new Set<() => void>();
  let camera: CadCamera | null = null;
  let color: Color | null = null;
  let shown: string | null = null;
  let blank = false;
  let answers: Promise<void> = Promise.resolve();
  const uploads = new Set<string>();
  const when = async (check: () => boolean) => {
    while (!check()) await frame();
  };
  const fake = {
    uploads,
    /** Holds back the news that a model was drawn. */
    holdAnswers: () => {
      let release = () => {};
      answers = new Promise((resolve) => (release = resolve));
      return release;
    },
    /** The model on the canvas. */
    drawn: () => color,
    drew: (name: Color) => when(() => color === name),
    loaded,
    mostLoaded: 0,
    shows: [] as Array<{ readonly modelId: string; readonly camera: CadCamera | "current" | null }>,
    orbit: (azimuth: number) => {
      camera = view(azimuth);
      for (const listener of settled) listener();
    },
    lose: () => {
      for (const listener of lost) listener();
    },
  };
  const viewer = {
    canvas,
    load: async (modelId, bytes) => {
      uploads.add(modelId);
      for (let frames = 0; frames < 4; frames += 1) await frame();
      const color = new TextDecoder().decode(bytes).trim() as Color;
      const gpuBytes = sizes.get(modelId) ?? bytes.byteLength;
      loaded.set(modelId, { color, bytes: gpuBytes });
      const total = [...loaded.values()].reduce((sum, model) => sum + model.bytes, 0);
      fake.mostLoaded = Math.max(fake.mostLoaded, total);
      return { gpuBytes };
    },
    show: async (modelId, next) => {
      fake.shows.push({ modelId, camera: next });
      await frame();
      const model = loaded.get(modelId);
      if (!model) throw new Error("not loaded");
      camera = (next !== "current" ? next : blank ? null : camera) ?? view(0);
      blank = false;
      shown = modelId;
      context.fillStyle = color = model.color;
      context.fillRect(0, 0, canvas.width, canvas.height);
      await answers;
    },
    capture: async () => camera && { image: await createImageBitmap(canvas), camera },
    suspend: () => {},
    resume: () => {},
    camera: () => camera,
    release: (modelId) => {
      loaded.delete(modelId);
      if (modelId !== shown) return;
      // As in the real viewer, whose worker says a moment later that the canvas is blank. Until then
      // "current" already fits the next model.
      blank = true;
      void frame().then(() => {
        if (blank) camera = null;
      });
    },
    dispose: () => loaded.clear(),
    onCameraSettled: (listener) => {
      settled.add(listener);
      return () => void settled.delete(listener);
    },
    onLost: (listener) => {
      lost.add(listener);
      return () => void lost.delete(listener);
    },
  } satisfies Partial<CadViewer>;
  return Object.assign(fake, { viewer: viewer as unknown as CadViewer });
}
