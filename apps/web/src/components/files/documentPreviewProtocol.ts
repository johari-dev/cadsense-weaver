import type { PreviewPassword, PreviewUnlock } from "./previewUnlock";
import type { DocumentPreviewKind } from "@t3tools/shared/filePreview";
import type { PreviewFailure } from "./previewFailure";

export const EPUB_MAX_BYTES = 50 * 1024 * 1024;

export function documentDownloadLimit(kind: DocumentPreviewKind): number {
  return kind === "ipynb" ? 8 * 1024 * 1024 : EPUB_MAX_BYTES;
}

export interface DocumentFileSource {
  readonly src: string;
  readonly name: string;
  readonly sizeBytes?: number;
  readonly allowLargeFile: boolean;
  readonly onLoadAnyway: () => void;
}
export type DocumentWorkerRequest =
  | PreviewUnlock
  | { readonly type: "open"; readonly kind: DocumentPreviewKind; readonly bytes: ArrayBuffer }
  | { readonly type: "epub-page"; readonly index: number };

export type NotebookCell = {
  readonly kind: "markdown" | "code" | "raw";
  readonly source: string;
  readonly outputs: { readonly kind: "text" | "image" | "html"; readonly text: string }[];
};

export type EpubLocation = { readonly index: number; readonly anchor?: string };
export type EpubNarrationCue = {
  readonly src: string;
  readonly begin: number;
  readonly end?: number;
  readonly anchor?: string;
};
export type EpubPage = {
  readonly html: string;
  readonly title?: string | undefined;
  readonly styles?: readonly { css: string; media: string }[];
  readonly htmlAttrs?: string | undefined;
  readonly bodyAttrs?: string | undefined;
  readonly fixed?: { width: number; height: number } | undefined;
  readonly imagePage?: boolean;
  readonly narration?: readonly EpubNarrationCue[];
};

export type DocumentWorkerResult =
  | PreviewPassword
  | {
      readonly type: "epub";
      readonly first: number;
      readonly rtl: boolean;
      readonly chapters: readonly { title: string | undefined; linear: boolean }[];
      readonly contents: readonly (EpubLocation & { title: string })[];
    }
  | {
      readonly type: "epub-page";
      readonly index: number;
      readonly result: EpubPage | PreviewFailure;
    }
  | { readonly type: "notebook"; readonly language: string; readonly cells: NotebookCell[] }
  | ({ readonly type: "error" } & PreviewFailure);
