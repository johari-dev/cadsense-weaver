// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- drive the desktop and time the pictures against a recording
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Page } from "playwright-core";
import { type DesktopBridge, ThreadId } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import type { CadCamera } from "../../../apps/web/src/cad/viewer/cadViewerTypes.ts";
import { projectPoint } from "../../../apps/web/src/cad/viewer/cadCamera.ts";
import { watchViewer } from "./viewer.ts";
import type { previewCheck } from "./preview.ts";
import { ask } from "../cad-panel/app.ts";

interface Input {
  readonly preview?: ReturnType<typeof previewCheck> & { editHeight: (mm: number) => void };
  readonly page: Page;
  readonly link: string;
  readonly recordedFrame: () => Promise<void>;
  readonly restartDraft: "send" | "missing" | undefined;
  readonly restart: (options?: {
    loseDrawing?: string;
    retire?: { threadId: ThreadId; documentId: string };
  }) => Promise<Page>;
  readonly prompt: string;
  readonly question: string;
  readonly answer: string;
  readonly other: { name: string; expression: string };
  readonly part: string;
  readonly size: string;
  readonly tops: ReadonlyArray<readonly [number, number]>;
  readonly restore: string;
  readonly sendAfterMs: number | undefined;
  readonly shapeBudgetMs: number;
  readonly before: number;
  readonly after: number;
  readonly topAt: (height: number) => number;
  readonly liftTogether: (modelId: string) => boolean;
  readonly read: () => {
    value: number;
    main: string;
    merges: number;
    previews: number;
    branches: number;
    workspaceAt: readonly [number?, number?];
  };
  readonly out: string;
  readonly startedAt: number;
}

/** Starts in a signed-in, empty thread. All changes come from chat and the panel's Send button. */
export async function playRobot(input: Input) {
  const { page, link, prompt, part, before, after, read, out, startedAt } = input;
  const quick = input.sendAfterMs !== undefined;
  const manual = !quick && input.restartDraft !== "send" && !input.preview;
  let windowPage = page;
  const controls = (window: Page) => {
    const panel = window.locator('section[aria-label^="CAD"]');
    const status = panel.locator("[data-cad-status]");
    return {
      panel,
      send: panel.getByRole("button", { name: "Send to Onshape and merge", exact: true }),
      main: panel.getByRole("img", { name: "Onshape Main. Mates are not checked", exact: true }),
      sending: status.getByText(/^Sending to Onshape, \d+ s$/),
      result: status.getByRole("button", { name: "In Onshape", exact: true }),
    };
  };
  const { panel, send, main, sending, result } = controls(page);
  const linkBox = panel.getByLabel("Onshape link");
  const time = () => Date.now() - startedAt;
  const trace = (event: string, details: object = {}) => {
    const entry = { ms: time(), event, ...details };
    NodeFS.appendFileSync(NodePath.join(out, "events.jsonl"), JSON.stringify(entry) + "\n");
    if (event !== "screen") console.log(entry);
  };
  const shot = async (name: string) => {
    await windowPage.screenshot({ path: NodePath.join(out, `${name}.png`) });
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
  let dismissed = false;
  let last = "";
  let top = 0;
  let base = 0;
  let parts = 0;
  let positions = 0;
  let targetHeight: "raised" | "base" | null = null;
  let reachedAt: number | undefined;
  let camera: CadCamera | undefined;
  const ticks = new Set<number>();
  let orbiting = false;
  let settled = 0;
  let fitting = false;
  let fits = false;
  let draws = 0;
  let lastModel = "";
  let expectedFirst: string | undefined;
  let live = false;
  let picked = false;
  let selected: ReadonlyArray<string> = [];
  let chosen = "";
  let keepPick = false;
  const observe = (window: Page) =>
    watchViewer(window, (frame) => {
      input.preview?.observe(frame);
      const { at, ...state } = frame;
      NodeFS.appendFileSync(
        NodePath.join(out, "events.jsonl"),
        JSON.stringify({ ms: at - startedAt, ...state }) + "\n",
      );
      if (frame.event === "settled") {
        settled++;
        fitting = false;
      }
      if (frame.event === "drawn") {
        draws++;
        if (expectedFirst && frame.modelId !== expectedFirst)
          problems.add("Restart drew the old robot before the saved lift");
        expectedFirst = undefined;
        if (frame.modelId !== lastModel) {
          if (input.preview) fitting = true;
          lastModel = frame.modelId;
          try {
            if (!input.liftTogether(frame.modelId))
              problems.add("The lift plates and cross tube came apart");
          } catch (error) {
            problems.add(String(error));
          }
        }
        top = frame.top;
        fits = input.tops.every(([x, y]) => {
          const at = projectPoint(frame.camera, [x, y, top], frame.width, frame.height);
          return at && at.x >= 0 && at.y >= 0 && at.x <= frame.width && at.y <= frame.height;
        });
        parts = frame.parts;
        // A restart can change the camera and selection, but never undo a drawn edit.
        const matches = targetHeight === "raised" ? top > base + 0.5 : Math.abs(top - base) < 0.001;
        if (reachedAt !== undefined && (!matches || parts < positions))
          problems.add(`The previous shape returned at ${at - startedAt} ms`);
        if (targetHeight && matches) {
          if (Math.abs(top - input.topAt(targetHeight === "raised" ? after : before)) > 0.001)
            problems.add("The cross tube did not follow the lift in the preview");
          if (reachedAt === undefined) {
            reachedAt = at;
            // Only an untouched camera can fit the taller assembly on arrival.
            fitting = targetHeight === "raised" && !manual;
          }
        }
        if (!watching) camera = frame.camera;
        else {
          if (parts < positions) problems.add("The assembly was replaced by a part or lost pieces");
          if (
            !orbiting &&
            (frame.camera.azimuth !== camera?.azimuth ||
              frame.camera.elevation !== camera.elevation)
          )
            problems.add("The assembly lost its orientation");
          if (fitting || orbiting) camera = frame.camera;
          else if (JSON.stringify(frame.camera) !== JSON.stringify(camera))
            problems.add("Camera changed during the edit");
        }
      }
      if (frame.event === "screen") {
        live = frame.live && frame.assembly;
        // Compare consecutive painted states. The result can return before waitFor sees it go.
        if (last.includes("In Onshape") && !frame.status.includes("In Onshape")) dismissed = true;
        last = frame.status;
        const seconds = /Sending to Onshape, (\d+) s/.exec(last);
        if (seconds) ticks.add(Number(seconds[1]));
        picked = frame.picked;
        selected = frame.selected;
        if (!watching) return;
        if (dismissed && /In Onshape|Syncing/.test(last))
          problems.add("The dismissed Send result returned");
        if (!frame.live) problems.add("The live canvas disappeared");
        if (!frame.assembly) problems.add("The assembly panel disappeared");
        if (/Loading parts/i.test(last)) problems.add("The parts progress bar returned");
        if (/Loading the (model|newest model)|no model to show/i.test(last))
          problems.add("The panel went back to loading");
        if (keepPick && (!picked || !selected.includes(chosen)))
          problems.add("The selected part was lost");
      }
      if (watching && (frame.event === "blank" || frame.event === "lost"))
        problems.add("The viewer went blank");
    });
  try {
    await observe(page);
    await linkBox.fill(link);
    trace("open");
    await panel.getByRole("button", { name: "Open", exact: true }).click();
    await main.waitFor({ timeout: 240_000 });
    const { assembly } = await ask(page, (client) => client["cad.readAssembly"]({ threadId }));
    trace("assembly", { parts: assembly.pieces.length, sources: assembly.sources.length });
    const minimum = input.preview ? 32 : 350;
    if (assembly.pieces.length < minimum || (!input.preview && assembly.sources.length < 18))
      throw new Error("Expected a robot-sized assembly");
    if (read().value !== before) throw new Error("Unexpected initial dimension");
    await wait("the assembled model", () => parts >= minimum && top > 0, 15);
    const list = panel.getByRole("region", { name: "Parts", exact: true });
    const count = panel.getByRole("button", { name: /^(Parts|\d+ parts\b)/ }).first();
    if (await list.isVisible()) {
      await count.click();
      await list.waitFor({ state: "hidden" });
    }
    base = top;
    if (Math.abs(base - input.topAt(before)) > 0.001)
      throw new Error("The cross tube is missing from the top of the lift");
    positions = parts;
    const canvas = panel.locator('canvas[style*="touch-action: none"]').first();
    if (manual) {
      // Leave space for the extended lift before recording the short one at the same scale.
      const distance = camera!.distance;
      const rest = settled;
      await canvas.hover();
      await page.mouse.wheel(0, 300);
      await wait(
        "room for the raised lift",
        () => camera!.distance > distance && settled > rest,
        20,
      );
    }
    await shot("base");
    watching = true;
    const composer = page.getByTestId("composer-editor");
    const row = list.getByRole("button").filter({ hasText: part }).first();
    const rowName = row.locator("span").first();
    const sizes = panel.getByRole("region", { name: "Features and variables" });
    const size = async (name: string) => {
      const field = sizes.getByLabel("#" + name + " Value", { exact: true });
      const all = sizes.getByRole("button", { name: /^All sizes/ });
      if (!(await field.isVisible()) && (await all.isVisible())) await all.click();
      const search = sizes.getByRole("searchbox");
      if (await search.isVisible()) await search.fill("#" + name);
      await field.waitFor();
      return field;
    };
    let label = "";
    const orbit = async () => {
      const box = await canvas.boundingBox();
      if (!box) throw new Error("The model has no canvas");
      const x = box.x + box.width / 2,
        y = box.y + box.height * 0.56;
      const prior = camera,
        rest = settled;
      orbiting = true;
      trace("orbit-start");
      await page.mouse.move(x, y);
      await page.mouse.down({ button: "right" });
      await page.mouse.move(x + 32, y - 4, { steps: 2 });
      await page.mouse.up({ button: "right" });
      await wait("the orbit", () => camera?.azimuth !== prior?.azimuth && settled > rest, 20);
      orbiting = false;
      await shot("orbit");
    };
    const pick = async () => {
      if (!(await list.isVisible())) await count.click();
      await list.getByRole("searchbox").fill(part);
      label = (await rowName.innerText()).trim();
      const piece = assembly.pieces.find(
        (piece) => piece.name === label || piece.name.replace(/ <\d+>$/, "") === label,
      );
      if (!piece) throw new Error("Part row has no matching assembly piece");
      chosen = pieceId(piece.path);
      await row.click();
      await wait("the selected part in the viewer", () => picked && selected.includes(chosen), 10);
      keepPick = true;
      await sizes.waitFor();
      const variables = sizes.getByRole("button", { name: "Variables", exact: true });
      if (await variables.isVisible()) await variables.click();
      await shot("sizes");
    };
    const editAndUndo = async () => {
      const { name, expression } = input.other;
      const field = await size(name);
      await field.fill(expression);
      trace("extra-edit");
      await field.press("Enter");
      const undo = panel.getByRole("button", { name: new RegExp("^Undo.*#" + name + "\\b") });
      await undo.click();
      await wait(
        "Undo to remove the extra edit",
        async () => {
          const draft = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
          if (quick) return draft.variableChanges.length === 0;
          return (
            draft.variableChanges.length === 1 && draft.variableChanges[0]?.name === input.size
          );
        },
        15,
      );
      await shot("undo");
    };
    // A checked merge can update the local assembly without fetching Main again.
    const confirmMain = async () => {
      const source = controls(windowPage).main;
      await wait(
        "Main confirmation",
        async () =>
          reachedAt !== undefined &&
          !read().branches &&
          (await source.isVisible()) &&
          !/Not confirmed|From before|Loading/.test(last),
      );
      const { current, draft } = await ask(windowPage, (client) =>
        Effect.all({
          current: client["cad.readAssembly"]({ threadId }),
          draft: client["cad.readDraft"]({ threadId }),
        }),
      );
      if (current.assembly.ref.microversionId !== read().main || draft.variableChanges.length)
        problems.add("The sent draft did not become Main");
    };
    let branches = 0;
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
        return (await send.isVisible()) && (!quick || (await send.isEnabled()));
      });
      const enabledAt = Date.now();
      const { draft, history } = await ask(page, (client) =>
        Effect.all({
          draft: client["cad.readDraft"]({ threadId }),
          history: client["cad.readHistory"]({ threadId }),
        }),
      );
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
      const saved = history[0];
      const savedAt = saved && Date.parse(saved.savedAt);
      if (!saved || !savedAt || saved.revision !== draft.revision)
        throw new Error("Missing saved edit");
      trace(name("saved"), {
        savedMs: savedAt - startedAt,
        enabledMs: enabledAt - startedAt,
        author: saved.author,
      });
      if (input.sendAfterMs !== undefined) {
        // Leave time to move the pointer and arm the real click before the deadline.
        const delay = savedAt + input.sendAfterMs - Date.now() - 250;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        await shot(name("draft"));
        await wait("the preview branch", () => read().previews >= turn);
        if (first && manual) {
          await orbit();
          await pick();
        }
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
        await shot(name("exact"));
        fitting = false;
        if (!fits) problems.add("The top of the lift was clipped");
      }
      if (input.restartDraft) {
        watching = false;
        const model = lastModel;
        const reopen = async (loseDrawing?: string) => {
          live = false;
          lastModel = "";
          trace("close-unsent", { model, loseDrawing });
          windowPage = await input.restart(
            input.restartDraft === "send"
              ? { retire: { threadId, documentId: assembly.ref.documentId } }
              : loseDrawing
                ? { loseDrawing }
                : undefined,
          );
          await observe(windowPage);
          await wait("the unsent assembly", () => live && !!lastModel && parts >= positions, 60);
          const session = await ask(windowPage, (client) =>
            client["cad.subscribeSession"]({}).pipe(Stream.runHead),
          );
          if (session._tag !== "Some" || session.value._tag !== "signed-out")
            throw new Error("Expected to reopen signed out");
          const reopened = await ask(windowPage, (client) => client["cad.readDraft"]({ threadId }));
          if (
            reopened.revision !== draft.revision ||
            reopened.variableChanges.length !== 1 ||
            reopened.variableChanges[0]?.expression !== draft.variableChanges[0]?.expression ||
            reopened.variableChanges[0]?.name !== input.size
          )
            throw new Error("Restart lost the edit");
        };
        expectedFirst = model;
        await reopen();
        await shot("reopened-draft");
        if (
          lastModel !== model ||
          Math.abs(top - input.topAt(after)) > 0.001 ||
          last.includes("unavailable")
        )
          problems.add("Restart did not show the saved lift");
        if (input.restartDraft === "missing") {
          // Remove only the assembled file from this throwaway home. The part alone cannot
          // tell Weaver where its neighbours moved. Signing back in should solve them.
          reachedAt = undefined;
          targetHeight = null;
          await reopen(model);
          const bottom = windowPage.locator("[data-cad-status]");
          await bottom.getByText(/Some changes may not be visible/).waitFor({ timeout: 10_000 });
          await shot("missing-draft");
        }
        // Let the initial highlight finish before the session change redraws the panel.
        if (input.restartDraft === "send") await windowPage.waitForTimeout(7000);
        trace("sign-in");
        await windowPage.evaluate(() =>
          (
            window as typeof window & { desktopBridge: DesktopBridge }
          ).desktopBridge.openOnshapeSignIn(),
        );
        await ask(windowPage, (client) =>
          client["cad.subscribeSession"]({}).pipe(
            Stream.filter((session) => session._tag === "signed-in"),
            Stream.runHead,
          ),
        );
        if (input.restartDraft === "send") {
          if (read().main !== assembly.ref.microversionId || read().merges)
            throw new Error("Restart sent the edit");
          const reopened = controls(windowPage);
          await shot("signed-in");
          trace("Send");
          await reopened.send.click();
          await wait("the merge", () => read().merges >= 1);
          await shot("merge");
          await reopened.result.waitFor({ timeout: 60_000 });
          await shot("success");
          await reopened.result.waitFor({ state: "hidden", timeout: 15_000 });
          await confirmMain();
          if (read().value !== after || read().merges !== 1 || read().previews !== 2)
            problems.add("Expected one fresh workspace and one merge for the saved edit");
          await shot("refreshed");
          return;
        }
        await wait(
          "the regenerated lift",
          () => live && lastModel === model && !last.includes("unavailable"),
          60,
        );
        await shot("rebuilt-draft");
        if (read().main !== assembly.ref.microversionId || read().merges || read().previews !== 1)
          problems.add("Restart sent the edit or repeated the preview");
        return;
      }
      if (first && !quick) await editAndUndo();
      if (!quick) await input.recordedFrame();
      ticks.clear();
      const center = await send.evaluate((button) => {
        performance.clearMarks("robot-send");
        button.addEventListener("click", () => performance.mark("robot-send"), {
          capture: true,
          once: true,
        });
        const { x, y, width, height } = button.getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      });
      if (first) {
        await composer.evaluate((editor) => {
          editor.addEventListener("keydown", () => performance.mark("robot-key"), {
            capture: true,
            once: true,
          });
        });
      }
      if (input.sendAfterMs !== undefined) {
        await page.mouse.move(center.x, center.y);
        const delay = savedAt + input.sendAfterMs - Date.now();
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (read().value !== was || read().merges !== turn - 1)
        throw new Error("Main changed before Send");
      dismissed = false;
      trace(name("Send"), { part });
      const dispatchedAt = Date.now();
      if (quick) await page.mouse.click(center.x, center.y);
      else await send.click();
      if (first) {
        // Schedule from the actual click. Waiting for progress would hide a canceled Send.
        await composer.focus();
        await page.evaluate(async () => {
          const click = performance.getEntriesByName("robot-send")[0]!;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, click.startTime + 100 - performance.now())),
          );
        });
        await page.keyboard.type(input.question);
        const timing = await page.evaluate(() => {
          const sinceClick = performance.measure("robot-chat", "robot-send", "robot-key");
          return {
            clickedAt: performance.timeOrigin + sinceClick.startTime,
            sinceClick: sinceClick.duration,
          };
        });
        trace("first-key", {
          clickMs: timing.clickedAt - startedAt,
          sinceClick: timing.sinceClick,
        });
        await composer.press("Enter");
        trace("follow-up");
      }
      const clicked = await page.evaluate(
        () => performance.timeOrigin + performance.getEntriesByName("robot-send").at(-1)!.startTime,
      );
      trace(name("click"), {
        clickMs: clicked - startedAt,
        sinceSave: clicked - savedAt,
        sinceEnabled: clicked - enabledAt,
        sinceDispatch: clicked - dispatchedAt,
      });
      if (input.sendAfterMs !== undefined) {
        const targetTime = savedAt + input.sendAfterMs;
        // A cold import must not turn 2 s into 20 s. Driver setup can run late
        // during a redraw, so measure delivery from the actual mouse command.
        if (enabledAt > targetTime + 2000) problems.add("Send became available too late");
        if (clicked < targetTime - 1000) problems.add("Send was clicked too early");
        if (clicked - dispatchedAt > 1000)
          problems.add("Send click took too long to reach the app");
      }
      await wait(
        "Send to start",
        async () => {
          if (/nothing was sent/i.test(last)) throw new Error(last);
          return sending.isVisible();
        },
        30,
      );
      trace(name("sending"));
      await wait("the merge", () => read().merges >= turn);
      await shot(name("merge"));
      await result.waitFor({ timeout: 120_000 });
      const seconds = [...ticks];
      trace(name("result"), { seconds });
      if (seconds.length < 2 || seconds.some((tick, i) => i > 0 && tick < seconds[i - 1]!))
        problems.add("The send timer did not advance");
      if (first) {
        await result.click();
        await wait(
          "Send details",
          async () => (await result.getAttribute("aria-expanded")) === "true",
          5,
        );
        await shot("details");
        await result.click();
      }
      await shot(name("success"));
      await result.waitFor({ state: "hidden", timeout: 15_000 });
      trace(name("dismissed"));
      await confirmMain();
      await shot(name("refreshed"));
      if (quick) {
        fitting = false;
        if (!fits) problems.add("The top of the lift was clipped");
      }
      const final = read();
      const workspace = final.workspaceAt[turn - 1];
      if (workspace === undefined || reachedAt === undefined)
        throw new Error("Missing workspace request or changed drawing");
      trace(name("picture"), {
        drawMs: reachedAt - startedAt,
        workspaceMs: workspace - startedAt,
        workspaceAfterClick: workspace - clicked,
        sinceWorkspace: reachedAt - workspace,
        sinceSave: reachedAt - savedAt,
        budgetMs: input.shapeBudgetMs,
      });
      if (workspace > clicked + 2000) problems.add(name("Workspace requested too late after Send"));
      if (reachedAt > workspace + input.shapeBudgetMs)
        problems.add(name("Changed robot drew too late after the workspace request"));
      // An unfinished preview may need its own branch alongside the Send.
      const created = final.previews - branches;
      if (created !== 1 && !(quick && created === 2)) problems.add("Unexpected branch count");
      branches = final.previews;
      if (final.value !== target || final.merges !== turn)
        problems.add("Expected one merge per edit");
    };
    if (quick || input.restartDraft === "send" || input.preview) {
      // A cold Part Studio import disables Send even after the agent has saved the size.
      // Finish it before timing either edit, without orbiting or subscribing to a preview.
      await pick();
      await size(input.size);
      await ask(page, (client) =>
        client["cad.subscribeLocalCopy"]({ threadId }).pipe(
          Stream.filter(({ copy, syncing }) => !syncing && !!copy?.shapeStoredAt),
          Stream.runHead,
        ),
      );
      await shot("ready");
    }
    if (!input.preview) targetHeight = "raised";
    if (input.restartDraft === "send" || input.preview) {
      const field = await size(input.size);
      await field.fill(after + " mm");
      input.preview?.start();
      trace("Enter");
      await field.press("Enter");
    } else {
      await composer.click();
      await page.keyboard.type(prompt);
      trace("Enter");
      await composer.press("Enter");
    }
    if (input.preview) {
      await input.preview.check({
        wait,
        shot,
        send,
        panel,
        read,
        editHeight: input.preview.editHeight,
      });
      return problems;
    }
    await cycle(1);
    if (input.restartDraft) return problems;
    await page.getByText(input.answer, { exact: true }).waitFor();
    const value = await size(input.size);
    await value.fill(input.restore);
    targetHeight = "base";
    reachedAt = undefined;
    trace("return-Enter");
    await value.press("Enter");
    await cycle(2);
    if (quick) await editAndUndo();
    await panel.getByRole("button", { name: "Back to Parts" }).click();
    await list.waitFor();
    if (
      (await rowName.innerText()).trim() !== label ||
      (await row.getAttribute("aria-pressed")) !== "true"
    )
      problems.add("The chosen part was no longer selected in Parts");
    keepPick = false;
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "hidden" });
    await shot("finished");
    watching = false;
    const hash = await page.evaluate(() => location.hash);
    const beforeReopen = draws;
    live = false;
    trace("close");
    windowPage = await input.restart();
    await observe(windowPage);
    await windowPage.locator('section[aria-label^="CAD"]').waitFor({ timeout: 60_000 });
    if ((await windowPage.evaluate(() => location.hash)) !== hash)
      throw new Error("Restart did not return to the same chat");
    await wait(
      "the redrawn assembly",
      () => live && draws > beforeReopen && parts >= positions && Math.abs(top - base) < 0.001,
      60,
    );
    const current = await ask(windowPage, (client) => client["cad.readAssembly"]({ threadId }));
    trace("reopened-assembly", { main: current.assembly.ref.microversionId });
    await shot("reopened");
    const reopened = await ask(windowPage, (client) => client["cad.readDraft"]({ threadId }));
    if (
      current.assembly.ref.microversionId !== read().main ||
      current.assembly.ref.microversionId === assembly.ref.microversionId ||
      reopened.variableChanges.length !== 0 ||
      read().value !== before ||
      read().previews !== branches ||
      read().merges !== 2
    )
      problems.add("The second merge did not survive reopening");
    return problems;
  } catch (cause) {
    trace("failure", { reason: String(cause), status: last, ...read() });
    if (!windowPage.isClosed())
      await windowPage.screenshot({ path: NodePath.join(out, "failure.png") });
    throw cause;
  } finally {
    watching = false;
  }
}
