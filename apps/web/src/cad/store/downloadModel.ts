import * as Schema from "effect/Schema";

export type DownloadRequest =
  | {
      readonly type: "download";
      readonly id: number;
      readonly url: string;
      readonly byteLength: number;
    }
  | { readonly type: "cancel"; readonly id: number };
export type DownloadReply =
  | { readonly id: number; readonly bytes: ArrayBuffer }
  /** `lost` when the server could not be reached or stopped answering, so asking again may work. */
  | { readonly id: number; readonly error: string; readonly lost: boolean };

export class CadServerLostError extends Schema.TaggedError<CadServerLostError>()(
  "CadServerLostError",
  {},
) {
  override get message() {
    return "The CAD server could not be reached.";
  }
}

let worker: Worker | undefined;
let downloads = 0;

function getWorker() {
  if (worker) return worker;
  const created = new Worker(new URL("./downloadModel.worker.ts", import.meta.url), {
    type: "module",
    name: "cad-download",
  });
  // For as long as the worker lives, so the next download never waits on a dead one.
  created.addEventListener("error", () => {
    if (worker === created) worker = undefined;
    created.terminate();
  });
  worker = created;
  return created;
}

/** Downloads in a worker, because receiving a robot would hold up the app for a tenth of a second. */
export function downloadModel(url: string, byteLength: number, signal: AbortSignal) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    signal.throwIfAborted();
    const active = getWorker();
    const id = ++downloads;
    const finished = new AbortController();
    const send = (request: DownloadRequest) => active.postMessage(request, []);
    const fail = (error: unknown) => {
      finished.abort();
      reject(error);
    };
    active.addEventListener(
      "message",
      ({ data }: MessageEvent<DownloadReply>) => {
        if (data.id !== id) return;
        if ("error" in data) {
          return fail(data.lost ? new CadServerLostError() : new Error(data.error));
        }
        finished.abort();
        resolve(data.bytes);
      },
      { signal: finished.signal },
    );
    active.addEventListener("error", () => fail(new Error("The model download stopped.")), {
      signal: finished.signal,
    });
    signal.addEventListener(
      "abort",
      () => {
        send({ type: "cancel", id });
        fail(signal.reason);
      },
      { signal: finished.signal },
    );
    send({ type: "download", id, url, byteLength });
  });
}
