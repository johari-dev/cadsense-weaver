import { FilePasswordPrompt } from "./FilePasswordPrompt";
import type { DocumentPreviewKind } from "@t3tools/shared/filePreview";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffectEvent, lazy, Suspense, useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";
import {
  documentDownloadLimit,
  type DocumentFileSource,
  type DocumentWorkerResult,
} from "./documentPreviewProtocol";
import { readBoundedDocument } from "./readBoundedDocument";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText, previewFailureText } from "./previewFailureMessages";

const EpubViewer = lazy(() => import("./EpubViewer"));
const NotebookPreview = lazy(() => import("./NotebookPreview"));

export default function DocumentViewer(
  props: DocumentFileSource & { readonly kind: DocumentPreviewKind },
) {
  const gt = useGT();
  const messages = useMessages();
  const readMessages = useEffectEvent(() => messages);
  const [epub, setEpub] = useState<Extract<DocumentWorkerResult, { type: "epub" }> | null>(null);
  const [epubPage, setEpubPage] = useState<Extract<
    DocumentWorkerResult,
    { type: "epub-page" }
  > | null>(null);
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [notebook, setNotebook] = useState<Extract<
    DocumentWorkerResult,
    { type: "notebook" }
  > | null>(null);
  const [fileSize, setFileSize] = useState(props.sizeBytes);
  const workerRef = useRef<Worker | null>(null);
  const submitPassword = useRef<((password: string) => void) | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the document fetch, preparation worker, and timeout for this source and release them on cleanup.
  useEffect(() => {
    const controller = new AbortController();
    const worker = new Worker(new URL("./documentPreview.worker.ts", import.meta.url), {
      type: "module",
    });
    workerRef.current = worker;
    const fail = (message: string) => {
      if (!controller.signal.aborted) setError(message);
      controller.abort();
      worker.terminate();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    const startTimeout = () =>
      setTimeout(
        () =>
          fail(
            readMessages()(msg("This document took too long to preview. Open it in another app.")),
          ),
        30_000,
      );
    if (!props.allowLargeFile) timerRef.current = startTimeout();
    submitPassword.current = (password) => {
      timerRef.current = startTimeout();
      worker.postMessage({ type: "unlock", password }, []);
    };
    worker.addEventListener("error", () =>
      fail(readMessages()(msg("Could not preview this file."))),
    );
    worker.addEventListener("message", (event: MessageEvent<DocumentWorkerResult>) => {
      if (controller.signal.aborted) return;
      const result = event.data;
      if (result.type === "password") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setIncorrectPassword(result.incorrect);
      } else if (result.type === "error") fail(previewFailureText(result, readMessages()));
      else if (result.type === "epub") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setEpub(result);
      } else if (result.type === "epub-page") {
        setEpubPage(result);
      } else if (result.type === "notebook") {
        if (timerRef.current) clearTimeout(timerRef.current);
        setNotebook(result);
      }
    });
    void readBoundedDocument(
      props.src,
      controller.signal,
      props.allowLargeFile ? Infinity : documentDownloadLimit(props.kind),
      { sizeBytes: props.sizeBytes },
    )
      .then((bytes) => {
        if (!controller.signal.aborted) {
          if (props.allowLargeFile) timerRef.current = startTimeout();
          setFileSize(bytes.byteLength);
          worker.postMessage({ type: "open", kind: props.kind, bytes }, [bytes]);
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setDownloadTooLarge(previewDownloadFailure(cause));
        fail(
          previewErrorText(cause, readMessages()(msg("Could not read this file.")), readMessages()),
        );
      });
    return () => {
      submitPassword.current = null;
      controller.abort();
      worker.terminate();
      workerRef.current = null;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [props.src, props.kind, props.sizeBytes, props.allowLargeFile]);
  const loadEpubPage = useStableCallback((index: number) =>
    workerRef.current?.postMessage({ type: "epub-page", index }),
  );
  if (error && downloadTooLarge)
    return (
      <FileSurfaceFailure
        message={error}
        downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
        onLoadAnyway={props.allowLargeFile ? undefined : props.onLoadAnyway}
      />
    );
  if (error)
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
      >
        <p className="text-sm font-medium">
          <T>No preview for this file</T>
        </p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {gt`${{ error }} Save it or open it in another app.`}
        </p>
      </div>
    );
  if (incorrectPassword !== null)
    return (
      <FilePasswordPrompt
        incorrect={incorrectPassword}
        onSubmit={(password) => {
          setIncorrectPassword(null);
          submitPassword.current?.(password);
        }}
      />
    );
  if (notebook)
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <NotebookPreview notebook={notebook} sizeBytes={fileSize} />
      </Suspense>
    );
  if (epub)
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <EpubViewer
          name={props.name}
          book={epub}
          response={epubPage}
          sizeBytes={fileSize}
          loadPage={loadEpubPage}
        />
      </Suspense>
    );
  return <FileSurfaceLoading />;
}
