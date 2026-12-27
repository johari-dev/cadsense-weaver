import type { CadDraftPreview } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { isNewFailure, problemName } from "./cadStage";

/** One line while the draft's shape is missing. The caller keys it by draft revision. */
export function CadPreviewNote({ preview }: { readonly preview?: CadDraftPreview | undefined }) {
  const gt = useGT();
  if (!preview || preview._tag === "building")
    return <Waiting estimate={preview?.estimateSeconds} />;
  if (preview._tag === "ready") return null;
  if (preview._tag === "failed") {
    const first = preview.problems.find(isNewFailure) ?? preview.problems[0];
    if (!first) return gt`Onshape could not rebuild this change.`;
    const name = preview.studio ? `${preview.studio} · ${problemName(first)}` : problemName(first);
    return first.reason
      ? `${name} · ${first.reason}`
      : gt`Onshape could not rebuild “${{ name }}”.`;
  }
  switch (preview.reason) {
    case "permission":
      return gt`Onshape did not allow a preview branch. Some changes may not be visible.`;
    case "offline":
      return gt`Weaver cannot reach Onshape. Some changes may not be visible.`;
    case "no-target":
      return gt`Choose an Onshape document to see the exact shape.`;
    case "unknown":
      return gt`The exact shape is unavailable. Some changes may not be visible.`;
  }
}

function Waiting({ estimate }: { readonly estimate: number | undefined }) {
  const gt = useGT();
  const [elapsed, setElapsed] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the estimate in step with the clock only while waiting
  useEffect(() => {
    const start = Date.now();
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - start) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, []);
  if (estimate && estimate > elapsed)
    return gt`Exact shape in about ${{ seconds: estimate - elapsed }} s`;
  return (
    <>
      <span>{gt`Exact shape is coming`}</span>
      <span aria-hidden>{".".repeat(1 + (elapsed % 3))}</span>
    </>
  );
}
