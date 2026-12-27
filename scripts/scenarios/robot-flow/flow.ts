// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- drive the desktop and time the pictures against a recording
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { ThreadId } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { projectPoint } from "../../../apps/web/src/cad/viewer/cadCamera.ts";
import { watchViewer } from "./viewer.ts";
import { ask } from "../cad-panel/app.ts";

interface Input {
  readonly page: Page;
  readonly link: string;
  readonly prompt: string;
  readonly part: string;
  readonly size: string;
  readonly tops: ReadonlyArray<readonly [number, number]>;
  readonly restore: string;
  readonly before: number;
  readonly after: number;
  readonly read: () => {
    value: number;
    main: string;
    merges: number;
    previews: number;
    refreshes: number;
  };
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
    NodeFS.appendFileSync(NodePath.join(out, "events.jsonl"), JSON.stringify(entry) + "\n");
    if (event !== "screen") console.log(entry);
  };
  const shot = async (name: string) => {
    await page.screenshot({ path: NodePath.join(out, `${name}.png`) });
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
  let targetHeight: "raised" | "base" | null = null;
  let reached = false;
  let camera = "";
  let fitting = false;
  let fits = false;
  let draws = 0;
  let live = false;
  let picked = false;
  let selected: ReadonlyArray<string> = [];
  let chosen = "";
  let keepPick = false;
  await watchViewer(page, (frame) => {
    const { at, ...state } = frame;
    NodeFS.appendFileSync(
      NodePath.join(out, "events.jsonl"),
      JSON.stringify({ ms: at - startedAt, ...state }) + "\n",
    );
    if (frame.event === "settled") fitting = false;
    if (frame.event === "drawn") {
      draws++;
      top = frame.top;
      fits = input.tops.every(([x, y]) => {
        const at = projectPoint(frame.camera, [x, y, top], frame.width, frame.height);
        return at && at.x >= 0 && at.y >= 0 && at.x <= frame.width && at.y <= frame.height;
      });
      parts = frame.parts;
      if (!watching) camera = JSON.stringify(frame.camera);
      else {
        if (parts < positions) problems.add("The assembly was replaced by a part or lost pieces");
        const matches = targetHeight === "raised" ? top > base + 0.5 : Math.abs(top - base) < 0.001;
        if (targetHeight && matches && !reached) {
          reached = true;
          // The taller assembly may need one fit when it first arrives.
          fitting = targetHeight === "raised";
        }
        if (reached && !matches) problems.add("The previous shape returned");
        if (fitting) camera = JSON.stringify(frame.camera);
        else if (JSON.stringify(frame.camera) !== camera)
          problems.add("Camera changed during the edit");
      }
    }
    if (frame.event === "screen") {
      live = frame.live && frame.assembly;
      last = frame.status;
      picked = frame.picked;
      selected = frame.selected;
      if (!watching) return;
      if (!frame.live) problems.add("The live canvas disappeared");
      if (!frame.assembly) problems.add("The assembly panel disappeared");
      if (/Loading the (model|newest model)|no model to show/i.test(last))
        problems.add("The panel went back to loading");
      if (keepPick && (!picked || !selected.includes(chosen)))
        problems.add("The selected part was lost");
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
    const list = panel.getByRole("region", { name: "Parts", exact: true });
    const count = panel.getByRole("button", { name: /^(Parts|\d+ parts\b)/ }).first();
    if (await list.isVisible()) {
      await count.click();
      await list.waitFor({ state: "hidden" });
    }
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
          fits &&
          parts >= positions &&
          (first ? top > base + 0.5 : Math.abs(top - base) < 0.001) &&
          !(await main.isVisible()) &&
          !/Exact shape|Local only|last synced|Loading|unavailable|could not|Without your latest/i.test(
            last,
          ) &&
          (await send.isEnabled()),
      );
      fitting = false;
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
    targetHeight = "raised";
    trace("Enter");
    await composer.press("Enter");
    await cycle(1);
    if (!(await list.isVisible())) await count.click();
    await list.getByRole("searchbox").fill(part);
    const row = list.getByRole("button").filter({ hasText: part }).first();
    const label = (await row.locator("span").first().innerText()).trim();
    const piece = assembly.pieces.find(
      (piece) => piece.name === label || piece.name.replace(/ <\d+>$/, "") === label,
    );
    if (!piece) throw new Error("Part row has no matching assembly piece");
    chosen = pieceId(piece.path);
    await row.click();
    const sizes = panel.getByRole("region", { name: "Features and variables" });
    await sizes.getByRole("button", { name: /^All sizes/ }).click();
    await sizes.getByRole("searchbox").fill("#" + input.size);
    const value = sizes.getByLabel("#" + input.size + " Value");
    await value.waitFor();
    await wait("the selected part in the viewer", () => picked && selected.includes(chosen), 10);
    keepPick = true;
    await shot("sizes");
    await value.fill(input.restore);
    targetHeight = "base";
    reached = false;
    trace("return-Enter");
    await value.press("Enter");
    await cycle(2);
    await panel.getByRole("button", { name: "Back to Parts" }).click();
    await list.waitFor();
    if (
      (await row.locator("span").first().innerText()).trim() !== label ||
      (await row.getAttribute("aria-pressed")) !== "true"
    )
      problems.add("The chosen part was no longer selected in Parts");
    keepPick = false;
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "hidden" });
    await shot("finished");
    watching = false;
    const toggle = page.getByRole("button", { name: "Toggle right panel" });
    await toggle.click();
    await panel.waitFor({ state: "hidden" });
    await wait("the closed viewer", () => !live, 10);
    const beforeReopen = draws;
    await toggle.click();
    await main.waitFor();
    await wait(
      "the redrawn assembly",
      () => live && draws > beforeReopen && parts >= positions && Math.abs(top - base) < 0.001,
      30,
    );
    const current = await ask(page, (client) => client["cad.readAssembly"]({ threadId }));
    trace("reopened-assembly", { main: current.assembly.ref.microversionId });
    await shot("reopened");
    const reopened = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
    if (
      current.assembly.ref.microversionId !== read().main ||
      current.assembly.ref.microversionId === assembly.ref.microversionId ||
      reopened.variableChanges.length !== 0 ||
      read().value !== before ||
      read().previews !== 2 ||
      read().merges !== 2
    )
      problems.add("The second merge did not survive reopening");
    return problems;
  } catch (cause) {
    trace("failure", { reason: String(cause), status: last, ...read() });
    await page.screenshot({ path: NodePath.join(out, "failure.png") });
    throw cause;
  } finally {
    watching = false;
  }
}
