import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, CloudUploadIcon, FileDiffIcon, GitBranchIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useTooltipWithAccount } from "./CadNotes";

/**
 * The one button that brings changes to Onshape. With `onCheckFirst` a click is the user's yes to the merge as
 * well, and an arrow beside it offers to stop before that. Nothing remembers the last choice, so the button never
 * does something else than it says. A queued send has no branch option.
 */
export function CadSendButton({
  threadRef,
  onCheckFirst,
  queueOnly,
  disabledReason,
  ...props
}: Pick<
  ComponentProps<typeof Button>,
  "type" | "disabled" | "onClick" | "onPointerDown" | "aria-describedby"
> & {
  readonly threadRef: ScopedThreadRef;
  readonly onCheckFirst?: () => void;
  /** A queued send always merges. Keep the arrow's space without offering another choice. */
  readonly queueOnly?: boolean;
  readonly disabledReason?: string | undefined;
}) {
  const gt = useGT();
  const label = onCheckFirst || queueOnly ? gt`Send to Onshape and merge` : gt`Send to Onshape`;
  const tooltip = useTooltipWithAccount(threadRef, label);
  const send = (
    <SharedTooltipTrigger
      disabled={disabledReason ? false : undefined}
      label={disabledReason ?? tooltip}
      className="whitespace-pre-line"
      render={
        <Button
          className={
            disabledReason
              ? "pointer-coarse:min-h-11 disabled:pointer-events-auto disabled:cursor-not-allowed"
              : "pointer-coarse:min-h-11"
          }
          size={props.type === "submit" ? "sm" : "xs"}
          aria-label={label}
          {...props}
        >
          <CloudUploadIcon aria-hidden />
          <T>Send</T>
        </Button>
      }
    />
  );
  if (queueOnly)
    return (
      <div className="flex items-center gap-0.5">
        {send}
        <span className="size-7 sm:size-6 pointer-coarse:min-w-9" />
      </div>
    );
  if (!onCheckFirst) return send;
  return (
    <div className="flex items-center gap-0.5">
      {send}
      <Menu>
        <MenuTrigger
          render={
            <Button
              size={props.type === "submit" ? "icon-sm" : "icon-xs"}
              variant="ghost-muted"
              // Narrower than the others, or a phone's header needs a second line.
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-9"
              aria-label={gt`More ways to send`}
              disabled={props.disabled}
              onPointerDown={props.onPointerDown}
            />
          }
        >
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={onCheckFirst}>
            <GitBranchIcon aria-hidden />
            <T>Check on a branch first</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

export function SendCount({
  id,
  summary,
  changes,
}: {
  readonly id: string;
  readonly summary: string;
  readonly changes: number;
}) {
  return changes === 0 ? (
    <span id={id} hidden>
      {summary}
    </span>
  ) : (
    <SharedTooltipTrigger
      label={summary}
      render={
        <span
          id={id}
          role="img"
          tabIndex={0}
          aria-label={summary}
          className="flex items-center gap-1"
        >
          <FileDiffIcon aria-hidden className="size-3.5" />
          <span>{changes}</span>
        </span>
      }
    />
  );
}
