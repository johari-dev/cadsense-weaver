import { previewUnlock } from "./previewUnlock";
import { openEpubArchive } from "./epubArchive";
import type { DocumentWorkerRequest, DocumentWorkerResult } from "./documentPreviewProtocol";
import type { openEpub } from "./epubPreview";
import { PreviewError, previewFailure } from "./previewFailure";

let epub: Awaited<ReturnType<typeof openEpub>> | undefined;
let pendingEpubPage: number | undefined;
let renderingEpub = false;
let epubAssets: string[] = [];
function reply(result: DocumentWorkerResult) {
  self.postMessage(result, { transfer: [] });
}
async function handle(
  input: Exclude<DocumentWorkerRequest, { type: "unlock" }>,
  password?: string,
) {
  if (input.type === "epub-page") {
    const book = epub;
    if (!book) throw new PreviewError({ code: "epub-no-chapters" });
    pendingEpubPage = input.index;
    if (renderingEpub) return;
    renderingEpub = true;
    try {
      while (pendingEpubPage !== undefined) {
        const index = pendingEpubPage;
        pendingEpubPage = undefined;
        const result = await book
          .page(index)
          .catch((cause: unknown) => previewFailure(cause, "parse-failed"));
        if (pendingEpubPage !== undefined && pendingEpubPage !== index) {
          if ("assets" in result) for (const url of result.assets) URL.revokeObjectURL(url);
          continue;
        }
        for (const url of epubAssets) URL.revokeObjectURL(url);
        if ("assets" in result) {
          const { assets, ...page } = result;
          epubAssets = assets;
          reply({ type: "epub-page", index, result: page });
        } else {
          epubAssets = [];
          reply({ type: "epub-page", index, result });
        }
        pendingEpubPage = undefined;
      }
    } finally {
      renderingEpub = false;
    }
    return;
  }
  if (input.kind === "epub") {
    const { openEpub } = await import("./epubPreview");
    const archive = await openEpubArchive(input.bytes, password);
    const { page, ...book } = await openEpub(archive);
    epub = { page, ...book };
    reply({ type: "epub", ...book });
    return;
  }
  const { openNotebook } = await import("./openNotebook");
  reply(openNotebook(input.bytes));
}
const receive = previewUnlock(handle, reply, "parse-failed");
self.addEventListener("message", (event: MessageEvent<DocumentWorkerRequest>) => {
  void receive(event.data);
});
