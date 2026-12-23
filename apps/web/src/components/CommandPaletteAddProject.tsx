import { FolderPlusIcon } from "lucide-react";
import { type ReactNode } from "react";
import { useGT } from "gt-react";

import { ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";
import { PickerRowContent } from "./ui/picker-row-content";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** The input's trailing submit button for the add-project and new-project flows. */
export function CommandPaletteSubmitButton(props: {
  readonly id: string;
  readonly label: ReactNode;
  readonly shortcutLabel: string;
  readonly ariaLabel: string;
  readonly tooltip: ReactNode;
  readonly disabled: boolean;
  readonly onSubmit: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          id={props.id}
          variant="outline"
          size="xs"
          className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
          aria-label={props.ariaLabel}
          disabled={props.disabled}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={props.onSubmit}
        />
      }
      label={props.tooltip}
    >
      <span>{props.label}</span>
      <KbdGroup className="pointer-events-none -me-0.5">
        <Kbd>{props.shortcutLabel}</Kbd>
      </KbdGroup>
    </SharedTooltipTrigger>
  );
}

/** The folder a new project gets; before it has a name, where new projects go. */
export function NewProjectSummary(props: { readonly name: string; readonly path: string | null }) {
  const gt = useGT();
  const path = String(props.path);
  return (
    <div className="p-2 pb-0">
      <div className="flex min-h-8 items-center rounded-sm px-2 py-1.5">
        <PickerRowContent
          variant="palette"
          icon={<FolderPlusIcon className={ITEM_ICON_CLASS} />}
          title={
            <span className="truncate">{props.name.length > 0 ? props.name : gt`New project`}</span>
          }
          description={
            <span className="truncate text-muted-foreground/85 text-xs">
              {props.name.length > 0 ? gt`Creates ${{ path }}` : gt`Goes in ${{ root: path }}`}
            </span>
          }
        />
      </div>
    </div>
  );
}
