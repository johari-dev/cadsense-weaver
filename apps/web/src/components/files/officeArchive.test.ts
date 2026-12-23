import JSZip from "jszip";
import { describe, expect, it, vi } from "vite-plus/test";

import { boundedArchive } from "./officeArchive";

describe("boundedArchive", () => {
  it("rejects excessive archive entries before JSZip", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 4096; i++) zip.file(`entry-${i}.txt`, "");
    const bytes = await zip.generateAsync({ type: "arraybuffer" });
    const load = vi.spyOn(JSZip, "loadAsync");
    try {
      await expect(boundedArchive({ kind: "odt", bytes })).rejects.toThrow("2,048 entries");
      // The actual central-directory records must also be bounded if EOCD lies.
      const view = new DataView(bytes);
      view.setUint16(bytes.byteLength - 22 + 8, 1, true);
      view.setUint16(bytes.byteLength - 22 + 10, 1, true);
      await expect(boundedArchive({ kind: "odt", bytes })).rejects.toThrow("2,048 entries");
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it("rejects uppercase .XML entries exceeding 8 MiB", async () => {
    const zip = new JSZip();
    zip.file("Pictures/slide1.XML", new Uint8Array(8 * 1024 * 1024 + 1));
    const bytes = await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    await expect(boundedArchive({ kind: "odp", bytes })).rejects.toMatchObject({
      code: "office-too-large-expanded",
    });
  });
});
