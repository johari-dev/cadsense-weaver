import { boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import JSZip from "jszip";
import { checkZipDirectory } from "@t3tools/client-runtime/zip/directory";

import { OFFICE_PREVIEW_MAX_BYTES, type ZippedOfficeKind } from "./officePreviewProtocol";
import { PreviewError } from "./previewFailure";

const MAX_XML_PART_BYTES = 8 * 1024 * 1024;

export function officeXmlDecoder(bytes: Uint8Array) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0))
    return new TextDecoder("utf-16le");
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c))
    return new TextDecoder("utf-16be");
  const declaration = new TextDecoder().decode(bytes.subarray(0, 256));
  return new TextDecoder(/^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(declaration)?.[1]);
}

function officeXml(bytes: Uint8Array) {
  // Repacked XML is UTF-8, regardless of the source part's encoding.
  return officeXmlDecoder(bytes)
    .decode(bytes)
    .replace(/^(<\?xml\s[^?]*\bencoding\s*=\s*)["'][^"']+["']/i, '$1"UTF-8"');
}

// Stream each entry before parsing it. A tiny compressed archive must not turn into an unbounded
// allocation.
export async function boundedArchive(
  input: { readonly kind: ZippedOfficeKind; readonly bytes: ArrayBuffer },
  password?: string,
): Promise<JSZip> {
  const { bytes } = input;
  const entryLimit = input.kind === "epub" ? 8192 : 2048;
  const { encrypted } = checkZipDirectory(bytes, entryLimit);
  const source = encrypted
    ? await readEncryptedOfficeArchive(bytes, entryLimit, password)
    : await JSZip.loadAsync(bytes).catch(() => {
        throw new PreviewError({ code: "office-invalid" });
      });
  const allEntries = Object.values(source.files);
  if (allEntries.length > entryLimit) throw new PreviewError({ code: "office-too-many-entries" });
  const archive = new JSZip();
  let total = 0;
  for (const entry of allEntries) {
    if (entry.dir) continue;
    const isXmlEntry = entry.name.toLowerCase().endsWith(".xml");
    const chunks: Uint8Array[] = [];
    let length = 0;
    await new Promise<void>((resolve, reject) => {
      // JSZip exposes this streaming API at runtime but omits it from its types.
      const stream = (
        entry as JSZip.JSZipObject & {
          internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
        }
      ).internalStream("uint8array");
      let stopped = false;
      stream
        .on("data", (chunk: Uint8Array) => {
          // JSZip's inflater still emits the rest of the current block after pause().
          if (stopped) return;
          total += chunk.length;
          length += chunk.length;
          if (total > OFFICE_PREVIEW_MAX_BYTES || (isXmlEntry && length > MAX_XML_PART_BYTES)) {
            stopped = true;
            stream.pause();
            reject(new PreviewError({ code: "office-too-large-expanded" }));
          } else chunks.push(chunk);
        })
        .on("error", reject)
        .on("end", resolve)
        .resume();
    });
    const content = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    // OpenDocument can store ciphertext in an XML part, including content.xml.
    archive.file(entry.name, input.kind === "epub" && isXmlEntry ? officeXml(content) : content);
  }
  return archive;
}

async function readEncryptedOfficeArchive(
  bytes: ArrayBuffer,
  maxEntries: number,
  password?: string,
) {
  const archive = new JSZip();
  const files = await boundedZip(bytes, OFFICE_PREVIEW_MAX_BYTES, {
    password,
    maxEntries,
    maxFileBytes: Infinity,
  });
  for (const [path, file] of files) {
    if (!file.directory) archive.file(path, file.bytes, { createFolders: false });
  }
  return archive;
}
