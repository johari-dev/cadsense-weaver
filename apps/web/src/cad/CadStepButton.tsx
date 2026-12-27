import { Redo2Icon, Undo2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../components/ui/button";
import { Kbd } from "../components/ui/kbd";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { type PanelStep, panelStepKeys } from "./panelKeys";

const ICONS = { undo: Undo2Icon, redo: Redo2Icon } as const;

/** Undo or redo in the rail. Stays focusable when there is nothing to do, so that Enter can be repeated. */
export function CadStepButton(props: {
  readonly step: PanelStep;
  readonly label: ReactNode;
  readonly disabled: boolean;
  readonly onClick: () => void;
  /** Null reserves Alt-click when this part has no independent step. */
  readonly alternate?:
    | { readonly onClick: () => void; readonly label: ReactNode }
    | null
    | undefined;
}) {
  const { step, label, disabled } = props;
  const Icon = ICONS[step];
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-disabled={disabled}
            onClick={(event) => {
              if (disabled) return;
              if (event.altKey && props.alternate !== undefined) props.alternate?.onClick();
              else props.onClick();
            }}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <Icon />
        <span className="sr-only">{label}</span>
      </TooltipTrigger>
      <TooltipPopup side="right">
        <span className="flex items-center gap-1.5">
          {label}
          <Kbd>{panelStepKeys(step)}</Kbd>
        </span>
        {props.alternate && (
          <span className="flex items-center gap-1.5">
            <Kbd>Alt</Kbd>
            {label} · {props.alternate.label}
          </span>
        )}
      </TooltipPopup>
    </Tooltip>
  );
}
