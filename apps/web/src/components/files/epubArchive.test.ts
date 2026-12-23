import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";

import { openEpubArchive } from "./epubArchive";

describe("openEpubArchive", () => {
  it("rejects excessive archive entries before JSZip", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 8200; i++) zip.file(`entry-${i}.txt`, "");
    const bytes = await zip.generateAsync({ type: "arraybuffer" });
    const load = vi.spyOn(JSZip, "loadAsync");
    try {
      await expect(openEpubArchive(bytes)).rejects.toMatchObject({
        code: "archive-too-many-entries",
      });
      // The actual central-directory records must also be bounded if EOCD lies.
      const view = new DataView(bytes);
      view.setUint16(bytes.byteLength - 22 + 8, 1, true);
      view.setUint16(bytes.byteLength - 22 + 10, 1, true);
      await expect(openEpubArchive(bytes)).rejects.toMatchObject({
        code: "archive-too-many-entries",
      });
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it("rejects uppercase .XML entries exceeding 8 MiB", async () => {
    const zip = new JSZip();
    zip.file("EPUB/chapter.XML", new Uint8Array(8 * 1024 * 1024 + 1));
    const bytes = await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    await expect(openEpubArchive(bytes)).rejects.toMatchObject({ code: "epub-too-large-expanded" });
  });
});
