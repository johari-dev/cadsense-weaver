import type { DownloadReply, DownloadRequest } from "./downloadModel";

/** Without a single byte for so long, the connection is lost, whatever the browser thinks of it. */
const SILENCE_MS = 30_000;

const running = new Map<number, AbortController>();
const reply = (message: DownloadReply, transfer: Array<Transferable> = []) =>
  self.postMessage(message, { transfer });

// One stream: on this computer's own connection, parallel ranges took nearly twice as long.
async function download(url: string, byteLength: number, controller: AbortController) {
  const { signal } = controller;
  // What `fetch` rejects with for a lost connection too.
  const giveUp = () => controller.abort(new TypeError("The server stopped sending."));
  let silence = setTimeout(giveUp, SILENCE_MS);
  signal.addEventListener("abort", () => clearTimeout(silence));
  // The graphics card is the cache; a copy on disk would only take space.
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok || !response.body) {
    throw new Error(`The model download failed with ${response.status}.`);
  }
  const bytes = new Uint8Array(byteLength);
  let at = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    clearTimeout(silence);
    if (done) break;
    silence = setTimeout(giveUp, SILENCE_MS);
    if (at + value.length > byteLength) throw new Error("The model download was too long.");
    bytes.set(value, at);
    at += value.length;
  }
  if (at !== byteLength) throw new Error("The model download was cut short.");
  return bytes.buffer;
}

self.addEventListener("message", ({ data }: MessageEvent<DownloadRequest>) => {
  if (data.type === "cancel") return running.get(data.id)?.abort();
  const { id, url, byteLength } = data;
  const controller = new AbortController();
  running.set(id, controller);
  download(url, byteLength, controller)
    .then(
      (bytes) => reply({ id, bytes }, [bytes]),
      (error: unknown) => {
        // Stops the rest of a download that went wrong.
        controller.abort();
        // What `fetch` and its stream reject with when the connection fails.
        reply({ id, error: String(error), lost: error instanceof TypeError });
      },
    )
    .finally(() => running.delete(id));
});
