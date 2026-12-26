import { ArrowUpIcon, LassoIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";

import type { CadEditFound, CadEditSpot, CadEditViewer, ScreenPoint } from "./cadEditing";

/** Closer points add nothing to the outline. */
const STEP_PX = 3;
/** A smaller area is a slip of the pointer. */
const MIN_AREA_PX = 12;
/** Any two spots that no turn, move or zoom leaves both in place. */
const VIEW_MARKS = [
  [0, 0, 0],
  [0.1, 0.2, 0.3],
] as const;

/** What is in a circled area, and where. No spots when only the place could not be read. */
export interface CadCircled {
  readonly found: ReadonlyArray<CadEditFound>;
  readonly spots: ReadonlyArray<CadEditSpot>;
}

type Search =
  | { readonly state: "searching" }
  | ({ readonly state: "found" } & CadCircled)
  | { readonly state: "failed" };

const pathOf = (outline: ReadonlyArray<ScreenPoint>) =>
  outline.length === 0 ? "" : `M${outline.map(({ x, y }) => `${x} ${y}`).join("L")}Z`;

const isArea = (outline: ReadonlyArray<ScreenPoint>) => {
  const size = (axis: keyof ScreenPoint) => {
    const values = outline.map((point) => point[axis]);
    return Math.max(...values) - Math.min(...values);
  };
  return size("x") >= MIN_AREA_PX && size("y") >= MIN_AREA_PX;
};

/**
 * Lets the user draw around part of the model and write a request about it. It takes every click on
 * the model while it is mounted.
 */
export function CadCircle(props: {
  readonly viewer: CadEditViewer;
  /** Puts the request in the chat box. False when it could not, and the request stays here. */
  readonly onAsk: (circled: CadCircled, request: string) => boolean;
  readonly onClose: () => void;
  /** Where to say what to do, among the notes at the bottom of the model. */
  readonly prompt: HTMLElement | null;
}) {
  const { viewer } = props;
  const [outline, setOutline] = useState<ReadonlyArray<ScreenPoint>>([]);
  const [search, setSearch] = useState<Search | null>(null);
  /** The outline being drawn, which can be ahead of the one on screen. Null between drawings. */
  const drawing = useRef<Array<ScreenPoint> | null>(null);
  /** The area whose answer is awaited. Any other answer is too late. */
  const latest = useRef<symbol | null>(null);
  const drawnIn = useRef("");

  const viewNow = () => JSON.stringify(VIEW_MARKS.map((point) => viewer.project(point)));
  const onViewChange = useEffectEvent(() => {
    // The viewer reports every picture, also one that only lights something up.
    if (drawing.current === null && viewNow() !== drawnIn.current) setOutline([]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the viewer's camera, which lives outside React, and drops answers that come after closing
  useEffect(() => {
    const stop = viewer.onViewChange(() => onViewChange());
    return () => {
      stop();
      latest.current = null;
    };
  }, [viewer]);

  const finish = async () => {
    const drawn = drawing.current;
    if (drawn === null) return;
    drawing.current = null;
    // What an earlier area found stays, with the request about it.
    if (!isArea(drawn)) return setOutline([]);
    const id = Symbol("area");
    latest.current = id;
    drawnIn.current = viewNow();
    setSearch({ state: "searching" });
    // Without a place the request can still go out.
    const [found, spots] = await Promise.all([
      viewer.pickInside(drawn).catch(() => null),
      viewer.spotsInside(drawn).catch(() => []),
    ]);
    if (latest.current !== id) return;
    setSearch(found === null ? { state: "failed" } : { state: "found", found, spots });
    viewer.select((found ?? []).map((each) => each.id));
  };

  return (
    <>
      <div
        className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none"
        data-testid="cad-circle"
        // Make the drawing surface a click target so Chromium won't redirect touches to nearby tools.
        onClick={(event) => event.preventDefault()}
        // Keeps focus in the request while another area is drawn.
        onMouseDown={(event) => event.preventDefault()}
        onPointerCancel={() => {
          drawing.current = null;
          setOutline([]);
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drawing.current = [{ x: event.nativeEvent.offsetX, y: event.nativeEvent.offsetY }];
          setOutline([...drawing.current]);
        }}
        onPointerMove={(event) => {
          const before = drawing.current?.at(-1);
          if (drawing.current === null || before === undefined) return;
          const next = { x: event.nativeEvent.offsetX, y: event.nativeEvent.offsetY };
          if (Math.hypot(next.x - before.x, next.y - before.y) < STEP_PX) return;
          drawing.current.push(next);
          setOutline([...drawing.current]);
        }}
        onPointerUp={() => void finish()}
      >
        <svg aria-hidden="true" className="pointer-events-none size-full">
          {/* The dark line under the white one keeps it visible on light parts and in a light theme. */}
          <path
            className="fill-white/8 stroke-black/80"
            d={pathOf(outline)}
            strokeLinejoin="round"
            strokeWidth={4}
          />
          <path
            className="stroke-white"
            d={pathOf(outline)}
            fill="none"
            strokeLinejoin="round"
            strokeWidth={2}
          />
        </svg>
      </div>
      {search === null ? null : (
        <RequestCard onAsk={props.onAsk} onClose={props.onClose} search={search} />
      )}
      {props.prompt !== null && search === null && outline.length === 0
        ? createPortal(
            <p className="rounded-md border bg-card px-2 py-1" role="status">
              <T>Draw around part of the model.</T>
            </p>,
            props.prompt,
          )
        : null}
    </>
  );
}

/**
 * The request about the circled area, below the panel's own controls in that corner. It goes over the
 * lists and notices there, or the user would type where they cannot see it.
 */
function RequestCard(props: {
  readonly search: Search;
  readonly onAsk: (circled: CadCircled, request: string) => boolean;
  readonly onClose: () => void;
}) {
  const { search } = props;
  const gt = useGT();
  const [request, setRequest] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the area was just drawn with the pointer, and its request is typed next
  useEffect(() => input.current?.focus(), []);
  const found = search.state === "found" ? search.found : [];
  // The cut face that a section makes is no face of the model, and still a place to ask about.
  const isCutOnly = search.state === "found" && found.length === 0 && search.spots.length > 0;
  const isEmpty = found.length === 0 && !isCutOnly;
  const count = (kind: CadEditFound["kind"]) => found.filter((each) => each.kind === kind).length;
  const ask = () => {
    if (search.state !== "found" || isEmpty) return;
    if (props.onAsk(search, request.trim())) props.onClose();
  };
  return (
    <form
      aria-label={gt`Ask about the circled area`}
      className="pointer-events-auto absolute top-12 right-2.5 z-30 flex w-66 max-w-[calc(100%-1.25rem-var(--cad-rail,0px))] flex-col gap-1.5 rounded-xl border bg-card p-2 shadow-xl"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        props.onClose();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        ask();
      }}
    >
      <Textarea
        ref={input}
        aria-label={gt`Request`}
        onChange={(event) => setRequest(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          ask();
        }}
        placeholder={gt`What should change here?`}
        rows={2}
        size="sm"
        value={request}
      />
      <div className="flex items-center gap-1.5">
        <span className="inline-flex items-center gap-1.25 whitespace-nowrap rounded-md border px-1.75 py-0.5">
          <LassoIcon className="size-3.5" />
          <T>Circled area</T>
        </span>
        <span className="min-w-0 flex-1 text-muted-foreground leading-snug" role="status">
          {search.state === "searching" ? (
            <T>Looking inside</T>
          ) : search.state === "failed" ? (
            <T>This area could not be read. Draw it again.</T>
          ) : isCutOnly ? (
            <T>A cut through the part</T>
          ) : isEmpty ? (
            <T>Nothing in here. Draw around part of the model.</T>
          ) : (
            gt`Faces: ${{ faces: count("face") }}, edges: ${{ edges: count("edge") }}`
          )}
        </span>
        <Button aria-label={gt`Add to chat`} disabled={isEmpty} size="icon-xs" type="submit">
          <ArrowUpIcon />
        </Button>
      </div>
    </form>
  );
}
