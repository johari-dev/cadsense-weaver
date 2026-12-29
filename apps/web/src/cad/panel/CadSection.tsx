import { T, useGT } from "gt-react";
import { FlipHorizontal2Icon, SquareSplitHorizontalIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { add, cameraFrame } from "../viewer/cadCamera";
import type {
  CadSection as SectionPlane,
  CadShownModel,
  CadViewer,
} from "../viewer/cadViewerTypes";
import { CAD_NOTE_CLASS, CAD_SURFACE_CLASS } from "./surface";

const AXES = [
  { name: "X", along: [1, 0, 0] },
  { name: "Y", along: [0, 1, 0] },
  { name: "Z", along: [0, 0, 1] },
] as const;
type Axis = 0 | 1 | 2;

/** Where the model is cut. */
interface Cut {
  readonly axis: Axis;
  /** The half that is gone: beyond the cut, or before it. */
  readonly side: 1 | -1;
  /** Along the axis, in meters. */
  readonly at: number;
}

const planeOf = ({ axis, side, at }: Cut): SectionPlane => ({
  normal: add([0, 0, 0], AXES[axis].along, side),
  offset: at * side,
});
const middleOf = ({ min, max }: CadShownModel, axis: Axis) => (min[axis] + max[axis]) / 2;

/** At either end a little of the model is left, so it never vanishes. */
const END = 0.005;
function within({ min, max }: CadShownModel, axis: Axis, at: number) {
  const rest = (max[axis] - min[axis]) * END;
  return Math.min(max[axis] - rest, Math.max(min[axis] + rest, at));
}

/** A cut through the middle that takes away the half nearer to the user. */
function facing(viewer: CadViewer, along?: Axis): Cut | null {
  const [camera, model] = [viewer.camera(), viewer.model()];
  if (camera === null || model === null) return null;
  const { back } = cameraFrame(camera);
  const axis =
    along ?? ([0, 1, 2] as const).reduce((a, b) => (Math.abs(back[b]) > Math.abs(back[a]) ? b : a));
  return { axis, side: back[axis] < 0 ? -1 : 1, at: middleOf(model, axis) };
}

const UNITS = {
  in: { meters: 0.0254, digits: 3, step: 0.05 },
  mm: { meters: 0.001, digits: 1, step: 1 },
};

/** Half the arrow's length, in pixels. */
const ARROW = 52;
/** The arrow with room around it to grab it. */
const GRIP = { width: 2 * ARROW + 20, height: 28 };
/** How far it stays from the panel's border, so that it can always be reached. */
const MARGIN = 28;
/** Below this share of its true length on screen, an arrow points too much at the user to be dragged along. */
const LEVEL = 0.2;
const COMPASS = { size: 76, reach: 28 };

/**
 * Cuts the model open for as long as it is mounted, with an arrow on the model to drag the cut. It keeps
 * the cut while `viewer` is null, as in the moment between two versions of a part.
 */
export function CadSection(props: {
  readonly viewer: CadViewer | null;
  readonly unit: keyof typeof UNITS;
  /** Where to put the bar that says the model is cut. */
  readonly bar: HTMLElement | null;
  readonly onClose: () => void;
}) {
  const { viewer } = props;
  const gt = useGT();
  const { meters, digits, step } = UNITS[props.unit];
  const format = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: digits });
  const [cut, setCut] = useState<Cut | null>(() => viewer && facing(viewer));
  const subscribe = (onChange: () => void) => viewer?.onViewChange(onChange) ?? (() => {});
  const shown = useSyncExternalStore(subscribe, () => viewer?.model() ?? null);
  /** The last one, while there is none on screen. */
  const [model, setModel] = useState(shown);
  if (shown !== null && shown !== model) setModel(shown);
  if (shown !== null && viewer && cut === null) setCut(facing(viewer));
  const [dragging, setDragging] = useState(false);
  const grip = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLDivElement>(null);
  const compass = useRef<HTMLDivElement>(null);
  /** Which way the arrow points on screen, and how many pixels a meter along it is. */
  const pointing = useRef({ x: 1, y: 0, scale: 1 });
  /** The pointer that drags the arrow, where it was, and where it would put the cut without the ends. */
  const drag = useRef<{ id: number; x: number; y: number; at: number } | null>(null);
  const plane = cut && model && planeOf({ ...cut, at: within(model, cut.axis, cut.at) });

  const place = useEffectEvent(() => {
    const [camera, arrow, value, rose] = [
      viewer?.camera(),
      grip.current,
      chip.current,
      compass.current,
    ];
    const area = arrow?.offsetParent;
    if (!arrow || !area || !cut || !model) return;
    const { axis } = cut;
    const center = add(model.min, add(model.max, model.min, -1), 0.5);
    const { along } = AXES[axis];
    const on = add(center, along, within(model, axis, cut.at) - center[axis]);
    const at = viewer?.project(on);
    // Not `visibility`, which would take the keyboard's focus from it while the model is replaced.
    arrow.style.opacity = at ? "1" : "0";
    arrow.style.pointerEvents = at ? "auto" : "none";
    if (value) value.style.opacity = arrow.style.opacity;
    // Whatever is stacked at the bottom with the bar lies over the arrow and the directions.
    const stack = props.bar?.parentElement?.getBoundingClientRect().top;
    const bottom =
      stack === undefined ? area.clientHeight : stack - area.getBoundingClientRect().top;
    if (rose) rose.style.top = `${Math.max(MARGIN, bottom - COMPASS.size - 8)}px`;
    if (!camera || !at || !viewer) return;

    const small = Math.hypot(...add(model.max, model.min, -1)) * 0.01;
    const [x, y, z] = AXES.map((each) => {
      const end = viewer.project(add(on, each.along, small)) ?? at;
      return { x: (end.x - at.x) / small, y: (end.y - at.y) / small };
    }) as [Point, Point, Point];
    const [own, whole] = [
      [x, y, z][axis]!,
      Math.max(...[x, y, z].map((each) => Math.hypot(each.x, each.y))),
    ];
    const length = Math.hypot(own.x, own.y);
    pointing.current =
      length > whole * LEVEL
        ? { x: own.x / length, y: own.y / length, scale: length }
        : // Up and down stands in for toward and away from the user.
          { x: 0, y: cameraFrame(camera).back[axis] > 0 ? 1 : -1, scale: whole / 2 };
    const spot = {
      x: Math.min(area.clientWidth - MARGIN, Math.max(MARGIN, at.x)),
      y: Math.max(MARGIN, Math.min(bottom - MARGIN, at.y)),
    };
    const angle = Math.atan2(pointing.current.y, pointing.current.x);
    arrow.style.transform = `translate(${spot.x}px, ${spot.y}px) rotate(${angle}rad)`;
    if (value) {
      const x = Math.min(spot.x + 30, area.clientWidth - value.offsetWidth - 8);
      value.style.transform = `translate(${x}px, ${spot.y - 46}px)`;
    }

    const { right, up, back } = cameraFrame(camera);
    for (const [index, element] of [...(rose?.children ?? [])].entries()) {
      const name = index as Axis;
      const [toX, toY] = [right[name] * COMPASS.reach, -up[name] * COMPASS.reach];
      if (element instanceof HTMLElement) {
        element.style.transform = `translate(${toX}px, ${toY}px)`;
        element.style.zIndex = back[name] > 0 ? "1" : "0";
      }
      const line = rose?.querySelector(`line:nth-of-type(${index + 1})`);
      line?.setAttribute("x2", String(toX));
      line?.setAttribute("y2", String(toY));
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts the arrow where the model is drawn, before the first paint and after each change of the cut
  useLayoutEffect(() => place());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the viewer's camera, which lives outside React
  useEffect(() => viewer?.onViewChange(() => place()), [viewer]);

  const { bar } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notes and cards of other components come and go around the bar
  useEffect(() => {
    const stack = bar?.parentElement;
    // Its height, and that of what is below it.
    if (stack?.parentElement) return observeResize([stack, stack.parentElement], () => place());
  }, [bar]);
  const hasArrow = cut !== null && model !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the model zooms under the arrow too, and React's own listener could not keep the page from zooming as well
  useEffect(() => {
    const arrow = hasArrow ? grip.current : null;
    if (!arrow || !viewer) return;
    const zoom = (event: WheelEvent) => {
      event.preventDefault();
      viewer.canvas.dispatchEvent(new WheelEvent("wheel", event));
    };
    arrow.addEventListener("wheel", zoom, { passive: false });
    return () => arrow.removeEventListener("wheel", zoom);
  }, [viewer, hasArrow]);

  const [nx, ny, nz] = plane?.normal ?? [0, 0, 0];
  const offset = plane?.offset ?? null;
  /** The viewer with this cut, and where this panel holds it. */
  const latest = useRef<{ viewer: CadViewer; home: Element | null } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React
  useEffect(() => {
    if (!viewer || offset === null) return;
    latest.current = { viewer, home: viewer.canvas.parentElement };
    viewer.setSection({ normal: [nx, ny, nz], offset });
  }, [viewer, nx, ny, nz, offset]);
  // Not whenever the viewer is away for a moment, or the model would flash whole.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the model is whole again once this tool is gone
  useEffect(
    () => () => {
      const { viewer, home } = latest.current ?? {};
      // A popped-out thread can have the viewer by now, with a cut of its own. And after a switch of
      // threads the page may still show the hidden canvas, whose next model starts whole anyway.
      const isHere = viewer?.canvas.parentElement === home;
      if (isHere && viewer?.canvas.style.visibility !== "hidden") viewer?.setSection(null);
    },
    [],
  );

  if (cut === null || model === null) return null;
  const { axis } = cut;
  /** Where it is on this model, which can be smaller than the one it was put on. */
  const now = within(model, axis, cut.at);
  const moveTo = (at: number) => setCut({ ...cut, at: within(model, axis, at) });
  const inUnits = (value: number) => value / meters;
  const moved = inUnits(now - middleOf(model, axis));
  const value = `${format.format(Math.abs(moved))} ${props.unit}`;

  const press = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current !== null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, at: now };
    setDragging(true);
  };
  const drop = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  };
  const pull = (event: PointerEvent<HTMLDivElement>) => {
    const last = drag.current;
    if (last?.id !== event.pointerId) return;
    // Released where the page could not see it.
    if (event.buttons === 0) return drop(event);
    const { x, y, scale } = pointing.current;
    const along = (event.clientX - last.x) * x + (event.clientY - last.y) * y;
    const at = last.at + along / scale;
    drag.current = { id: last.id, x: event.clientX, y: event.clientY, at };
    moveTo(at);
  };
  const nudge = (event: KeyboardEvent<HTMLDivElement>) => {
    const steps = {
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowLeft: -1,
      ArrowDown: -1,
      PageUp: 10,
      PageDown: -10,
      Home: -Infinity,
      End: Infinity,
    }[event.key];
    if (!viewer || steps === undefined) return;
    event.preventDefault();
    moveTo(now + steps * step * meters);
  };

  return (
    <>
      <div
        ref={compass}
        role="group"
        aria-label={gt`Direction of the cut`}
        className="absolute left-2.5 ml-(--cad-rail) isolate grid *:[grid-area:1/1] [translate:calc(0px-var(--cad-slide,0px))] motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out"
        style={{ width: COMPASS.size, height: COMPASS.size }}
      >
        {AXES.map(({ name }, index) => (
          <button
            key={name}
            type="button"
            // Not `disabled`, which would take the keyboard's focus from it while the model is replaced.
            aria-disabled={viewer === null}
            aria-pressed={index === axis}
            aria-label={gt`Cut across ${{ name }}`}
            className={cn(
              "pointer-events-auto relative m-auto grid size-4.5 cursor-pointer place-items-center rounded-full border text-3xs font-semibold outline-none after:absolute after:-inset-0.75 after:rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              index === axis
                ? "border-info bg-info text-white"
                : "border-input bg-popover text-muted-foreground hover:text-foreground",
            )}
            onClick={() => {
              if (index !== axis && viewer) setCut(facing(viewer, index as Axis));
            }}
          >
            {name}
          </button>
        ))}
        <svg
          aria-hidden
          viewBox={`${-COMPASS.size / 2} ${-COMPASS.size / 2} ${COMPASS.size} ${COMPASS.size}`}
          className="-z-1"
        >
          {AXES.map(({ name }, index) => (
            <line
              key={name}
              strokeWidth={index === axis ? 2 : 1.5}
              className={index === axis ? "stroke-info" : "stroke-muted-foreground"}
            />
          ))}
        </svg>
      </div>
      <div
        ref={grip}
        role="slider"
        tabIndex={0}
        aria-label={gt`Position of the cut`}
        aria-valuemin={inUnits(model.min[axis] - middleOf(model, axis))}
        aria-valuemax={inUnits(model.max[axis] - middleOf(model, axis))}
        aria-valuenow={moved}
        aria-valuetext={`${format.format(moved)} ${props.unit}`}
        className={cn(
          "group absolute top-0 left-0 touch-none outline-none",
          dragging ? "cursor-grabbing" : "cursor-grab",
        )}
        // Around its middle, which `place` puts on the cut.
        style={{ ...GRIP, margin: `${-GRIP.height / 2}px 0 0 ${-GRIP.width / 2}px` }}
        onPointerDown={press}
        onPointerMove={pull}
        onPointerUp={drop}
        onPointerCancel={drop}
        onKeyDown={nudge}
      >
        <svg
          aria-hidden
          viewBox={`${-GRIP.width / 2} ${-GRIP.height / 2} ${GRIP.width} ${GRIP.height}`}
          fill="none"
          className="size-full"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {[
            ["stroke-black/70", 6],
            ["stroke-white", 2.5],
          ].map(([stroke, width]) => (
            <path
              key={stroke}
              className={String(stroke)}
              strokeWidth={width}
              d={`M${-ARROW} 0H${ARROW}M${ARROW - 9} -6L${ARROW} 0L${ARROW - 9} 6M${9 - ARROW} -6L${-ARROW} 0L${9 - ARROW} 6`}
            />
          ))}
          <circle
            r={7}
            strokeWidth={2.5}
            className="fill-info stroke-white group-focus-visible:fill-foreground"
          />
        </svg>
      </div>
      {dragging ? (
        <div
          ref={chip}
          aria-hidden
          className={cn(
            CAD_SURFACE_CLASS,
            "absolute top-0 left-0 px-2 py-0.5 font-medium whitespace-nowrap tabular-nums",
          )}
        >
          {value}
        </div>
      ) : null}
      {props.bar === null
        ? null
        : createPortal(
            <>
              {model.hasUnknownBodies ? (
                <p role="status" className={CAD_NOTE_CLASS}>
                  <T>Parts look hollow until the next change from Onshape.</T>
                </p>
              ) : null}
              <div
                role="group"
                aria-label={gt`Section`}
                className={cn(
                  CAD_SURFACE_CLASS,
                  "pointer-events-auto flex h-8 items-center gap-1 pr-1 pl-2.5 font-medium",
                )}
              >
                <SquareSplitHorizontalIcon aria-hidden className="size-3.5" />
                <span className="mr-1 whitespace-nowrap tabular-nums">{gt`Cut ${{ value }}`}</span>
                <SharedTooltipTrigger
                  label={gt`Turn around`}
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-disabled={viewer === null}
                      aria-label={gt`Turn around`}
                      onClick={() => {
                        if (!viewer || !plane) return;
                        viewer.lookAcross(plane.normal);
                        setCut({ ...cut, side: cut.side === 1 ? -1 : 1 });
                      }}
                    >
                      <FlipHorizontal2Icon aria-hidden />
                    </Button>
                  }
                />
                <SharedTooltipTrigger
                  label={gt`Close`}
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Close section`}
                      onClick={props.onClose}
                    >
                      <XIcon aria-hidden />
                    </Button>
                  }
                />
              </div>
            </>,
            props.bar,
          )}
    </>
  );
}

interface Point {
  readonly x: number;
  readonly y: number;
}
