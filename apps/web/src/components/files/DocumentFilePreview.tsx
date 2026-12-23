import type { DocumentPreviewKind } from "@t3tools/shared/filePreview";
import { lazy, Suspense, useState } from "react";

import { FileSurfaceLoading } from "./fileSurfaceChrome";

const DocumentViewer = lazy(() => import("./DocumentViewer"));

export function DocumentFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: DocumentPreviewKind;
  readonly sizeBytes?: number;
  readonly isLocalFile?: boolean;
}) {
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <DocumentViewer
        key={JSON.stringify([props.src, props.kind, props.sizeBytes, allowLargeFile])}
        {...props}
        allowLargeFile={allowLargeFile}
        onLoadAnyway={() => setLoadAnyway(true)}
      />
    </Suspense>
  );
}
