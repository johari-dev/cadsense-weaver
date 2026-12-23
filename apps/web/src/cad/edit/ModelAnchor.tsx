import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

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
  readonly children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const line = useRef<SVGLineElement>(null);

  const place = useEffectEvent(() => {
    const element = box.current;
    const area = element?.offsetParent;
    if (!element || !area || !line.current) return;
    const at = props.viewer.project(props.pick.point);
    const hidden =
      at === null || at.x < 0 || at.y < 0 || at.x > area.clientWidth || at.y > area.clientHeight;
    // Kept in the page while hidden, so a half-typed size survives a turn of the camera.
    element.style.visibility = hidden ? "hidden" : "visible";
    line.current.style.visibility = element.style.visibility;
    if (hidden) return;

    const { offsetWidth: width, offsetHeight: height } = element;
    const fits = at.x + OFFSET.x + width + MARGIN <= area.clientWidth;
    const left = fits ? at.x + OFFSET.x : at.x - OFFSET.x - width;
    const x = Math.max(MARGIN, Math.min(left, area.clientWidth - width - MARGIN));
    const y = Math.max(MARGIN, Math.min(at.y + OFFSET.y, area.clientHeight - height - MARGIN));
    element.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
    line.current.setAttribute("x1", String(at.x));
    line.current.setAttribute("y1", String(at.y));
    line.current.setAttribute("x2", String(at.x < x ? x : Math.min(at.x, x + width)));
    line.current.setAttribute("y2", String(Math.max(y, Math.min(at.y, y + height))));
  });

  // Before the first paint, and never hidden until then, because a hidden field cannot take focus.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the controls after each render, because their size decides where they fit
  useLayoutEffect(() => place());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the viewer's camera, which lives outside React
  useEffect(() => props.viewer.onViewChange(() => place()), [props.viewer]);
  const { pick } = props;
  // Only a click on the model may take focus. A size that appears later, when a batch ends or the
  // agent edits the feature, must not catch what the user is typing somewhere else.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus from the model, outside React, to the size to type
  useEffect(() => {
    if (pick.kind === "face") box.current?.querySelector("input")?.focus();
  }, [pick]);

  return (
    <>
      <svg aria-hidden="true" className="absolute inset-0 size-full">
        <line ref={line} className="stroke-foreground/55" strokeWidth={1.5} />
      </svg>
      <div
        ref={box}
        className="pointer-events-auto absolute top-0 left-0 flex w-max max-w-[calc(100%-1rem)] flex-col items-start gap-1.5"
      >
        {props.children}
      </div>
    </>
  );
}
