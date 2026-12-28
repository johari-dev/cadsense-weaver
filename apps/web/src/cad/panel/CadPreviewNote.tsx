import type { CadDraft, CadDraftPreview } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { valueChanges } from "../edit/sharedSizes";
import { cadChanges, fieldLabel } from "./cadChanges";
import { isNewFailure, problemName } from "./cadStage";

/** One line while the draft's shape is missing. The caller keys it by draft revision. */
export function CadPreviewNote({
  preview,
  draft,
}: {
  readonly preview?: CadDraftPreview | undefined;
  readonly draft?: CadDraft | null;
}) {
  const gt = useGT();
  if (!preview || preview._tag === "building") {
    // The estimate covers the Onshape preview, excluding time spent rebuilding locally.
    const estimate = preview?.estimateSeconds;
    return <Waiting key={estimate} estimate={estimate} size={draft ? changedSize(draft) : null} />;
  }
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

function changedSize({ variableStudios, variableChanges, operations, baseFeatures }: CadDraft) {
  // Both lists are in document order. Only a single change identifies the edit unambiguously.
  if (operations.length + variableChanges.length !== 1) return null;
  if (operations.length) {
    const [edit] = cadChanges(operations, baseFeatures);
    const value = edit?.values[0];
    if (!edit || !value || value.field === "name" || edit.values.length !== 1) return null;
    return `${edit.name} ${fieldLabel(value.field)} ${value.from} → ${value.to}`;
  }
  const [change] = valueChanges(variableStudios, variableChanges);
  if (!change?.from || !change.to) return null;
  const row = variableStudios
    .find(({ elementId }) => elementId === change.elementId)
    ?.variables.find(({ name }) => name === change.name);
  const label = (typeof row?.description === "string" && row.description.trim()) || change.name;
  return `${label} ${change.from} → ${change.to}`;
}

function Waiting({
  estimate,
  size,
}: {
  readonly estimate: number | undefined;
  readonly size: string | null;
}) {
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
  if (size)
    return estimate && estimate > elapsed
      ? gt`${{ size }}, exact shape in about ${{ seconds: estimate - elapsed }} s`
      : gt`${{ size }}, exact shape is coming`;
  if (estimate && estimate > elapsed)
    return gt`Exact shape in about ${{ seconds: estimate - elapsed }} s`;
  return (
    <>
      <span>{gt`Exact shape is coming`}</span>
      <span aria-hidden>{".".repeat(1 + (elapsed % 3))}</span>
    </>
  );
}
