export interface EncodeRequest {
  readonly image: ImageBitmap;
  /** The same in the parts' own colors, for the tile. Null if `image` is that. */
  readonly inColor: ImageBitmap | null;
  /** Gets an `EncodedStill`, or null if it could not be made. */
  readonly answer: MessagePort;
}

export interface EncodedStill {
  /** The whole picture. */
  readonly image: Blob;
  /** A small one of just the model. */
  readonly tile: Blob;
}

/** Twice the size it is shown at, for sharp screens, with some room around the model. */
const TILE = { width: 120, height: 88, margin: 6 };
/** The soft shadow around the model is more transparent than this. */
const MODEL_ALPHA = 200;

/** Where the model is in a picture. All of it, if there is nothing solid to see. */
function modelIn(picture: OffscreenCanvas) {
  const scale = Math.min(1, TILE.width / Math.max(picture.width, picture.height));
  const width = Math.ceil(picture.width * scale);
  const height = Math.ceil(picture.height * scale);
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (!context) throw new Error("No canvas to look for the model in.");
  context.drawImage(picture, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let index = 0; index < width * height; index++) {
    if (data[index * 4 + 3]! < MODEL_ALPHA) continue;
    const [x, y] = [index % width, Math.floor(index / width)];
    [left, top] = [Math.min(left, x), Math.min(top, y)];
    [right, bottom] = [Math.max(right, x + 1), Math.max(bottom, y + 1)];
  }
  if (right === 0) return { x: 0, y: 0, width: picture.width, height: picture.height };
  const size = { width: (right - left) / scale, height: (bottom - top) / scale };
  return { x: left / scale, y: top / scale, ...size };
}

/**
 * The model as large as it fits, because how much of the panel it fills depends on the panel. One
 * that reaches every side of the picture fills the tile.
 */
function tileOf(picture: OffscreenCanvas) {
  const { width, height, margin } = TILE;
  const model = modelIn(picture);
  const isWhole = model.width >= picture.width && model.height >= picture.height;
  const scale = isWhole
    ? Math.max(width / picture.width, height / picture.height)
    : Math.min((width - 2 * margin) / model.width, (height - 2 * margin) / model.height);
  const tile = new OffscreenCanvas(width, height);
  const context = tile.getContext("2d");
  if (!context) throw new Error("No canvas for the tile.");
  context.imageSmoothingQuality = "high";
  context.translate(width / 2, height / 2);
  context.scale(scale, scale);
  context.drawImage(picture, -model.x - model.width / 2, -model.y - model.height / 2);
  return tile.convertToBlob({ type: "image/png" });
}

function canvasOf(image: ImageBitmap) {
  const canvas = new OffscreenCanvas(image.width, image.height);
  canvas.getContext("bitmaprenderer")?.transferFromImageBitmap(image);
  return canvas;
}

async function encode({ image, inColor }: EncodeRequest): Promise<EncodedStill> {
  // Both at once, so that neither picture is left behind when one cannot be encoded.
  const [canvas, colored] = [canvasOf(image), inColor && canvasOf(inColor)];
  // PNG, because the still has to match the live view pixel for pixel.
  const whole = await canvas.convertToBlob({ type: "image/png" });
  return { image: whole, tile: await tileOf(colored ?? canvas) };
}

self.addEventListener("message", async ({ data }: MessageEvent<EncodeRequest>) => {
  data.answer.postMessage(await encode(data).catch(() => null), []);
});
