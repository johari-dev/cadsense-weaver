import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { cn } from "../../lib/utils";
import type { CadEditPick, CadEditViewer } from "./cadEditing";

/** From the picked spot to the top left of its controls, as in the design. */
const OFFSET = { x: 40, y: -46 };
const MARGIN = 8;

/**
 * Keeps its children beside a spot on the model, joined to it by a line. The camera moves far more
 * often than React should render, so this writes positions straight to the elements.
 */
export function ModelAnchor(props: {
  readonly viewer: CadEditViewer;
  readonly pick: CadEditPick;
  /**
   * The click that opened this. The controls stay beside it and take focus once, while only the mark
   * follows the pick. A half-typed position can be far off screen, and hidden controls lose focus.
   */
  readonly click: CadEditPick;
  /** Nothing in it can be pressed, so clicks go through it to the model. */
  readonly passive?: boolean;
  readonly children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const line = useRef<SVGLineElement>(null);
  const spot = useRef<SVGCircleElement>(null);

  const place = useEffectEvent(() => {
    const element = box.current;
    const bounds = element?.offsetParent;
    const area = bounds?.parentElement;
    if (!element || !bounds || !area || !line.current || !spot.current) return;
    const isOnScreen = (spotAt: ReturnType<CadEditViewer["project"]>) =>
      spotAt !== null &&
      spotAt.x >= 0 &&
      spotAt.y >= 0 &&
      spotAt.x <= area.clientWidth &&
      spotAt.y <= area.clientHeight;
    const at = props.viewer.project(props.click.point);
    const marked = props.viewer.project(props.pick.point);
    const isShown = at !== null && isOnScreen(at);
    const isMarked = isShown && marked !== null && isOnScreen(marked);
    // Kept in the page while hidden, so a half-typed size survives a turn of the camera.
    element.style.visibility = isShown ? "visible" : "hidden";
    line.current.style.visibility = isMarked ? "visible" : "hidden";
    spot.current.style.visibility = line.current.style.visibility;
    if (!isShown) return;

    const { offsetWidth: width, offsetHeight: height } = element;
    const fits = at.x + OFFSET.x + width + MARGIN <= area.clientWidth;
    const left = fits ? at.x + OFFSET.x : at.x - OFFSET.x - width;
    const start = area.clientWidth - bounds.clientWidth;
    const x = Math.max(start + MARGIN, Math.min(left, area.clientWidth - width - MARGIN));
    const y = Math.max(MARGIN, Math.min(at.y + OFFSET.y, bounds.clientHeight - height - MARGIN));
    element.style.translate = `${Math.round(x - start)}px ${Math.round(y)}px`;
    if (!isMarked) return;
    spot.current.setAttribute("cx", String(marked.x));
    spot.current.setAttribute("cy", String(marked.y));
    line.current.setAttribute("x1", String(marked.x));
    line.current.setAttribute("y1", String(marked.y));
    line.current.setAttribute("x2", String(Math.max(x, Math.min(marked.x, x + width))));
    line.current.setAttribute("y2", String(Math.max(y, Math.min(marked.y, y + height))));
  });

  // Before the first paint, and never hidden until then, because a hidden field cannot take focus.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the controls after each render, because their size decides where they fit
  useLayoutEffect(() => place());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the viewer's camera, which lives outside React
  useEffect(() => props.viewer.onViewChange(() => place()), [props.viewer]);
  const { click } = props;
  // Only a click on the model may take focus. A size that appears later, when a batch ends or the
  // agent edits the feature, must not catch what the user is typing somewhere else.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus from the model, outside React, to the size to type
  useEffect(() => {
    if (click.kind !== "part") box.current?.querySelector("input")?.focus();
  }, [click]);

  return (
    <>
      <svg aria-hidden="true" className="absolute inset-0 size-full">
        <line ref={line} className="stroke-foreground/55" strokeWidth={1.5} />
        <circle ref={spot} className="fill-primary stroke-white" r={3.5} strokeWidth={1.5} />
      </svg>
      <div className="absolute inset-0 mb-(--cad-row) ml-(--cad-rail)">
        <div
          ref={box}
          className={cn(
            "absolute top-0 left-0 flex w-max max-w-[calc(100%-1rem)] flex-col items-start gap-1.5",
            !props.passive && "pointer-events-auto",
          )}
        >
          {props.children}
        </div>
      </div>
    </>
  );
}
