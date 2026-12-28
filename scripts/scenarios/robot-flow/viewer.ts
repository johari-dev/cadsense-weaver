/// <reference lib="dom" />
// oxlint-disable effecttsgo/global-date -- timestamp frames against the external recording
import type { Page } from "playwright-core";
import type {
  CadViewerMessage,
  CadViewerReply,
} from "../../../apps/web/src/cad/viewer/cadViewerProtocol.ts";
import type { CadCamera } from "../../../apps/web/src/cad/viewer/cadViewerTypes.ts";

export type Frame =
  | {
      event: "drawn";
      camera: CadCamera;
      parts: number;
      top: number;
      modelId: string;
      width: number;
      height: number;
    }
  | { event: "show"; modelId: string }
  | { event: "focus"; marked: readonly string[] }
  | { event: "blank" | "settled" | "lost" }
  | {
      event: "screen";
      live: boolean;
      assembly: boolean;
      status: string;
      bottom: string;
      sendVisible: boolean;
      picked: boolean;
      selected: ReadonlyArray<string>;
      bounds: number[];
    };

/** Listen to the real renderer. Subscribing to a rebuild ourselves could start another preview. */
export async function watchViewer(page: Page, receive: (frame: Frame & { at: number }) => void) {
  await page.exposeFunction("robotFrame", receive);
  await page.evaluate(() => {
    const report = (frame: Frame) => {
      void (
        window as unknown as { robotFrame: (frame: Frame & { at: number }) => Promise<void> }
      ).robotFrame({ ...frame, at: Date.now() });
    };
    const workers = new WeakSet<Worker>();
    let selected: ReadonlyArray<string> = [];
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (
      this: Worker,
      message: CadViewerMessage,
      ...rest: unknown[]
    ) {
      if (message?.type === "call" && message.name === "show") {
        if (!workers.has(this)) {
          workers.add(this);
          let top = 0;
          let parts = 0;
          this.addEventListener("message", ({ data }: MessageEvent<CadViewerReply>) => {
            if (data.type === "drawn") {
              if (data.model) {
                top = data.model.max[2];
                parts = data.model.partOffsets.size;
              }
              report({
                event: data.type,
                modelId: data.modelId,
                camera: data.camera,
                width: data.width,
                height: data.height,
                parts,
                top,
              });
            } else if (data.type === "blank" || data.type === "lost" || data.type === "settled") {
              report({ event: data.type });
            }
          });
        }
        report({ event: "show", modelId: message.input.modelId });
      }
      if (message?.type === "select" && workers.has(this)) selected = message.ids;
      if (message?.type === "focus" && workers.has(this))
        report({ event: "focus", marked: message.focus?.marked ?? [] });
      Reflect.apply(original, this, [message, ...rest]);
    };
    let previous = "";
    const observe = () => {
      const root = document.querySelector('section[aria-label^="CAD"]');
      const canvas = Array.from(
        root?.querySelectorAll<HTMLCanvasElement>("canvas:not([data-preview])") ?? [],
      ).find(
        (one) =>
          one.style.touchAction === "none" &&
          one.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      );
      const box = canvas?.getBoundingClientRect();
      const status = Array.from(
        root?.querySelectorAll<HTMLElement>(
          '[data-cad-status], [role="status"], [role="alert"], [role="progressbar"]',
        ) ?? [],
      )
        .filter((one) => one.checkVisibility() && !one.parentElement?.closest("[data-cad-status]"))
        .map((one) => one.innerText)
        .join(" ");
      const robot = root?.querySelector("[data-robot-send]");
      const bottom = root?.querySelector<HTMLElement>("[data-cad-status]");
      const send = root?.querySelector('button[aria-label="Send to Onshape and merge"]');
      const state = {
        bottom: bottom?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          ? bottom.innerText
          : "",
        sendVisible: !!send?.checkVisibility(),
        live: !!box?.width,
        assembly: !!robot,
        picked: !!robot?.closest('[data-cad-in-use="picked"]'),
        selected,
        status,
        bounds: box ? [box.x, box.y, box.width, box.height] : [],
      };
      const line = JSON.stringify(state);
      if (line !== previous) {
        previous = line;
        report({ event: "screen", ...state });
      }
      requestAnimationFrame(observe);
    };
    observe();
  });
}
