// oxlint-disable effecttsgo/node-builtin-import -- crop the desktop screenshot outside Electron
import * as NodeChildProcess from "node:child_process";
import type { Locator } from "playwright-core";
import { lift, type PreviewCase } from "./fixture.ts";
import type { Frame } from "./viewer.ts";

const checking = "Onshape is checking this preview.";
const corrected = "Onshape returned a different shape. The preview has been updated.";

/** Keep the changing status line and toolbars out of the pixel comparison. */
async function picture(panel: Locator) {
  const canvas = panel.locator('canvas[style*="touch-action: none"]').first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Missing robot canvas");
  const { x, y, width, height } = box;
  // A clipped screenshot briefly blanks the Electron window on the recorded display.
  const crop = [width * 0.6, height * 0.6, x + width * 0.2, y + height * 0.2].map(Math.round);
  return NodeChildProcess.execFileSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-threads",
      "2",
      "-i",
      "pipe:0",
      "-vf",
      `crop=${crop.join(":")}`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { input: await panel.page().screenshot(), maxBuffer: 3 * width * height },
  );
}

/** Hold the new mesh at the stand-in until the local drawing and its highlight
 * have finished. A fast machine cannot accidentally exercise only the exact path. */
export function previewCheck(kind: PreviewCase, compared: () => boolean) {
  const gate = Promise.withResolvers<void>();
  const flat = kind !== "nested";
  const plates = flat ? ["G2P5", "G2P6"] : ["G2 P5", "G2 P6"];
  let requested = false;
  let replied = false;
  let active = false;
  let marked = false;
  let highlights = 0;
  let status = "";
  let corrections = 0;
  let speculative = false;
  let lastModel = "";
  const changes: number[] = [];
  return {
    kind,
    plates,
    release: gate.resolve,
    hold() {
      requested = true;
      return gate.promise.then(() => 0);
    },
    delivered() {
      replied = true;
    },
    start() {
      active = true;
    },
    observe(frame: Frame) {
      if (frame.event === "drawn" && lastModel !== frame.modelId) {
        lastModel = frame.modelId;
        if (active) {
          changes.push(Math.round(frame.top * 1000) - 100);
          if (!replied && !flat) speculative = true;
        }
      }
      if (!active) return;
      if (frame.event === "focus") {
        const next = plates.some((id) => frame.marked.includes(id));
        if (next && !marked) highlights++;
        marked = next;
      }
      if (frame.event === "screen") {
        if (frame.status.includes(corrected) && !status.includes(corrected)) corrections++;
        if (!flat && frame.status.includes(checking)) speculative = true;
        status = frame.status;
      }
    },
    async check({
      wait,
      shot,
      send,
      panel,
      read,
      editHeight,
    }: {
      wait: (what: string, ready: () => boolean, seconds: number) => Promise<void>;
      shot: (name: string) => Promise<void>;
      send: Locator;
      panel: Locator;
      read: () => { value: number; merges: number };
      editHeight: (mm: number) => void;
    }) {
      await wait("the branch geometry request", () => requested, 45);
      await panel.page().mouse.move(1, 1);
      if (flat) {
        await wait(
          "the local lift before Onshape replies",
          () => changes[0] === lift.after && highlights > 0 && !marked,
          25,
        );
        if (status.includes(checking) || /exact shape/i.test(status))
          throw new Error("The waiting line stayed over the local drawing");
        await shot("local");
      } else {
        await wait("the exact shape notice", () => /exact shape/i.test(status), 15);
        await shot("withheld");
      }
      if (replied || read().merges || read().value !== lift.before)
        throw new Error("The edit escaped the preview before the mesh was released");
      const before = await picture(panel);
      gate.resolve();
      const different = kind === "different";
      await wait(
        "the checked lift",
        () =>
          replied &&
          // An unchanged drawing produces neither another frame nor a status line.
          (kind !== "same" || compared()) &&
          !status.includes(checking) &&
          !/exact shape/i.test(status) &&
          (different ? corrections > 0 && changes.at(-1) === 1300 : changes.at(-1) === lift.after),
        40,
      );
      if (different) await shot("correction");
      await wait(
        "the highlight and notice to finish",
        () => highlights > 0 && !marked && !status.includes(corrected),
        10,
      );
      await shot("checked");
      const unchanged = before.equals(await picture(panel));
      if (unchanged !== (kind === "same"))
        throw new Error("The visible robot did not follow the geometry comparison");
      const expected = different ? [lift.after, 1300] : [lift.after];
      if (
        speculative ||
        changes.join() !== expected.join() ||
        highlights !== 1 ||
        corrections !== Number(different)
      )
        throw new Error(JSON.stringify({ kind, speculative, changes, highlights, corrections }));
      if (read().merges || read().value !== lift.before) throw new Error("Preview changed Main");
      active = false;
      if (different) {
        // Even a checked picture cannot authorize overwriting a newer Main size.
        editHeight(1100);
        await send.click();
        await panel
          .getByRole("list", { name: "Conflicts" })
          .getByText(/#liftHeight.*1100 mm/)
          .waitFor();
        await shot("conflict");
        if (read().merges || read().value !== 1100)
          throw new Error("Send overwrote a conflicting size");
      }
    },
  };
}
