import { useGT } from "gt-react";
import { type LucideIcon } from "lucide-react";
import { createContext, type MouseEventHandler, type ReactNode, use, useState } from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";

import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";

import { moveAlong } from "./moveAlong";

type Position = "start" | "source" | "end";
const Header = createContext<Record<Position, HTMLElement | null> | null>(null);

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
  readonly icon: LucideIcon;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
  readonly expanded?: boolean;
  readonly controls?: string | undefined;
}) {
  const Icon = props.icon;
  return (
    <SharedTooltipTrigger
      label={props.label}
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
          <Icon aria-hidden />
          {props.children}
        </Button>
      }
    />
  );
}

/** The canvas fits below the header and beside the rail. Its overlays share those same coordinates. */
export function CadModelArea({
  children,
  back,
  another,
  comparing,
}: {
  readonly children: ReactNode;
  readonly back?: ReactNode;
  /** The way to another CAD, at the very end. */
  readonly another?: ReactNode;
  readonly comparing?: boolean;
}) {
  const [start, setStart] = useState<HTMLDivElement | null>(null);
  const [source, setSource] = useState<HTMLDivElement | null>(null);
  const [end, setEnd] = useState<HTMLDivElement | null>(null);
  return (
    <div className="@container flex h-full min-h-0 flex-1 flex-col overflow-hidden [--cad-rail:3rem] pointer-coarse:[--cad-rail:3.5rem]">
      <div className="hidden min-h-11 tabular-nums shrink-0 flex-wrap items-center justify-end gap-x-1 border-b px-2 py-1 has-[>div:not(:empty),>button]:flex">
        {/* Holding a milestone can hide every button. Keep their row in place. */}
        <div
          ref={setStart}
          className="me-auto flex min-h-7 items-center gap-0.5 pointer-coarse:min-h-11"
        >
          {back}
        </div>
        <div
          ref={setSource}
          className={cn(
            "flex min-h-8 min-w-0 flex-1 justify-center empty:hidden pointer-coarse:@max-[460px]:order-last pointer-coarse:@max-[460px]:basis-full",
            // During comparison the buttons can come and go. Give the source the full
            // width on small panels so larger counts never squeeze its warnings.
            (back || comparing) && "@max-[460px]:order-last @max-[460px]:basis-full",
            // Keep room for both warnings when the draft is older and incomplete.
            comparing && "@min-[460px]:@max-xl:min-h-12",
          )}
        />
        <div ref={setEnd} className="flex items-center gap-1" />
        {another}
      </div>
      <div className="min-h-0 flex-1 pl-(--cad-rail)">
        <div className="@container relative h-full">
          <Header value={{ start, source, end }}>{children}</Header>
        </div>
      </div>
    </div>
  );
}

/** The top row stays clear. Shorter panels scroll the tools, including when focus moves by keyboard. */
export function CadToolRail({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <div className="pointer-events-none absolute top-12 bottom-2.5 left-2.5 pointer-coarse:left-1.5 -ml-(--cad-rail) z-10 flex flex-col justify-center">
      <div
        role="toolbar"
        aria-label={gt`Model tools`}
        aria-orientation="vertical"
        onKeyDownCapture={moveAlong}
        className="pointer-events-auto flex min-h-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border bg-card/92 p-1 shadow-xl [scrollbar-width:none] pointer-coarse:p-0.5 pointer-coarse:[&_button]:size-11"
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
