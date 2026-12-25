import { type M, part, plural, useGT, useMessages } from "gt-react";
import { type ReactNode, use } from "react";

import { type DraftStep, SIZE_LABELS } from "./cadFeatures";

const stepText = (gt: ReturnType<typeof useGT>, m: M, step: DraftStep): string => {
  switch (step.kind) {
    case "none":
      return gt`No changes`;
    case "looks":
      return gt`Names and colors of parts`;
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

/** Names one saved step. Suspends while it loads. */
export function CadStepName(props: {
  readonly step: Promise<DraftStep | null>;
  /** Put before the name, and left out with it. */
  readonly prefix?: string;
  /** Shown when the step cannot be loaded. */
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const step = use(props.step);
  return step === null ? props.fallback : `${props.prefix ?? ""}${stepText(gt, m, step)}`;
}
