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
  /** Null while it still loads the model this batch rebuilt. */
  readonly viewer: Pick<CadEditViewer, "boundsOf"> | null;
}) {
  const { batch, viewer } = props;
  const gt = useGT();
  // Main can move before the merge, and then the same batch is built and checked again.
  const check = `${batch.batchId} ${batch.checkedBranch}`;
  const [found, setFound] = useState<{
    readonly check: string;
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
        if (!current) return;
        // What was measured stays true when the model cannot be measured again.
        setFound((last) => (names === null && last?.check === check ? last : { check, names }));
      });
    return () => {
      current = false;
    };
  }, [batch, viewer, check]);
  if (found?.check !== check || found.names?.length === 0) return null;
  return (
    <p className="flex items-start gap-1.5 text-destructive-foreground text-xs" role="alert">
      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
      {found.names === null
        ? gt`Weaver could not check where the new holes landed. Look before merging.`
        : gt`Not where you clicked: ${{ names: found.names.join(", ") }}. Check before merging.`}
    </p>
  );
}
