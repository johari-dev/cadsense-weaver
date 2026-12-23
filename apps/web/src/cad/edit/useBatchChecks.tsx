import type { CadBatch } from "@t3tools/contracts";
import { TriangleAlertIcon } from "lucide-react";
import { useGT } from "gt-react";
import { type ReactNode, useEffect, useState } from "react";

import { misplacedHoles } from "./batchFindings";
import type { CadEditViewer } from "./cadEditing";

/** The model a batch rebuilt, null while it loads or another one is on screen. */
export type RebuiltModel = Pick<CadEditViewer, "boundsOf"> | null;

/** Stands in for a rebuilt model that is not there to measure. It knows nothing about any feature. */
export const NO_MODEL = { boundsOf: () => Promise.resolve(null) } satisfies RebuiltModel;

/** Past this the user gets to merge without the check, because a model can also never arrive. */
const LONGEST_WAIT_MS = 30_000;

/**
 * Looks for new holes that are not where the user clicked, which Onshape can report as fine. Call it for
 * as long as the batch can be merged, so what it found stays while the user compares models.
 */
export function useBatchChecks(
  batch: CadBatch,
  model: RebuiltModel,
  longestWaitMs = LONGEST_WAIT_MS,
): {
  /** The model has loaded and was checked, or neither is going to happen. */
  readonly finished: boolean;
  readonly warning: ReactNode;
} {
  const gt = useGT();
  // Main can move before the merge, and then the same batch is built and checked again.
  const check = `${batch.batchId} ${batch.checkedBranch}`;
  const [waitedFor, setWaitedFor] = useState<string | null>(null);
  const [found, setFound] = useState<{
    readonly check: string;
    /** Null when the model could not be measured. */
    readonly names: ReadonlyArray<string> | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the wait for a model that may never load or answer
  useEffect(() => {
    const timer = setTimeout(() => setWaitedFor(check), longestWaitMs);
    return () => clearTimeout(timer);
  }, [check, longestWaitMs]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the rebuilt model, which only the viewer has
  useEffect(() => {
    let current = true;
    const measure = (from: NonNullable<RebuiltModel>) =>
      misplacedHoles(batch, from)
        .catch(() => null)
        .then((names) => {
          if (!current) return;
          // What was measured stays true when the model cannot be measured again.
          setFound((last) => (names === null && last?.check === check ? last : { check, names }));
        });
    if (model !== null) void measure(model);
    if (waitedFor === check) void measure(NO_MODEL);
    return () => {
      current = false;
    };
  }, [batch, model, check, waitedFor]);

  if (found?.check !== check) return { finished: false, warning: null };
  return {
    finished: true,
    warning:
      found.names?.length === 0 ? null : (
        <p className="flex items-start gap-1.5 text-destructive-foreground text-xs" role="alert">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          {found.names === null
            ? gt`Weaver could not check where the new holes landed. Look before merging.`
            : gt`Not where you clicked: ${{ names: found.names.join(", ") }}. Check before merging.`}
        </p>
      ),
  };
}
