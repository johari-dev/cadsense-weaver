import type { CadAssemblyModelFile, CadModelFile } from "@t3tools/contracts";

import type { CadViewer } from "../viewer/cadViewerTypes";

/** A part or a robot: only its id and its size matter here. */
export type ModelFile = CadModelFile | CadAssemblyModelFile;

export type DownloadFile = Pick<ModelFile, "modelId" | "relativeUrl" | "byteLength">;

interface LoadedModel {
  /** Zero while downloading, then the file's size until the viewer reports what it used. */
  bytes: number;
  /** A later request can take over a temporary file while the first upload finishes. */
  owner: AbortSignal;
  ready: Promise<void>;
}

/**
 * Keeps models on the graphics card so their threads switch at once, dropping the least recently
 * shown past `limitBytes`. A single model larger than the limit still loads, alone.
 */
export function createGpuModels(
  viewer: CadViewer,
  limitBytes: number,
  beforeRelease: (modelId: string) => void,
) {
  // In the order they were last shown, oldest first.
  const models = new Map<string, LoadedModel>();

  const drop = (id: string, owner?: AbortSignal) => {
    if (owner && models.get(id)?.owner !== owner) return;
    if (!models.delete(id)) return;
    beforeRelease(id);
    viewer.release(id, "keep-picture");
  };

  /** Drops the oldest until the rest fit, but never the newest, which is the one being shown. */
  const makeRoom = () => {
    let used = 0;
    for (const { bytes } of models.values()) used += bytes;
    for (const [id, { bytes }] of models) {
      if (used <= limitBytes || models.size === 1) return;
      drop(id);
      used -= bytes;
    }
  };

  /** Resolves once the model can be shown. Aborting stops a download, not an upload. */
  const load = (
    file: DownloadFile,
    download: (file: DownloadFile, signal: AbortSignal) => Promise<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<void> => {
    const { modelId } = file;
    const loaded = models.get(modelId);
    if (loaded) {
      loaded.owner = signal;
      models.delete(modelId);
      models.set(modelId, loaded);
      return loaded.ready;
    }
    const model: LoadedModel = { bytes: 0, owner: signal, ready: Promise.resolve() };
    models.set(modelId, model);
    const forget = () => {
      if (models.get(modelId) === model) models.delete(modelId);
    };
    // At once, so opening the thread again starts over instead of joining a dead download.
    signal.addEventListener("abort", forget, { once: true });
    const upload = async () => {
      const bytes = await download(file, signal);
      signal.throwIfAborted();
      signal.removeEventListener("abort", forget);
      // A slow or cancelled download needs no room on the graphics card.
      model.bytes = file.byteLength;
      makeRoom();
      const { gpuBytes } = await viewer.load(modelId, bytes);
      model.bytes = gpuBytes;
      if (models.get(modelId) === model) makeRoom();
      if (models.get(modelId) === model) return;
      // Dropped while it was uploading, unless another load of it has begun.
      if (!models.has(modelId)) viewer.release(modelId);
      throw new Error("The model was dropped for a newer one.");
    };
    model.ready = upload().catch((error: unknown) => {
      forget();
      throw error;
    });
    return model.ready;
  };

  return { load, drop, has: (modelId: string) => models.has(modelId) };
}
