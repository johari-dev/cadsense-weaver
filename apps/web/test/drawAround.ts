import { cdp } from "vite-plus/test/browser";

import { act } from "./render";

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Draws with the real pointer around a box, from one corner to the opposite one and back. */
export async function drawAround(from: Point, to: Point) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const send = (type: "mousePressed" | "mouseMoved" | "mouseReleased", { x, y }: Point) =>
    act(async () => {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame.left + x,
        y: frame.top + y,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    });
  await send("mousePressed", from);
  await send("mouseMoved", { x: to.x, y: from.y });
  await send("mouseMoved", to);
  await send("mouseMoved", { x: from.x, y: to.y });
  await send("mouseReleased", { x: from.x, y: to.y });
}
