import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { moveAlong } from "./moveAlong";

/** Let the viewer fit the entire model beside the rail. Keep the same framing while tools load
 * or a comparison temporarily hides them. Only the viewer and its overlays share these coordinates. */
export function CadModelArea({ children }: { readonly children: ReactNode }) {
  return (
    <div className="h-full min-h-0 flex-1 overflow-hidden pl-(--cad-rail) [--cad-rail:3rem] pointer-coarse:[--cad-rail:3.5rem]">
      <div className="@container relative h-full">{children}</div>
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
