#!/usr/bin/env node
/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- a script run by hand that measures a separate process
/**
 * Measures the CAD panel in the built desktop app on this machine's GPU: frames while a reply streams,
 * and thread switches from the press on the sidebar row to a frame with the right model. The same
 * without the panel is the baseline. Run it with nothing else busy.
 *
 *   xvfb-run -a node scripts/scenarios/cad-panel/measure.ts [--out=<folder>] [--only="no CAD panel"|Small|Robot|Assembly]
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { ThreadId } from "@t3tools/contracts";
import type { Page } from "playwright-core";

import {
  addCopies,
  robotBodies,
} from "../../../apps/server/src/cad/models/measure/syntheticRobot.ts";
import { writeModelFile } from "../../../apps/server/src/cad/models/writeModelFile.ts";
import {
  addProject,
  ask,
  launch,
  makeTemporaryFolder,
  openAgentsPage,
  prepareHome,
  startThread,
} from "./app.ts";
import * as Onshape from "./onshape.ts";

const { values: options } = NodeUtil.parseArgs({
  options: { out: { type: "string" }, only: { type: "string" } },
});
/** `Robot` is one Part Studio with very many faces, `Assembly` very many parts from a few Part Studios. */
const SUBJECTS = ["no CAD panel", "Small", "Robot", "Assembly"];
if (options.only !== undefined && !SUBJECTS.includes(options.only)) {
  throw new Error(`--only is one of ${SUBJECTS.join(", ")}.`);
}
const isWanted = (name: string) => options.only === undefined || name.startsWith(options.only);
const out = NodePath.resolve(
  options.out ?? NodePath.join(import.meta.dirname, "../../../.cadsense-weaver/cad-panel-measure"),
);
NodeFS.mkdirSync(out, { recursive: true });
const folder = makeTemporaryFolder();
const port = await new Promise<number>((resolve) => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
    const address = server.address() as NodeNet.AddressInfo;
    server.close(() => resolve(address.port));
  });
});
const onshape = await Onshape.start({ folder, port, bolts: 573 });
onshape.sitDown("ada");
const home = prepareHome(folder);
const { page, kill } = await launch({
  home,
  onshapePort: port,
  gpu: true,
  log: NodePath.join(out, "app.log"),
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Frame {
  /** Milliseconds from the press until this frame was handed over. */
  readonly at: number;
  readonly title: string;
  readonly picture: "still" | "live" | null;
}
interface Watch {
  readonly frames: Array<Frame>;
}

/** Notes what every frame shows, from the next press of the mouse on. Runs in the page. */
const watchNextPress = () => {
  const watch: Watch = { frames: [] };
  Object.assign(globalThis, { cadWatch: watch });
  const look = (pressed: number) => () => {
    const panel = document.querySelector('section[aria-label^="CAD"]');
    const pictures = [...(panel?.querySelectorAll("canvas") ?? [])].filter(
      (canvas) => getComputedStyle(canvas).visibility !== "hidden",
    );
    // The store lays a still over the panel, and puts the viewer's own canvas in it when it is live.
    const isStill = pictures.some((canvas) => canvas.style.position === "absolute");
    const title =
      document.querySelector('[data-testid="composer-editor"]')?.getAttribute("aria-label") ?? "";
    const picture = isStill ? "still" : pictures.length > 0 ? "live" : null;
    const drawn = new MessageChannel();
    drawn.port1.onmessage = () =>
      watch.frames.push({ at: performance.now() - pressed, title, picture });
    drawn.port2.postMessage(null);
    if (watch.frames.length < 1_500) requestAnimationFrame(look(pressed));
  };
  const start = ({ timeStamp }: Event) => requestAnimationFrame(look(timeStamp));
  addEventListener("pointerdown", start, { capture: true, once: true });
};

const switchTo = async (page: Page, title: string, hasModel: boolean) => {
  // The sidebar shows only the newest threads at first.
  const more = page.getByText(/^Show \d+ more$/);
  if (await more.isVisible()) await more.click();
  await page.mouse.move(700, 450);
  await page.evaluate(watchNextPress);
  await page.locator("li[data-thread-item]", { hasText: title }).getByText(title).click();
  await page.waitForFunction(
    ([title, hasModel]) => {
      const { frames } = (globalThis as unknown as { cadWatch: Watch }).cadWatch;
      const last = frames.at(-1);
      return last?.title.endsWith(title) && (!hasModel || last.picture === "live");
    },
    [title, hasModel] as const,
    { timeout: 15_000 },
  );
  const { frames } = await page.evaluate(
    () => (globalThis as unknown as { cadWatch: Watch }).cadWatch,
  );
  const own = frames.filter((frame) => frame.title.endsWith(title));
  const live = own.find((frame) => frame.picture === "live");
  const end = frames.indexOf(live ?? own[0]!);
  return {
    text: own[0]!.at,
    picture: hasModel ? own.find((frame) => frame.picture !== null)!.at : null,
    interactive: live?.at ?? null,
    longestFrame: Math.max(
      ...frames.slice(1, end + 1).map((frame, index) => frame.at - frames[index]!.at),
      0,
    ),
  };
};
type Switch = Awaited<ReturnType<typeof switchTo>>;

/** The app's own frames and the viewer's, while a reply streams and the model is being turned. */
const stream = async (page: Page, seconds: number, turn: boolean) => {
  await page.getByTestId("composer-editor").click();
  await page.keyboard.type(`Write for ${seconds + 2} seconds`);
  await page.keyboard.press("Enter");
  await page.getByText("carries the load").last().waitFor();
  const worker = page.workers().find((one) => one.url().includes("cadViewer"));
  if (turn && worker === undefined) throw new Error("The viewer's worker was not found.");
  await worker?.evaluate(() => {
    const scope = globalThis as unknown as { drawn: number; counted?: true };
    scope.drawn = 0;
    if (scope.counted) return;
    scope.counted = true;
    const request = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (callback) =>
      request((now) => {
        scope.drawn += 1;
        callback(now);
      });
  });
  const counting = page.evaluate(async (ms) => {
    const gaps: Array<number> = [];
    const end = performance.now() + ms;
    for (let last = performance.now(); last < end;) {
      const now = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      gaps.push(now - last);
      last = now;
    }
    return gaps.slice(1);
  }, seconds * 1_000);
  if (turn) {
    await page.mouse.move(1_150, 500);
    await page.mouse.down();
    const end = performance.now() + seconds * 1_000;
    for (let step = 0; performance.now() < end; step += 1) {
      await page.mouse.move(1_150 + 150 * Math.sin(step / 20), 500 + 60 * Math.cos(step / 25));
      await wait(6);
    }
    await page.mouse.up();
  }
  const gaps = await counting;
  const drawn = turn
    ? await worker?.evaluate(() => (globalThis as unknown as { drawn: number }).drawn)
    : undefined;
  await page.getByRole("button", { name: /stop/i }).waitFor({ state: "detached", timeout: 15_000 });
  const total = gaps.reduce((sum, gap) => sum + gap, 0);
  return {
    appFps: (gaps.length / total) * 1_000,
    framesOver25ms: gaps.filter((gap) => gap > 25).length,
    longestFrame: Math.max(...gaps),
    modelFps: drawn === undefined ? null : drawn / seconds,
  };
};

const results: Record<string, unknown> = {
  cpu: NodeOS.cpus()[0]?.model,
};
try {
  page.setDefaultTimeout(10_000);
  await page.getByRole("textbox", { name: "Onshape link" }).waitFor({ timeout: 60_000 });
  await openAgentsPage(page);
  await page.getByRole("button", { name: "Sign in to Onshape" }).click();
  await page.getByText("Signed in as ada").waitFor();
  const { id } = await addProject(page, "Bracket", home.project);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  results.gpu = await page.evaluate(() => {
    const context = new OffscreenCanvas(1, 1).getContext("webgl2")!;
    const info = context.getExtension("WEBGL_debug_renderer_info");
    return String(context.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? context.RENDERER));
  });

  const titles = [
    "Plain one",
    "Plain two",
    "Small one",
    "Small two",
    "Robot one",
    "Robot two",
    "Assembly one",
    "Assembly two",
  ];
  const links = new Map<string, string>();
  for (const title of titles) links.set(title, await startThread(page, id, title));
  const threadIdOf = (title: string) =>
    ThreadId.make(decodeURIComponent(links.get(title)!.split("/").at(-1)!));
  const withModel = titles.slice(2, 6);
  for (const title of withModel) {
    await page.evaluate((link) => void (location.hash = link), links.get(title)!);
    await page.getByLabel(`Message ${title}`).waitFor();
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("button", { name: /^CAD/ }).click();
    await page.getByLabel("Onshape link").waitFor();
  }
  await page.evaluate((link) => void (location.hash = link), links.get("Plain one")!);
  await page.getByLabel("Message Plain one").waitFor();
  for (const title of withModel) {
    await ask(page, (client) =>
      client["cad.importPartStudio"]({
        threadId: threadIdOf(title),
        url: Onshape.PART_STUDIO_LINK,
      }),
    );
  }

  // More than one Part Studio may be, so no import makes it. It replaces the imported model on disk.
  const hash = (value: string | Uint8Array) =>
    NodeCrypto.createHash("sha256").update(value).digest("hex");
  const { bodies, edges } = robotBodies();
  const robot = addCopies(
    writeModelFile(bodies, edges, { partColors: {}, solidParts: {}, faceFeatureIds: {} }),
  );
  const models = NodePath.join(home.data, "userdata/cad-models");
  for (const [index, title] of ["Robot one", "Robot two"].entries()) {
    // Padding makes it another file, as another thread's model would be.
    const file = Buffer.concat([robot, Buffer.alloc(index * 4)]);
    const record = NodePath.join(models, "threads", `${hash(threadIdOf(title))}.json`);
    const saved = JSON.parse(NodeFS.readFileSync(record, "utf8"));
    saved.synced.modelId = hash(file);
    NodeFS.writeFileSync(NodePath.join(models, `${saved.synced.modelId}.cadm`), file);
    NodeFS.writeFileSync(record, JSON.stringify(saved));
  }
  results.load = NodeOS.loadavg()[0];
  results.robotMegabytes = Math.round(robot.length / 1e6);

  const reload = async () => {
    await page.reload();
    await page.getByLabel("Message Plain one").waitFor({ timeout: 30_000 });
    await wait(1_500);
  };
  const switches: Record<string, Array<Switch>> = {};
  const record = async (name: string, title: string, hasModel = true) => {
    const seen = await switchTo(page, title, hasModel);
    (switches[name] ??= []).push(seen);
    console.log(name, JSON.stringify(seen));
    // Long enough for the still to be saved.
    await wait(1_000);
  };
  for (let run = 0; run < 6 && isWanted("no CAD panel"); run += 1) {
    await record("no CAD panel", run % 2 === 0 ? "Plain two" : "Plain one", false);
  }
  await reload();
  for (const size of ["Small", "Robot"].filter(isWanted)) {
    await record(`${size}: never opened`, `${size} one`);
    await record(`${size}: never opened`, `${size} two`);
    for (let run = 0; run < 6; run += 1) {
      await record(`${size}: opened before`, `${size} ${run % 2 === 0 ? "one" : "two"}`);
    }
  }
  for (const title of ["Small one", "Robot one", "Small two", "Robot two"].filter(isWanted)) {
    await switchTo(page, "Plain one", false);
    await reload();
    await record(`${title.split(" ")[0]}: opened before a restart`, title);
  }
  if (isWanted("Assembly")) {
    results.assemblyParts = onshape.robot.partCount;
    const opened: Record<string, unknown> = {};
    // The second one finds every shape on this computer.
    for (const title of ["Assembly one", "Assembly two"]) {
      await page.evaluate((link) => void (location.hash = link), links.get(title)!);
      await page.getByLabel(`Message ${title}`).waitFor();
      await page.getByRole("button", { name: "Toggle right panel" }).click();
      await page.getByRole("button", { name: /^CAD/ }).click();
      await page.getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
      const start = performance.now();
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await page.getByRole("region", { name: "Parts", exact: true }).waitFor();
      const list = performance.now() - start;
      await page
        .getByRole("img", { name: "From Onshape. Mates are not checked", exact: true })
        .waitFor();
      opened[title] = { list, whole: performance.now() - start };
      console.log(title, JSON.stringify(opened[title]));
      await wait(1_000);
    }
    results.opened = opened;
    await switchTo(page, "Plain one", false);
    await reload();
    for (let run = 0; run < 7; run += 1) {
      const name = run === 0 ? "opened before a restart" : "opened before";
      await record(`Assembly: ${name}`, `Assembly ${run % 2 === 0 ? "one" : "two"}`);
    }
  }
  results.switches = switches;

  const streaming: Record<string, unknown> = {};
  for (const [name, title, turn] of [
    ["no CAD panel", "Plain one", false],
    ["Small, resting", "Small one", false],
    ["Small, being turned", "Small one", true],
    ["Robot, resting", "Robot one", false],
    ["Robot, being turned", "Robot one", true],
    ["Assembly, resting", "Assembly one", false],
    ["Assembly, being turned", "Assembly one", true],
  ] as const) {
    if (!isWanted(name)) continue;
    if (!(await page.getByLabel(`Message ${title}`).isVisible())) {
      await switchTo(page, title, title !== "Plain one");
    }
    await wait(500);
    streaming[name] = await stream(page, 4, turn);
    console.log(name, JSON.stringify(streaming[name]));
    await page.screenshot({ path: NodePath.join(out, `${name.replaceAll(/\W+/g, "-")}.png`) });
  }
  results.streaming = streaming;
} catch (error) {
  await page.screenshot({ path: NodePath.join(out, "failed.png") });
  results.failed = String(error);
  console.log(error, await page.locator('section[aria-label^="CAD"]').allInnerTexts());
} finally {
  NodeFS.writeFileSync(NodePath.join(out, "results.json"), JSON.stringify(results, null, 2));
  await kill();
  await onshape.site.close();
}
console.log(NodePath.join(out, "results.json"));
process.exit(results.failed === undefined ? 0 : 1);
