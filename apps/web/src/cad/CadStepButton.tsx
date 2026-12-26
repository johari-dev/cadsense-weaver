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
}) {
  const { step, label, disabled } = props;
  const Icon = ICONS[step];
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-disabled={disabled}
            onClick={() => {
              if (!disabled) props.onClick();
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
      </TooltipPopup>
    </Tooltip>
  );
}
