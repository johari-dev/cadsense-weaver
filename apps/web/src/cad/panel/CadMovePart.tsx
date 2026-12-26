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
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { add } from "../viewer/cadCamera";
import type { CadViewer, Vec3 } from "../viewer/cadViewerTypes";
import { panelStepOf } from "../panelKeys";
import { type Direction, DIRECTIONS, millimetersIn, type MovePart } from "./movePart";

const EACH = [0, 1, 2] as const;
/** Pixels from the middle of the part to the tip, and how much of that is free around the middle. */
const ARROW = { tip: 74, tail: 16, height: 26 };
/** Below this share of its true length on screen, an arrow points too much at the user to be dragged along. */
const LEVEL = 0.2;
/** Moves in whole millimeters while it is dragged. The number field takes any. */
const STEP = 0.001;

/** What the sliders say their ends are, in millimeters. The field takes no more either. */
const FARTHEST = 100_000;

/**
 * How far a point goes along a direction when its picture goes by `x` and `y` pixels, as far as the line
 * it moves on lets it. Null when that line points too much at the user, or ends before there.
 */
function pulledAlong(viewer: CadViewer, point: Vec3, along: Vec3, x: number, y: number) {
  const step = shortStep(viewer, point);
  const [from, one, two] = [0, step, 2 * step].map((by) => viewer.project(add(point, along, by)));
  if (!from || !one || !two) return null;
  const first = Math.hypot(one.x - from.x, one.y - from.y);
  if (first === 0) return null;
  const on = (to: { readonly x: number; readonly y: number }) =>
    (to.x * (one.x - from.x) + to.y * (one.y - from.y)) / first;
  const second = on({ x: two.x - from.x, y: two.y - from.y });
  // Steps of one length get shorter on screen the farther away they are.
  const shrink = (2 * first - second) / (2 * (second - first));
  const wanted = on({ x, y });
  const left = first * (1 + shrink) - shrink * wanted;
  return left > first * 1e-3 ? (step * wanted) / left : null;
}

/** Two of them from the point stay in front of the camera, whichever way they go. In meters. */
function shortStep(viewer: CadViewer, point: Vec3) {
  const model = viewer.model();
  let step = model === null ? 0.01 : Math.hypot(...add(model.max, model.min, -1)) * 0.01;
  const isShort = () =>
    DIRECTIONS.every((along) => viewer.project(add(point, along, 2 * step)) !== null);
  // As close as the camera gets, a few of these are enough.
  for (let tries = 0; tries < 8 && !isShort(); tries++) step /= 4;
  return step;
}

/** Where a part's middle is on screen, and which way each direction goes from there, in pixels for a meter. */
function axesOnScreen(viewer: CadViewer, middle: Vec3) {
  const from = viewer.project(middle);
  if (from === null) return null;
  const small = shortStep(viewer, middle);
  const ends = DIRECTIONS.map((along) => {
    const end = viewer.project(add(middle, along, small));
    const [x, y] = end ? [(end.x - from.x) / small, (end.y - from.y) / small] : [0, 0];
    return { x, y, length: Math.hypot(x, y) };
  });
  const longest = Math.max(...ends.map(({ length }) => length));
  return { from, ends: ends.map((end) => ({ ...end, isLevel: end.length > longest * LEVEL })) };
}

/** What a move along each direction is called, for a part that moves along it. */
function useDirectionNames() {
  const gt = useGT();
  return [
    gt({ context: "a direction to move a part in" })`Right`,
    gt({ context: "a direction to move a part in" })`Back`,
    gt({ context: "a direction to move a part in" })`Up`,
  ] as const;
}

/** Millimeters as the user writes them. */
const useMillimeters = () =>
  new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 2, useGrouping: false });

/** Three arrows on the model, one for each direction, to drag the part along. */
export function MoveArrows(props: { readonly viewer: CadViewer; readonly move: MovePart }) {
  const { viewer, move } = props;
  const gt = useGT();
  const names = useDirectionNames();
  const format = useMillimeters();
  const arrows = useRef<Array<HTMLDivElement | null>>([]);
  /** The pointer that drags, where it went down, and how far it has pulled the part. */
  const drag = useRef<{
    readonly id: number;
    readonly x: number;
    readonly y: number;
    /**
     * Where the part was at the first move, by which time a number that was still being typed counts too,
     * and how far from its middle the pointer holds it on screen.
     */
    readonly held: {
      readonly start: MovePart["place"];
      readonly x: number;
      readonly y: number;
    } | null;
    readonly by: number;
  } | null>(null);
  const [dragging, setDragging] = useState<Direction | null>(null);

  const place = useEffectEvent(() => {
    const axes = axesOnScreen(viewer, move.middleOf(move.place));
    for (const at of EACH) {
      const arrow = arrows.current[at];
      if (!arrow) continue;
      const end = axes?.ends[at];
      // One that is being dragged stays, or the pointer would let go of it.
      const isShown =
        end?.isLevel === true || (axes !== null && drag.current !== null && dragging === at);
      // Not `visibility`, which would take the keyboard's focus from it.
      arrow.style.opacity = isShown ? "1" : "0";
      arrow.style.pointerEvents = isShown ? "auto" : "none";
      arrow.setAttribute("aria-disabled", String(!isShown));
      // The field moves the part along that direction too.
      arrow.tabIndex = isShown ? 0 : -1;
      if (axes === null || !end?.isLevel) continue;
      const { from } = axes;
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
      // The part would no longer be where the user holds it.
      if (drag.current !== null) return;
      viewer.canvas.dispatchEvent(new WheelEvent("wheel", event));
    };
    const all = arrows.current.filter((arrow) => arrow !== null);
    for (const arrow of all) arrow.addEventListener("wheel", zoom, { passive: false });
    return () => {
      for (const arrow of all) arrow.removeEventListener("wheel", zoom);
    };
  }, [viewer]);

  const cancel = () => {
    if (drag.current === null) return;
    drag.current = null;
    setDragging(null);
    move.cancel();
  };
  /** Another finger on an arrow has no say in it. */
  const lose = ({ pointerId }: PointerEvent) => {
    if (drag.current?.id === pointerId) cancel();
  };
  const cancelAtEnd = useEffectEvent(cancel);
  /** Another one than the global when the thread is popped out. */
  const page = useOwnerWindow();
  const letGo = useEffectEvent((event: globalThis.PointerEvent) => {
    if (drag.current !== null && drag.current.id !== event.pointerId) cancel();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a second finger anywhere can turn the view, and the arrows can go while one is held, as when the next file of the robot loads
  useEffect(() => {
    page.addEventListener("pointerdown", letGo, true);
    return () => {
      page.removeEventListener("pointerdown", letGo, true);
      cancelAtEnd();
    };
  }, [page]);
  const press = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current !== null) return;
    // What the user was typing counts first.
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const { clientX: x, clientY: y, pointerId: id } = event;
    drag.current = { id, x, y, held: null, by: 0 };
  };
  /** Takes the part along to where the pointer is. */
  const pull = (at: Direction, event: PointerEvent<HTMLDivElement>) => {
    const last = drag.current;
    if (last?.id !== event.pointerId) return null;
    const start = last.held?.start ?? move.place;
    const middle = move.middleOf(start);
    const axes = axesOnScreen(viewer, middle);
    // The view has turned so far that a pixel would be a long way.
    if (axes === null || !axes.ends[at]!.isLevel) {
      cancel();
      return null;
    }
    const now = axes.from;
    const held = last.held ?? { start, x: last.x - now.x, y: last.y - now.y };
    // From where the part would be on screen by now without the drag, as the view can have moved under it.
    const [x, y] = [event.clientX - held.x - now.x, event.clientY - held.y - now.y];
    const pulled = pulledAlong(viewer, middle, DIRECTIONS[at], x, y);
    const by = pulled === null ? last.by : Math.round(pulled / STEP) * STEP;
    drag.current = { ...last, held, by };
    return { start, by };
  };
  const follow = (at: Direction) => (event: PointerEvent<HTMLDivElement>) => {
    // Released where the page could not see it.
    if (event.buttons === 0) return lose(event);
    const now = pull(at, event);
    if (now === null) return;
    setDragging(at);
    move.drag(at, now.start, now.by);
  };
  const drop = (at: Direction) => (event: PointerEvent<HTMLDivElement>) => {
    const now = pull(at, event);
    if (now === null) return;
    drag.current = null;
    setDragging(null);
    move.drop(at, now.start, now.by);
  };
  const nudge = (at: Direction) => (event: KeyboardEvent<HTMLDivElement>) => {
    if (drag.current !== null) {
      // It is not over yet, so an undo is of this drag. Tab must not take the focus from the arrow.
      event.preventDefault();
      const isUndo = panelStepOf(event.nativeEvent) === "undo" && !event.repeat;
      if (isUndo || event.key === "Escape") cancel();
      return;
    }
    const steps = {
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowLeft: -1,
      ArrowDown: -1,
      PageUp: 10,
      PageDown: -10,
    }[event.key];
    if (steps === undefined || event.currentTarget.ariaDisabled === "true") return;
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
      aria-valuemin={-FARTHEST}
      aria-valuemax={FARTHEST}
      aria-valuenow={move.by(at) * 1_000}
      aria-valuetext={`${format.format(move.by(at) * 1_000)} mm`}
      className={cn(
        "group pointer-events-auto absolute top-0 left-0 origin-[0_50%] touch-none outline-none",
        dragging === at ? "cursor-grabbing" : "cursor-grab",
      )}
      style={{ width: ARROW.tip + 8, height: ARROW.height, marginTop: -ARROW.height / 2 }}
      onPointerDown={press}
      onPointerMove={follow(at)}
      onPointerUp={drop(at)}
      onPointerCancel={lose}
      // After a drop too, when there is nothing left to cancel.
      onLostPointerCapture={lose}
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
  const format = useMillimeters();
  /** What the user types, and where the part was when they began. Null while the field shows where it is. */
  const [typed, setTyped] = useState<{
    readonly text: string;
    readonly seen: MovePart["place"];
  } | null>(null);
  const value = typed === null ? null : millimetersIn(typed.text);
  const save = () => {
    if (typed !== null && value !== null) move.moveTo(typed.seen, value / 1_000);
    setTyped(null);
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
              setTyped(null);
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
          // Then the undo key is for the move, and not for the text.
          data-saved={typed === null ? "" : undefined}
          inputMode="decimal"
          value={typed?.text ?? format.format(move.by(move.direction) * 1_000)}
          aria-invalid={typed !== null && value === null}
          onChange={(event) =>
            setTyped({ text: event.target.value, seen: typed?.seen ?? move.place })
          }
          onFocus={(event) => event.target.select()}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") save();
            if (event.key !== "Escape" || typed === null) return;
            // Only what was typed is dropped, and the panel hears nothing of it.
            event.preventDefault();
            event.stopPropagation();
            setTyped(null);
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
