import type { CadBatch } from "@t3tools/contracts";
import { TriangleAlertIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { misplacedHoles } from "./batchFindings";
import type { CadEditViewer } from "./cadEditing";

/**
 * Warns before a merge about new holes that are not where the user clicked, which Onshape can report
 * as fine. Keep it mounted until the merge, so the warning stays while the user compares models.
 */
export function CadBatchChecks(props: {
  readonly batch: CadBatch;
  /** Null while it does not show the model this batch rebuilt. What was found before then stays. */
  readonly viewer: Pick<CadEditViewer, "boundsOf"> | null;
}) {
  const { batch, viewer } = props;
  const gt = useGT();
  const [found, setFound] = useState<{
    readonly batchId: string;
    /** Null when the model could not be measured. */
    readonly names: ReadonlyArray<string> | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the rebuilt model, which only the viewer has
  useEffect(() => {
    if (viewer === null) return;
    let current = true;
    void misplacedHoles(batch, viewer)
      .catch(() => null)
      .then((names) => {
        if (current) setFound({ batchId: batch.batchId, names });
      });
    return () => {
      current = false;
    };
  }, [batch, viewer]);
  if (found?.batchId !== batch.batchId || found.names?.length === 0) return null;
  return (
    <p className="flex items-start gap-1.5 text-destructive-foreground text-xs" role="alert">
      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
      {found.names === null
        ? gt`Weaver could not check where the new holes landed. Look before merging.`
        : gt`Not where you clicked: ${{ names: found.names.join(", ") }}. Check before merging.`}
    </p>
  );
}
