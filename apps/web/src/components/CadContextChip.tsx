import type { CadContextRecord } from "@t3tools/contracts";
import { BoxSelectIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChipShell } from "./contextChipParts";

/** What the user picked on the CAD model, naming the features the agent is told about. */
export function CadContextChip(props: {
  readonly record: CadContextRecord;
  readonly copyMarkdown?: string;
}) {
  const { label, features, faceIds, edgeIds, leftOut, localShape, robotPart } = props.record;
  const gt = useGT();
  const picked =
    localShape === undefined
      ? gt`Faces: ${{ faces: faceIds.length }}, edges: ${{ edges: edgeIds.length }}`
      : gt`On this computer, not checked by Onshape`;
  return (
    <ContextChipShell
      aria-label={gt`CAD selection, ${{ label }}`}
      data-markdown-copy={props.copyMarkdown}
      icon={<BoxSelectIcon />}
      kind="mention"
      label={label}
      tooltip={(robotPart === undefined
        ? [
            ...features.map(({ name }) => name),
            picked,
            ...(leftOut > 0 ? [gt`${{ count: leftOut }} more left out`] : []),
          ]
        : [
            robotPart.robot,
            ...(robotPart.group === null ? [] : [gt`In ${{ group: robotPart.group }}.`]),
          ]
      ).join("\n")}
    />
  );
}
