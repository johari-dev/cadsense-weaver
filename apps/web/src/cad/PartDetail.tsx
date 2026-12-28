import { type ReactNode, useState } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "../lib/utils";

/** A tap on the part name or link gives the same detail as hover and keyboard focus. */
export function PartDetail(props: {
  readonly label: string;
  /** Only what `children` do not say yet. The whole label when left out. */
  readonly detail?: string;
  readonly side?: "top" | "right";
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState<"pressed" | boolean>(false);
  return (
    <Tooltip
      open={Boolean(open)}
      onOpenChange={(next, details) => {
        // A tap also sends a mouse leave. Keep the detail until a second tap, blur or Escape.
        if (open === "pressed" && details.reason === "trigger-hover") return details.cancel();
        setOpen(next);
      }}
    >
      <TooltipTrigger
        closeOnClick={false}
        aria-label={props.label}
        onClick={() => setOpen(open === "pressed" ? false : "pressed")}
        render={
          <button
            type="button"
            className={cn(
              "flex min-h-6 min-w-6 max-w-full cursor-help items-center justify-center gap-1 rounded text-start font-medium wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              props.className,
            )}
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup role="tooltip" side={props.side ?? "top"}>
        {props.detail ?? props.label}
      </TooltipPopup>
    </Tooltip>
  );
}
