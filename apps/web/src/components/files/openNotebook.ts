import { IMAGE_DIMENSIONS_HEADER_BYTES } from "@t3tools/shared/imageDimensions";
import {
  notebookOutputGroups,
  notebookPlainText,
  notebookStreamText,
} from "@t3tools/shared/notebookOutput";
import { decodeHTMLAttribute } from "entities";

import { base64Bytes } from "../../lib/base64";
import { type DocumentWorkerResult, type NotebookCell } from "./documentPreviewProtocol";
import { PreviewError } from "./previewFailure";
import { imageFits } from "./documentPreviewXml";

function base64ImageFits(base64: string) {
  if (
    !/^[a-z\d+/]*={0,2}$/i.test(base64) ||
    base64.length % 4 === 1 ||
    (base64.endsWith("=") && base64.length % 4 !== 0)
  )
    return false;
  const prefix = base64.slice(0, 4 * Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3));
  const header = base64Bytes(prefix);
  if (imageFits(header)) return true;
  // A JPEG frame header can follow any amount of metadata, past the prefix.
  return (
    prefix.length < base64.length &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    imageFits(base64Bytes(base64))
  );
}
function htmlImagesFit(html: string) {
  // HTML attribute entities can obscure a data URL until the client parses it.
  for (const match of decodeHTMLAttribute(html).matchAll(
    /(?<=[\t\n\f\r "'/])src[\t\n\f\r ]*=[\t\n\f\r ]*(["'])[\t\n\f\r ]*data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/\t\n\f\r ]*(?:=[\t\n\f\r ]*){0,2})\1|data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/]*={0,2})/gi,
  ))
    if (!base64ImageFits(match[2]?.replaceAll(/[\t\n\f\r ]/g, "") ?? match[3]!)) return false;
  return true;
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function notebookText(value: unknown, limit = 256_000): string {
  const result =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.filter((part) => typeof part === "string").join("")
        : "";
  if (result.length > limit) throw new PreviewError({ code: "notebook-cell-too-large" });
  return result;
}
// IPython traceback frames carry ANSI SGR colors and may omit a final newline.
function tracebackLines(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const frames = value
    .filter((frame): frame is string => typeof frame === "string")
    .map(notebookPlainText);
  return frames.map((frame, index) =>
    index && !frames[index - 1]!.endsWith("\n") ? `\n${frame}` : frame,
  );
}
export function openNotebook(bytes: ArrayBuffer): DocumentWorkerResult {
  const notebook = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 500)
    throw new PreviewError({ code: "notebook-unsupported" });
  const metadata = record(notebook.metadata);
  const kernelspec = record(metadata.kernelspec);
  const explicitLanguage = [record(metadata.language_info).name, kernelspec.language].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  const kernelName = typeof kernelspec.name === "string" ? kernelspec.name.toLowerCase() : "";
  // ipykernel names its kernel "python3"; IJulia writes "julia-<spec>-<debug>-<major>.<minor>".
  const language =
    (
      explicitLanguage ??
      (kernelName === "python3" ? "python" : /^julia(?:-|$)/.test(kernelName) ? "julia" : "")
    )
      .replaceAll(/[^a-z\d+#-]/gi, "")
      .slice(0, 40) || "text";
  const cells: NotebookCell[] = notebook.cells.map((value) => {
    const cell = record(value);
    // Count outputs as shown: consecutive stream records of one name join into one block.
    const groups = Array.from(
      notebookOutputGroups(Array.isArray(cell.outputs) ? cell.outputs : [], notebookText),
    );
    if (groups.length > 100) throw new PreviewError({ code: "notebook-too-many-outputs" });
    return {
      kind: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: notebookText(cell.source),
      outputs: Array.from(groups, (group) => {
        if (group.kind === "stream") {
          return {
            kind: "text" as const,
            text: notebookStreamText(group.text),
          };
        }
        const output = record(group.output);
        const data = record(output.data);
        for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
          if (data[mime]) {
            const base64 = notebookText(data[mime], 4 * 1024 * 1024).replaceAll(/\s/g, "");
            if (base64ImageFits(base64))
              return { kind: "image" as const, text: `data:${mime};base64,${base64}` };
          }
        }
        const html = notebookText(data["text/html"]);
        if (html.trim() && htmlImagesFit(html)) return { kind: "html" as const, text: html };
        // Jupyter writes an empty or control-only text/plain beside the Markdown it renders.
        const plain = notebookPlainText(notebookText(data["text/plain"]));
        const plainIsBlank = !plain.trim();
        if (!plainIsBlank && output.text == null && output.output_type !== "stream") {
          return { kind: "text" as const, text: plain };
        }
        const raw = notebookText(
          output.text ??
            (plainIsBlank ? undefined : data["text/plain"]) ??
            data["text/markdown"] ??
            tracebackLines(output.traceback),
        );
        const text =
          output.output_type === "stream" ? notebookStreamText(raw) : notebookPlainText(raw);
        if (text.trim() || output.output_type !== "error") return { kind: "text" as const, text };
        const summary = [output.ename, output.evalue]
          .filter((part) => typeof part === "string")
          .map((part) => notebookPlainText(notebookText(part)))
          .filter((part) => part.trim().length > 0)
          .join(": ");
        return { kind: "text" as const, text: summary };
      }).filter((output) => output.text.trim().length > 0),
    };
  });
  return { type: "notebook", language, cells };
}
