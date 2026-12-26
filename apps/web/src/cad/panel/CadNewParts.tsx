import type { CadAssembly, CadAssemblyPiece, ScopedThreadRef } from "@t3tools/contracts";
import { isHeldLate, isMovedLate } from "@t3tools/shared/cadAssembly";
import { part, plural, T, useGT } from "gt-react";
import {
  BoxesIcon,
  EyeIcon,
  EyeOffIcon,
  MessageSquareIcon,
  PlusIcon,
  Undo2Icon,
} from "lucide-react";
import type { ReactNode } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { CadStepButton } from "../CadStepButton";
import { HeaderButton, ToolDivider } from "../CadToolRail";
import { IconButton } from "../edit/CadFeatureCard";
import { newPartContextRecord } from "../edit/cadSelection";
import { useAskInChat } from "../edit/useAskInChat";
import type { drawnParts, NewParts } from "./newParts";
import { PartDetail } from "./CadRobotPart";
import { AssemblyInOnshape } from "./OpenOnshapeButton";
import { nameAmong, withoutNumber } from "./robotRows";
import { CAD_SURFACE_CLASS, CAD_ADDED_CLASS } from "./surface";

/** The total includes new placements, just as in the list. When every part is new, +N does both jobs. */
export function PartsCount(props: {
  readonly total: number | null;
  readonly added: number;
  readonly localOnly: boolean;
  readonly list?: {
    readonly open: boolean;
    readonly toggle: () => void;
    readonly showNew: () => void;
  };
}) {
  const { total, added: count, list } = props;
  const gt = useGT();
  const parts =
    total === null
      ? gt`Parts`
      : gt`${plural({ count: total }, { one: part`${{ count: total }} part`, other: part`${{ count: total }} parts` })}`;
  const title = props.localOnly
    ? gt`${plural({ count }, { one: part`${{ count }} new part, only on this computer`, other: part`${{ count }} new parts, only on this computer` })}`
    : gt`${plural({ count }, { one: part`${{ count }} new part`, other: part`${{ count }} new parts` })}`;
  const newLabel = `${title}. ${gt`Fit isn't checked.`}`;
  const allNew = count > 0 && total === count;
  const label = count === 0 || total === null ? parts : `${parts}. ${newLabel}`;
  const number = allNew || total === null ? null : <span>{total}</span>;
  const added =
    count === 0 ? null : (
      <span className={cn("font-medium tabular-nums", CAD_ADDED_CLASS)}>+{count}</span>
    );
  // A full-width send card temporarily hides the list. Keep the same count without offering to open it.
  if (!list) {
    const summary = number === null ? newLabel : label;
    return (
      <SharedTooltipTrigger
        label={summary}
        render={
          <span
            tabIndex={0}
            role="img"
            aria-label={summary}
            className="flex items-center gap-1.5 px-1"
          >
            <BoxesIcon aria-hidden className="size-3.5" />
            {number}
            {added}
          </span>
        }
      />
    );
  }
  return (
    <>
      {allNew ? null : (
        <HeaderButton icon={BoxesIcon} label={label} expanded={list.open} onClick={list.toggle}>
          {number}
        </HeaderButton>
      )}
      {added === null ? null : (
        <HeaderButton icon={allNew ? BoxesIcon : null} label={newLabel} onClick={list.showNew}>
          {added}
        </HeaderButton>
      )}
    </>
  );
}

export function RobotVisibility(props: {
  readonly shown: boolean;
  readonly onShow: (shown: boolean) => void;
}) {
  const gt = useGT();
  const label = props.shown ? gt`Fade the assembly` : gt`Show the assembly`;
  const Icon = props.shown ? EyeIcon : EyeOffIcon;
  return (
    <SharedTooltipTrigger
      side="right"
      label={label}
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={label}
          data-pressed={props.shown ? "" : undefined}
          onClick={() => props.onShow(!props.shown)}
        >
          <Icon aria-hidden />
        </Button>
      }
    />
  );
}

/** One picked new part, or several copies of it. */
export function NewPartCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly assembly: CadAssembly;
  /** All of the new parts as pieces, for their names. */
  readonly pieces: ReadonlyArray<CadAssemblyPiece>;
  readonly picked: NewParts["parts"];
  readonly drawn: ReturnType<typeof drawnParts>;
  readonly newLabel: string;
  readonly onTakeBack: () => void;
  /** To move the only one that is picked. */
  readonly children: ReactNode;
}) {
  const { picked, pieces, drawn, assembly } = props;
  const gt = useGT();
  const ask = useAskInChat(props.threadRef);
  const ids = picked.map(({ placedId }) => placedId);
  const count = ids.length;
  const piece = pieces.find(({ path }) => path[0] === ids[0]);
  if (piece === undefined) return null;
  const title =
    count === 1
      ? nameAmong(pieces, piece)
      : gt`${{ count }} × ${{ name: withoutNumber(piece.name) }}`;
  const isByAgent = picked.every(({ placedBy }) => placedBy === "agent");
  const detail = isByAgent ? `${props.newLabel} ${gt`Placed by the agent.`}` : props.newLabel;
  return (
    <div className={cn(CAD_SURFACE_CLASS, "flex max-w-full flex-col gap-2 px-2.5 py-1.5")}>
      <div className="flex items-center gap-2 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
        <div role="status" className="min-w-0 flex-1">
          <PartDetail label={`${title}. ${detail}`}>
            <PlusIcon aria-hidden className={cn("size-3.5 shrink-0", CAD_ADDED_CLASS)} />
            <span>{title}</span>
          </PartDetail>
          {ids.some((id) => drawn.has(id)) ? null : (
            <p className="text-warning-foreground">
              <T>
                Not drawn now. It is still being built, or your part does not make it any more. Then
                take it back.
              </T>
            </p>
          )}
        </div>
        {ask === null ? null : (
          <IconButton
            icon={MessageSquareIcon}
            label={gt`Ask about this`}
            onClick={() => ask(newPartContextRecord(ids, assembly, title))}
          />
        )}
        <IconButton
          icon={Undo2Icon}
          label={gt`${plural({ count }, { one: part`Take back`, other: part`Take back ${{ count }}` })}`}
          onClick={props.onTakeBack}
        />
      </div>
      {props.children}
    </div>
  );
}

/** Parts that went into Onshape where they were when they were sent, although somebody has moved them here since. */
export function MovedTooLate(props: {
  readonly parts: NewParts["movedTooLate"];
  readonly on: CadAssembly["ref"];
  readonly onRead: () => void;
}) {
  const { parts } = props;
  const gt = useGT();
  if (parts.length === 0) return null;
  const namesOf = (some: typeof parts) => [...new Set(some.map(({ name }) => name))].join(", ");
  const [moved, held] = [namesOf(parts.filter(isMovedLate)), namesOf(parts.filter(isHeldLate))];
  return (
    <div
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-2 px-3 py-2",
      )}
    >
      <p role="alert" className="min-w-0 flex-1 basis-56 wrap-anywhere">
        {[
          moved &&
            gt`${{ names: moved }} was moved here after you sent it. In Onshape it is still where you sent it. Move it there.`,
          held &&
            gt`What holds ${{ names: held }} was changed here after you sent it. That change is not in Onshape. Make it there.`,
        ]
          .filter((line) => line !== "")
          .join(" ")}
      </p>
      <AssemblyInOnshape on={props.on} />
      <Button size="xs" variant="ghost-muted" className="shrink-0" onClick={props.onRead}>
        <T>Got it</T>
      </Button>
    </div>
  );
}

/** One history for the user and the agent, apart from that of the part. */
export function NewPartsHistory({ newParts }: { readonly newParts: NewParts }) {
  const gt = useGT();
  const { canUndo, canRedo } = newParts;
  if (!canUndo && !canRedo) return null;
  return (
    <>
      <ToolDivider />
      <CadStepButton
        step="undo"
        label={gt`Undo placing`}
        disabled={!canUndo}
        onClick={() => void newParts.step("undo")}
      />
      <CadStepButton
        step="redo"
        label={gt`Redo placing`}
        disabled={!canRedo}
        onClick={() => void newParts.step("redo")}
      />
    </>
  );
}
