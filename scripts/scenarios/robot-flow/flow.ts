// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- drive the desktop and time the pictures against a recording
import * as fs from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { ThreadId } from "@t3tools/contracts";
import { watchViewer } from "./viewer.ts";
import { ask } from "../cad-panel/app.ts";

interface Input {
  readonly page: Page;
  readonly link: string;
  readonly prompt: string;
  readonly part: string;
  readonly size: string;
  readonly restore: string;
  readonly before: number;
  readonly after: number;
  readonly read: () => { value: number; merges: number; previews: number; refreshes: number };
  readonly out: string;
  readonly startedAt: number;
}

/** Starts in a signed-in, empty thread. All changes come from chat and the panel's Send button. */
export async function playRobot(input: Input) {
  const { page, link, prompt, part, before, after, read, out, startedAt } = input;
  const panel = page.locator('section[aria-label^="CAD"]');
  const linkBox = panel.getByLabel("Onshape link");
  const send = panel.getByRole("button", { name: "Send to Onshape and merge", exact: true });
  const main = panel.getByRole("img", { name: "Onshape Main. Mates are not checked", exact: true });
  const result = panel.getByRole("region", { name: /^In Onshape(’s main|'s main)?$/ });
  const time = () => Date.now() - startedAt;
  const trace = (event: string, details: object = {}) => {
    const entry = { ms: time(), event, ...details };
    fs.appendFileSync(join(out, "events.jsonl"), JSON.stringify(entry) + "\n");
    if (event !== "screen") console.log(entry);
  };
  const shot = async (name: string) => {
    await page.screenshot({ path: join(out, `${name}.png`) });
    trace(name, read());
  };
  const wait = async (what: string, ready: () => boolean | Promise<boolean>, seconds = 180) => {
    for (const limit = Date.now() + seconds * 1000; !(await ready());) {
      if (Date.now() > limit) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const threadId = ThreadId.make(
    await page.evaluate(() => decodeURIComponent(location.hash.split("/").at(-1)!)),
  );
  const problems = new Set<string>();
  let watching = false;
  let last = "";
  let top = 0;
  let base = 0;
  let parts = 0;
  let positions = 0;
  let expectHeight: "raised" | "base" | null = null;
  let camera = "";
  let settled = 0;
  let live = false;
  let picked = false;
  let keepPick = false;
  await watchViewer(page, (frame) => {
    const { at, ...state } = frame;
    fs.appendFileSync(
      join(out, "events.jsonl"),
      JSON.stringify({ ms: at - startedAt, ...state }) + "\n",
    );
    if (frame.event === "settled") settled++;
    if (frame.event === "drawn") {
      top = frame.top;
      parts = frame.parts;
      if (!watching) camera = JSON.stringify(frame.camera);
      else {
        if (parts < positions) problems.add("The assembly was replaced by a part or lost pieces");
        if (JSON.stringify(frame.camera) !== camera) problems.add("Camera changed during the edit");
        if (expectHeight === "raised" && top < base + 0.5) problems.add("The old shape returned");
        if (expectHeight === "base" && Math.abs(top - base) > 0.001)
          problems.add("The raised shape returned");
      }
    }
    if (frame.event === "screen") {
      live = frame.live && frame.assembly;
      last = frame.status;
      picked = frame.picked;
      if (!watching) return;
      if (!frame.live) problems.add("The live canvas disappeared");
      if (!frame.assembly) problems.add("The assembly panel disappeared");
      if (/Loading the (model|newest model)|no model to show/i.test(last))
        problems.add("The panel went back to loading");
      if (keepPick && !picked) problems.add("The selected part was lost");
    }
    if (watching && (frame.event === "blank" || frame.event === "lost"))
      problems.add("The viewer went blank");
  });
  try {
    await linkBox.fill(link);
    trace("open");
    await panel.getByRole("button", { name: "Open", exact: true }).click();
    await main.waitFor({ timeout: 240_000 });
    const { assembly } = await ask(page, (client) => client["cad.readAssembly"]({ threadId }));
    trace("assembly", { parts: assembly.pieces.length, sources: assembly.sources.length });
    if (assembly.pieces.length < 350 || assembly.sources.length < 18)
      throw new Error("Expected a robot-sized assembly");
    if (read().value !== before) throw new Error("Unexpected initial dimension");
    await wait("the assembled model", () => parts >= 350 && top > 0, 15);
    // Leave room for the taller model and the sizes panel. A fit to the initial model
    // would have to change as soon as the edit grows past the edge of the viewport.
    const list = panel.getByRole("region", { name: "Parts", exact: true });
    const count = panel.getByRole("button", { name: /^(Parts|\d+ parts\b)/ }).first();
    if (await list.isVisible()) {
      await count.click();
      await list.waitFor({ state: "hidden" });
    }
    const box = await panel.locator('canvas[style*="touch-action: none"]').first().boundingBox();
    if (!box) throw new Error("The model has no canvas");
    const initialCamera = camera;
    const atRest = settled;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.6);
    await page.mouse.wheel(0, 505);
    await wait("zoom to finish", () => camera !== initialCamera && settled > atRest, 20);
    await page.mouse.move(100, 100);
    base = top;
    positions = parts;
    await shot("base");
    watching = true;
    const cycle = async (turn: 1 | 2) => {
      const first = turn === 1;
      const was = first ? before : after;
      const target = first ? after : before;
      const name = (step: string) => (first ? step : "return-" + step);
      const restore = panel.getByRole("button", { name: "Back to " + assembly.name, exact: true });
      await wait("the draft", async () => {
        if (await page.getByText(/^The scripted agent stopped:/).isVisible())
          throw new Error("The agent could not make the edit");
        if (await restore.isVisible()) {
          problems.add("The edit left the assembly");
          await restore.click();
        }
        return send.isVisible();
      });
      const draft = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
      trace(name("edit"), {
        revision: draft.revision,
        features: draft.workingFeatures.length,
        changes: draft.variableChanges.length,
      });
      if (
        draft.workingFeatures.length < 180 ||
        draft.variableChanges.length !== 1 ||
        draft.variableChanges[0]?.name !== input.size
      )
        throw new Error("The large draft did not receive the shared size edit");
      await shot(name("draft"));
      await wait("the preview branch", () => read().previews >= turn);
      await wait(
        "the exact assembly",
        async () =>
          parts >= positions &&
          (first ? top > base + 0.5 : Math.abs(top - base) < 0.001) &&
          !(await main.isVisible()) &&
          !/Exact shape|Local only|last synced|Loading|unavailable|could not|Without your latest/i.test(
            last,
          ) &&
          (await send.isEnabled()),
      );
      expectHeight = first ? "raised" : "base";
      await shot(name("exact"));
      if (read().value !== was || read().merges !== turn - 1)
        throw new Error("Main changed before Send");
      trace(name("Send"), { part });
      await send.click();
      await wait("the merge", () => read().merges >= turn);
      await shot(name("merge"));
      await result.waitFor({ timeout: 120_000 });
      await shot(name("success"));
      await result.waitFor({ state: "hidden", timeout: 120_000 });
      trace(name("dismissed"));
      await wait(
        "Main confirmation",
        async () =>
          read().refreshes >= turn &&
          (await main.isVisible()) &&
          !/Not confirmed|From before|Loading/.test(last),
      );
      await shot(name("refreshed"));
      const final = read();
      if (final.value !== target || final.merges !== turn || final.previews !== turn)
        problems.add("Expected one preview and one merge per edit");
    };
    const composer = page.getByTestId("composer-editor");
    await composer.click();
    await page.keyboard.type(prompt);
    trace("Enter");
    await composer.press("Enter");
    await cycle(1);
    await count.click();
    await list.getByRole("searchbox").fill(part);
    await list.getByRole("button").filter({ hasText: part }).first().click();
    const sizes = panel.getByRole("region", { name: "Features and variables" });
    await sizes.getByRole("button", { name: /^All sizes/ }).click();
    await sizes.getByRole("searchbox").fill("#" + input.size);
    const value = sizes.getByLabel("#" + input.size + " Value");
    await value.waitFor();
    if (!picked) problems.add("The part was not selected");
    keepPick = true;
    await shot("sizes");
    await value.fill(input.restore);
    expectHeight = null;
    trace("return-Enter");
    await value.press("Enter");
    await cycle(2);
    keepPick = false;
    await panel.getByRole("button", { name: "Back to Parts" }).click();
    await list.waitFor();
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "hidden" });
    await shot("finished");
    watching = false;
    const toggle = page.getByRole("button", { name: "Toggle right panel" });
    await toggle.click();
    await panel.waitFor({ state: "hidden" });
    await toggle.click();
    await main.waitFor();
    await wait(
      "the reopened assembly",
      () => live && parts >= positions && Math.abs(top - base) < 0.001,
      30,
    );
    await shot("reopened");
    const reopened = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
    if (
      reopened.variableChanges.length !== 0 ||
      read().value !== before ||
      read().previews !== 2 ||
      read().merges !== 2
    )
      problems.add("The second merge did not survive reopening");
    if (problems.size) throw new Error([...problems].join(", "));
  } catch (cause) {
    trace("failure", { reason: String(cause), status: last, ...read() });
    await page.screenshot({ path: join(out, "failure.png") });
    throw cause;
  } finally {
    watching = false;
  }
}
