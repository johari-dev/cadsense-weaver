import type { CadContextRecord } from "@t3tools/contracts";
import { BoxSelectIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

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
  const local = localShape !== undefined || robotPart?.isNew || props.record.source === null;
  const omitted = leftOut > 0 ? gt`${{ count: leftOut }} more left out` : null;
  const info =
    robotPart === undefined
      ? [...features.map(({ name }) => name), picked]
      : [robotPart.robot, robotPart.group === null ? null : gt`In ${{ group: robotPart.group }}.`];
  const note = [local ? gt`Local only` : null, omitted].filter(Boolean).join(" · ");
  return (
    <SharedTooltipTrigger
      label={[label, ...info, note].filter(Boolean).join("\n")}
      className="whitespace-pre-wrap"
      render={
        <ContextChip
          role="img"
          tabIndex={0}
          aria-label={[gt`CAD selection, ${{ label }}`, note].filter(Boolean).join(", ")}
          data-markdown-copy={props.copyMarkdown}
          kind="mention"
        >
          <BoxSelectIcon aria-hidden />
          <ContextChipLabel>{label}</ContextChipLabel>
          {note ? <span className="text-xs">· {note}</span> : null}
        </ContextChip>
      }
    />
  );
}
