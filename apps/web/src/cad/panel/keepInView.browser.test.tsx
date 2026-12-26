import { expect, it, onTestFinished } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { CadShownModel, CadViewer } from "../viewer/cadViewerTypes";
import { useKeepInView } from "./keepInView";

// Failures these guard against: a part that got larger runs off the edges; the view leaves somebody who has
// moved closer, or who is turning the part; it moves at every change, while a button is held, or because of
// the part that was open before.

/** A part from the middle of the view outwards, which is 400 pixels wide and 300 high. */
const shapeOf = (halfWidth: number): CadShownModel => ({
  min: [-halfWidth, -10, -10],
  max: [halfWidth, 10, 10],
  hasUnknownBodies: false,
});

/** Looks from the front: a unit is `scale` pixels. `fit` only counts, and leaves the view as it was. */
function standIn() {
  const canvas = document.body.appendChild(document.createElement("canvas"));
  Object.assign(canvas.style, { position: "fixed", inset: "0 auto auto 0", width: "400px" });
  canvas.style.height = "300px";
  onTestFinished(() => canvas.remove());
  const listeners = new Set<() => void>();
  const state = { shape: null as CadShownModel | null, scale: 1, fits: 0 };
  const viewer = {
    canvas,
    model: () => state.shape,
    project: ([x, , z]) => ({ x: 200 + x * state.scale, y: 150 - z * state.scale }),
    setView: () => void (state.fits += 1),
    onViewChange: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as Partial<CadViewer> as CadViewer;
  return {
    state,
    viewer,
    /** The next frame, with this shape. */
    draws: (halfWidth: number | null) => {
      state.shape = halfWidth === null ? null : shapeOf(halfWidth);
      for (const listener of listeners) listener();
    },
  };
}

function Panel(props: { viewer: CadViewer | null; part?: string; isHeld?: boolean }) {
  useKeepInView(props.viewer, props.part ?? "plate", props.isHeld ?? false);
  return null;
}

it("V1 V3 fits a part once it has outgrown the view, and not before", async () => {
  const { state, viewer, draws } = standIn();
  await using _panel = await render(<Panel viewer={viewer} />);
  draws(100);
  draws(190);
  draws(60);
  // Another frame of the same shape, as while the view turns.
  const { shape } = state;
  draws(60);
  state.shape = shape;
  expect(state.fits).toBe(0);
  draws(210);
  expect(state.fits).toBe(1);
  // A stand-in's fit moves nothing, so not all of it was in view before this one.
  draws(250);
  expect(state.fits).toBe(1);
});

it("V1 still knows the last shape when the viewer was away for the next one", async () => {
  const { state, viewer, draws } = standIn();
  await using panel = await render(<Panel viewer={viewer} />);
  draws(100);
  await panel.rerender(<Panel viewer={null} />);
  draws(210);
  await panel.rerender(<Panel viewer={viewer} />);
  expect(state.fits).toBe(1);
});

it("V2 stays with somebody who has moved closer", async () => {
  const { state, viewer, draws } = standIn();
  await using _panel = await render(<Panel viewer={viewer} />);
  draws(100);
  state.scale = 3;
  draws(100);
  draws(210);
  expect(state.fits).toBe(0);
});

it("V4 does not take the part out of the hand that turns it", async () => {
  const { state, viewer, draws } = standIn();
  await using _panel = await render(<Panel viewer={viewer} />);
  draws(100);
  const frame = window.frameElement?.getBoundingClientRect();
  const at = {
    x: (frame?.x ?? 0) + 50,
    y: (frame?.y ?? 0) + 50,
    button: "left",
    clickCount: 1,
  } as const;
  await cdp().send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
  await expect.poll(() => viewer.canvas.matches(":active")).toBe(true);
  draws(210);
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
  expect(state.fits).toBe(0);
});

it("V5 V6 is quiet while a button is held, and starts anew with another part", async () => {
  const { state, viewer, draws } = standIn();
  await using panel = await render(<Panel viewer={viewer} />);
  draws(100);
  await panel.rerender(<Panel viewer={viewer} isHeld />);
  await act(() => draws(210));
  await act(() => draws(100));
  await panel.rerender(<Panel viewer={viewer} />);
  expect(state.fits).toBe(0);
  draws(210);
  expect(state.fits).toBe(1);

  draws(100);
  await act(() => draws(null));
  state.shape = shapeOf(210);
  await panel.rerender(<Panel viewer={viewer} part="bracket" />);
  expect(state.fits).toBe(1);
});
