export interface EncodeRequest {
  readonly image: ImageBitmap;
  /** Gets the PNG, or null if it could not be made. */
  readonly answer: MessagePort;
}

async function encode(image: ImageBitmap) {
  const canvas = new OffscreenCanvas(image.width, image.height);
  canvas.getContext("bitmaprenderer")?.transferFromImageBitmap(image);
  // PNG, because the still has to match the live view pixel for pixel.
  return canvas.convertToBlob({ type: "image/png" });
}

self.addEventListener("message", async ({ data }: MessageEvent<EncodeRequest>) => {
  data.answer.postMessage(await encode(data.image).catch(() => null), []);
});
