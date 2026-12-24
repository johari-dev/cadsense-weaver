import { T, useGT } from "gt-react";
import { RotateCwIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "../../components/ui/button";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { add } from "../viewer/cadCamera";
import type { CadViewer } from "../viewer/cadViewerTypes";
import { type Direction, DIRECTIONS, millimetersIn, type MovePart } from "./movePart";

const EACH = [0, 1, 2] as const;
/** Pixels from the middle of the part to the tip, and how much of that is free around the middle. */
const ARROW = { tip: 74, tail: 16, height: 26 };
/** Below this share of its true length on screen, an arrow points too much at the user to be dragged along. */
const LEVEL = 0.2;
/** Moves in whole millimeters while it is dragged. The number field takes any. */
const STEP = 0.001;

/** What a move along each direction is called, for a part that moves along it. */
function useDirectionNames() {
  const gt = useGT();
  return [
    gt({ context: "a direction to move a part in" })`Right`,
    gt({ context: "a direction to move a part in" })`Back`,
    gt({ context: "a direction to move a part in" })`Up`,
  ] as const;
}

/** Three arrows on the model, one for each direction, to drag the part along. */
export function MoveArrows(props: { readonly viewer: CadViewer; readonly move: MovePart }) {
  const { viewer, move } = props;
  const gt = useGT();
  const names = useDirectionNames();
  const arrows = useRef<Array<HTMLDivElement | null>>([]);
  /** Which way each points on screen, and how many pixels a meter along it is. */
  const pointing = useRef(EACH.map(() => ({ x: 1, y: 0, scale: 1 })));
  /** The pointer that drags, where it was, where the part was then, and how far it has pulled it. */
  const drag = useRef<{
    readonly id: number;
    readonly x: number;
    readonly y: number;
    readonly start: MovePart["place"];
    readonly by: number;
  } | null>(null);
  const [dragging, setDragging] = useState<Direction | null>(null);

  const place = useEffectEvent(() => {
    const from = viewer.project(move.middle);
    const model = viewer.model();
    const small = model === null ? 0.01 : Math.hypot(...add(model.max, model.min, -1)) * 0.01;
    const ends = DIRECTIONS.map((along) => {
      const end = viewer.project(add(move.middle, along, small));
      return from && end ? { x: (end.x - from.x) / small, y: (end.y - from.y) / small } : null;
    });
    const longest = Math.max(...ends.map((end) => (end ? Math.hypot(end.x, end.y) : 0)));
    for (const at of EACH) {
      const [arrow, end] = [arrows.current[at], ends[at]];
      if (!arrow) continue;
      const length = end ? Math.hypot(end.x, end.y) : 0;
      const isLevel = from !== null && length > longest * LEVEL;
      // One that is being dragged stays, or the pointer would let go of it.
      const isShown = isLevel || (from !== null && drag.current !== null && dragging === at);
      // Not `visibility`, which would take the keyboard's focus from it.
      arrow.style.opacity = isShown ? "1" : "0";
      arrow.style.pointerEvents = isShown ? "auto" : "none";
      arrow.setAttribute("aria-disabled", String(!isShown));
      if (!from || !end || !isLevel) continue;
      pointing.current[at] = { x: end.x / length, y: end.y / length, scale: length };
      const angle = Math.atan2(end.y, end.x);
      arrow.style.transform = `translate(${from.x}px, ${from.y}px) rotate(${angle}rad)`;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts the arrows where the model is drawn, before the first paint and after each move
  useLayoutEffect(() => place());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the viewer's camera, which lives outside React
  useEffect(() => viewer.onViewChange(() => place()), [viewer]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the model zooms under the arrows too, and React's own listener could not keep the page from zooming as well
  useEffect(() => {
    const zoom = (event: WheelEvent) => {
      event.preventDefault();
      viewer.canvas.dispatchEvent(new WheelEvent("wheel", event));
    };
    const all = arrows.current.filter((arrow) => arrow !== null);
    for (const arrow of all) arrow.addEventListener("wheel", zoom, { passive: false });
    return () => {
      for (const arrow of all) arrow.removeEventListener("wheel", zoom);
    };
  }, [viewer]);

  const byAlong = (at: Direction) => (at === move.direction ? move.by : 0);
  const press = (at: Direction) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current !== null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const { clientX: x, clientY: y, pointerId: id } = event;
    drag.current = { id, x, y, start: move.place, by: 0 };
    setDragging(at);
  };
  const drop = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(null);
    move.drop();
  };
  const pull = (at: Direction) => (event: PointerEvent<HTMLDivElement>) => {
    const last = drag.current;
    if (last?.id !== event.pointerId) return;
    // Released where the page could not see it.
    if (event.buttons === 0) return drop(event);
    const { x, y, scale } = pointing.current[at]!;
    const along = (event.clientX - last.x) * x + (event.clientY - last.y) * y;
    const by = last.by + along / scale;
    drag.current = { ...last, x: event.clientX, y: event.clientY, by };
    move.drag(at, last.start, Math.round(by / STEP) * STEP);
  };
  const nudge = (at: Direction) => (event: KeyboardEvent<HTMLDivElement>) => {
    const steps = {
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowLeft: -1,
      ArrowDown: -1,
      PageUp: 10,
      PageDown: -10,
    }[event.key];
    if (steps === undefined) return;
    event.preventDefault();
    move.nudge(at, steps * STEP);
  };
  return EACH.map((at) => (
    <div
      key={at}
      ref={(arrow) => {
        arrows.current[at] = arrow;
      }}
      role="slider"
      tabIndex={0}
      aria-label={gt`Move ${{ direction: names[at] }}`}
      aria-valuenow={Math.round(byAlong(at) * 1_000)}
      aria-valuetext={`${Math.round(byAlong(at) * 1_000)} mm`}
      className={cn(
        "group pointer-events-auto absolute top-0 left-0 origin-[0_50%] touch-none outline-none",
        dragging === at ? "cursor-grabbing" : "cursor-grab",
      )}
      style={{ width: ARROW.tip + 8, height: ARROW.height, marginTop: -ARROW.height / 2 }}
      onPointerDown={press(at)}
      onPointerMove={pull(at)}
      onPointerUp={drop}
      onPointerCancel={drop}
      onKeyDown={nudge(at)}
    >
      <svg
        aria-hidden
        viewBox={`0 ${-ARROW.height / 2} ${ARROW.tip + 8} ${ARROW.height}`}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-full"
      >
        {[
          ["stroke-black/70", 7],
          [at === move.direction ? "stroke-info" : "stroke-white", 3],
        ].map(([stroke, width]) => (
          <path
            key={stroke}
            strokeWidth={width}
            className={cn(String(stroke), "group-focus-visible:stroke-foreground")}
            d={`M${ARROW.tail} 0H${ARROW.tip}M${ARROW.tip - 9} -6L${ARROW.tip} 0L${ARROW.tip - 9} 6`}
          />
        ))}
      </svg>
    </div>
  ));
}

/** The same as a number, for a move to the point, and a quarter turn. */
export function MoveRow(props: { readonly move: MovePart; readonly onDone: () => void }) {
  const { move } = props;
  const gt = useGT();
  const names = useDirectionNames();
  const id = useId();
  const format = new Intl.NumberFormat(useFormattingLocale(), {
    maximumFractionDigits: 2,
    useGrouping: false,
  });
  /** What the user types, null while the field shows where the part is. */
  const [text, setText] = useState<string | null>(null);
  const value = text === null ? null : millimetersIn(text);
  const save = () => {
    if (value !== null) move.moveTo(value / 1_000);
    setText(null);
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
      <div role="radiogroup" aria-label={gt`Direction`} className="flex rounded-md border p-0.5">
        {EACH.map((at) => (
          <button
            key={at}
            type="button"
            role="radio"
            aria-checked={at === move.direction}
            onClick={() => {
              setText(null);
              move.setDirection(at);
            }}
            className={cn(
              "h-5.5 rounded px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              at === move.direction ? "bg-accent font-medium" : "text-muted-foreground",
            )}
          >
            {names[at]}
          </button>
        ))}
      </div>
      <label htmlFor={id} className="sr-only">
        {gt`Moved ${{ direction: names[move.direction] }}, in millimeters`}
      </label>
      <span className="flex items-center gap-1">
        <input
          id={id}
          inputMode="decimal"
          value={text ?? format.format(move.by * 1_000)}
          aria-invalid={text !== null && value === null}
          onChange={(event) => setText(event.target.value)}
          onFocus={(event) => event.target.select()}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") save();
            if (event.key !== "Escape" || text === null) return;
            // Only what was typed is dropped, and the panel hears nothing of it.
            event.preventDefault();
            event.stopPropagation();
            setText(null);
          }}
          className="h-6.5 w-16 rounded-md border bg-transparent px-1.5 text-right tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-invalid:border-destructive"
        />
        <span className="text-muted-foreground">mm</span>
      </span>
      <Button size="xs" variant="outline" onClick={move.turn}>
        <RotateCwIcon aria-hidden />
        <T>Turn 90°</T>
      </Button>
      <span className="flex-1" />
      <Button size="xs" onClick={props.onDone}>
        <T>Done</T>
      </Button>
    </div>
  );
}
