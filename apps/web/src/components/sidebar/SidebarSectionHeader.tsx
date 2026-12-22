import { cn } from "~/lib/utils";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";

/** The heading that opens and closes a shelf below the project folders. */
export function SidebarSectionHeader(props: {
  shelf: "snoozed" | "settled";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <li
      data-thread-selection-safe
      data-testid={`sidebar-${props.shelf}-header`}
      className={cn("relative mx-0.5 h-8 list-none", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={`shelf:${props.shelf}`}
        onClick={props.onToggle}
        expanded={props.expanded}
        tone="muted"
        data-testid={`sidebar-${props.shelf}-shelf-toggle`}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {props.label}
      </CollapsibleSectionHeader>
    </li>
  );
}
