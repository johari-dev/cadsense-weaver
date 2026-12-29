import { useGT } from "gt-react";
import { type LucideIcon } from "lucide-react";
import { createContext, type MouseEventHandler, type ReactNode, use, useState } from "react";
import { createPortal } from "react-dom";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";

import { moveAlong } from "./moveAlong";

type Position = "start" | "source" | "end";
const Header = createContext<Record<Position, HTMLElement | null> | null>(null);
const Below = createContext<HTMLElement | null>(null);

/** A tool that needs room of its own. The viewer still gets the full remaining frame. */
export function BelowModel({ children }: { readonly children: ReactNode }) {
  const host = use(Below);
  return host ? createPortal(children, host) : null;
}

/** Keep each control with its own state and handlers, but lay them out together above the canvas. */
export function InModelHeader({
  at,
  children,
}: {
  readonly at: Position;
  readonly children: ReactNode;
}) {
  const host = use(Header)?.[at];
  return host ? createPortal(children, host) : null;
}

export function HeaderButton(props: {
  readonly label: string;
  /** Where it says more than the label. */
  readonly tooltip?: string;
  readonly icon: LucideIcon | null;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
  readonly expanded?: boolean;
  readonly controls?: string | undefined;
}) {
  const Icon = props.icon;
  return (
    <SharedTooltipTrigger
      label={props.tooltip ?? props.label}
      {...(props.tooltip === undefined ? {} : { className: "whitespace-pre-line" })}
      render={
        <Button
          variant="ghost"
          size={props.children == null ? "icon-xs" : "compact"}
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-label={props.label}
          aria-expanded={props.expanded}
          aria-controls={props.controls}
          disabled={props.disabled}
          onClick={props.onClick}
        >
          {Icon === null ? null : <Icon aria-hidden />}
          {/* The button's own text is larger on a wide window than the header's numbers that are no button. */}
          {props.children == null ? null : (
            <span className="contents text-xs">{props.children}</span>
          )}
        </Button>
      }
    />
  );
}

/** The canvas and projected marks fill the frame. Only the controls and the initial fit use its padding. */
export function CadModelArea({
  children,
  back,
  another,
  comparing,
  reserveSource,
}: {
  readonly children: ReactNode;
  readonly back?: ReactNode;
  /** The way to another CAD, at the very end. */
  readonly another?: ReactNode;
  readonly comparing?: boolean;
  /** The assembly source comes and goes as the drawing changes. Keep its row on small panels. */
  readonly reserveSource?: boolean;
}) {
  const [below, setBelow] = useState<HTMLDivElement | null>(null);
  const [start, setStart] = useState<HTMLDivElement | null>(null);
  const [source, setSource] = useState<HTMLDivElement | null>(null);
  const [end, setEnd] = useState<HTMLDivElement | null>(null);
  // A part's source can wrap to three lines. Keep the controls centered on the original
  // row (min-h-11 minus py-1 and the border), even while both warnings are visible.
  const toolRow =
    !back &&
    !comparing &&
    !reserveSource &&
    "not-pointer-coarse:min-h-[calc(--spacing(9)-1px)] not-pointer-coarse:self-start";
  return (
    <div className="@container/model group/model flex h-full min-h-0 flex-1 flex-col overflow-hidden [--cad-rail:3rem] pointer-coarse:[--cad-rail:3.5rem]">
      <div className="hidden min-h-11 tabular-nums shrink-0 flex-wrap items-center justify-end gap-x-1 border-b px-2 py-1 has-[>div:not(:empty),>button]:flex">
        {/* Holding a milestone can hide every button. Keep their row in place. */}
        <div
          ref={setStart}
          className={cn(
            "me-auto flex min-h-7 items-center gap-0.5 pointer-coarse:min-h-11",
            toolRow,
          )}
        >
          {back}
        </div>
        <div
          ref={setSource}
          className={cn(
            "flex min-h-8 min-w-0 flex-1 justify-center pointer-coarse:@max-[460px]:order-last pointer-coarse:@max-[460px]:basis-full",
            !reserveSource && "empty:hidden",
            // What stands below the model already is only for screen readers here. On a line of its own it
            // stays, or the model would jump whenever it goes.
            "@min-[460px]:has-[>[data-silent]]:sr-only",
            !back && !comparing && "not-pointer-coarse:has-[>[data-silent]]:sr-only",
            // During comparison the buttons can come and go. Give the source the full
            // width on small panels so larger counts never squeeze its warnings.
            (back || comparing || reserveSource) &&
              "@max-[460px]:order-last @max-[460px]:basis-full",
            // Keep room for both warnings when the draft is older and incomplete.
            comparing && "@min-[460px]:@max-xl:min-h-12",
          )}
        />
        <div ref={setEnd} className={cn("flex items-center gap-1", toolRow)} />
        {another}
      </div>
      <div
        data-cad-frame
        className="@container relative min-h-0 flex-1 pb-(--cad-row) pl-(--cad-rail)"
      >
        <div className="absolute inset-0">
          <Below value={below}>
            <Header value={{ start, source, end }}>{children}</Header>
          </Below>
        </div>
      </div>
      <div
        ref={setBelow}
        className="flex min-h-0 max-h-[48%] flex-col px-2.5 pb-2.5 empty:hidden"
      />
    </div>
  );
}

/** Switching to touch can enlarge the buttons and shorten the rail without moving focus. */
function keepFocusedToolVisible(rail: HTMLDivElement | null) {
  if (!rail) return;
  return observeResize(rail, () => {
    rail.querySelector("button:focus")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
}

/** Reserve the Shapes bar's height even before the first edit so the tools stay put. */
export function CadToolRail({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <div className="pointer-events-none absolute top-2.5 bottom-2.5 left-2.5 pointer-coarse:left-1.5 mb-(--cad-row-height) z-10 flex flex-col justify-center">
      <div
        ref={keepFocusedToolVisible}
        role="toolbar"
        aria-label={gt`Model tools`}
        aria-orientation="vertical"
        onKeyDownCapture={moveAlong}
        className="pointer-events-auto flex min-h-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border bg-card/95 p-1 shadow-lg [scrollbar-width:none] pointer-coarse:p-0.5 pointer-coarse:[&_button]:size-11"
      >
        {children}
      </div>
    </div>
  );
}

export function ToolDivider() {
  return (
    <span aria-hidden className="my-0.75 h-px w-4 shrink-0 self-center bg-border first:hidden" />
  );
}
