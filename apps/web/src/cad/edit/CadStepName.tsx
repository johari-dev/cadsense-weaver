import type { OnshapeFeature } from "@t3tools/contracts";
import { type M, part, plural, useGT, useMessages } from "gt-react";
import { use } from "react";

import { type DraftStep, draftStep, SIZE_LABELS } from "./cadFeatures";

const stepText = (gt: ReturnType<typeof useGT>, m: M, step: DraftStep): string => {
  switch (step.kind) {
    case "none":
      return gt`No changes`;
    case "several":
      return gt`${plural(
        { count: step.count },
        {
          one: part`${{ count: step.count }} change`,
          other: part`${{ count: step.count }} changes`,
        },
      )}`;
    case "add":
      return gt`Add ${{ name: step.name }}`;
    case "delete":
      return gt`Delete ${{ name: step.name }}`;
    case "suppress":
      return gt`Suppress ${{ name: step.name }}`;
    case "unsuppress":
      return gt`Unsuppress ${{ name: step.name }}`;
    case "edit":
      return gt`Edit ${{ name: step.name }}`;
    case "rename":
      return gt`Rename ${{ from: step.from }} to ${{ to: step.to }}`;
    case "variable":
      return `#${step.name} = ${step.expression}`;
    case "size": {
      const label =
        step.size.label === null ? step.size.parameterId : m(SIZE_LABELS[step.size.label]);
      return `${step.name} ${label} = ${step.size.expression}`;
    }
  }
};

type Version = Promise<ReadonlyArray<OnshapeFeature> | null>;

/** Names what changed between two saved versions. Null when either could not be loaded. */
export function useStepName(before: Version, after: Version): string | null {
  const gt = useGT();
  const m = useMessages();
  const from = use(before);
  const to = use(after);
  return from === null || to === null ? null : stepText(gt, m, draftStep(from, to));
}
