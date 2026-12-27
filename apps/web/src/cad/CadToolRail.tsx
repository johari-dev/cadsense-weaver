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
const Beside = createContext<HTMLElement | null>(null);
const Below = createContext<HTMLElement | null>(null);

/** The assembly inspector shares the frame with the canvas and its projected marks. */
export function BesideModel({ children }: { readonly children: ReactNode }) {
  const host = use(Beside);
  return host ? createPortal(children, host) : null;
}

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
}: {
  readonly children: ReactNode;
  readonly back?: ReactNode;
  /** The way to another CAD, at the very end. */
  readonly another?: ReactNode;
  readonly comparing?: boolean;
}) {
  const [beside, setBeside] = useState<HTMLDivElement | null>(null);
  const [below, setBelow] = useState<HTMLDivElement | null>(null);
  const [start, setStart] = useState<HTMLDivElement | null>(null);
  const [source, setSource] = useState<HTMLDivElement | null>(null);
  const [end, setEnd] = useState<HTMLDivElement | null>(null);
  return (
    <div className="@container/model group/model flex h-full min-h-0 flex-1 flex-col overflow-hidden [--cad-rail:3rem] pointer-coarse:[--cad-rail:3.5rem]">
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
            // What stands below the model already is only for screen readers here. On a line of its own it
            // stays, or the model would jump whenever it goes.
            "@min-[460px]:has-[>[data-silent]]:sr-only",
            !back && !comparing && "not-pointer-coarse:has-[>[data-silent]]:sr-only",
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
      <div className="flex min-h-0 flex-1 @max-[34rem]/model:flex-col">
        <div
          data-cad-frame
          className="@container relative min-h-0 min-w-0 flex-1 pb-(--cad-row) pl-(--cad-rail)"
        >
          <div className="absolute inset-0">
            <Below value={below}>
              <Beside value={beside}>
                <Header value={{ start, source, end }}>{children}</Header>
              </Beside>
            </Below>
          </div>
        </div>
        <div
          ref={setBeside}
          data-assembly-panel
          className="my-2.5 mr-2.5 flex max-h-[calc(100%-1.25rem)] w-74 shrink-0 flex-col self-start overflow-y-auto overscroll-contain rounded-xl border bg-card/95 shadow-xl empty:hidden has-[>[data-robot-send]:only-child:empty]:hidden @max-[34rem]/model:mt-0 @max-[34rem]/model:max-h-[48%] @max-[34rem]/model:max-w-[calc(100%-1.25rem)] @max-[34rem]/model:self-end"
        />
      </div>
      <div
        ref={setBelow}
        className="flex min-h-0 max-h-[48%] flex-col px-2.5 pb-2.5 empty:hidden"
      />
    </div>
  );
}

/** Shorter panels scroll the tools, including when focus moves by keyboard. */
export function CadToolRail({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <div className="pointer-events-none absolute top-2.5 bottom-2.5 left-2.5 pointer-coarse:left-1.5 mb-(--cad-row) z-10 flex flex-col justify-center">
      <div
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
