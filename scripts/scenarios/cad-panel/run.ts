#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- a script that plays one long scenario as plain promises
/**
 * Plays the whole CAD panel in the built desktop app with its real server, against a local Onshape:
 * the ordinary way through, then everything that can go wrong on it. Needs `pnpm build:desktop` first
 * and a display, which `xvfb-run -a` provides. Writes a report with a picture of every step.
 *
 *   xvfb-run -a node scripts/scenarios/cad-panel/run.ts [--out=<folder>] [--only=<parts of titles>] [--part=1/2] [--gpu]
 */
import * as NodeAssert from "node:assert";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  type CadDraft,
  CadModelHeader,
  CadOperation,
  type OnshapeFeature,
  OnshapeFeatureId,
  type ProjectId,
  ThreadId,
  type DesktopBridge,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Locator, Page } from "playwright-core";

import {
  type Interference,
  isAdd,
  isCreateBranch,
  isDeleteBranch,
  isDeleteFeature,
  isListRead,
  isMerge,
  isTableWrite,
  isUpdate,
  valueOf,
  withParameter,
} from "../../../apps/server/src/cad/batch/FakeOnshape.testkit.ts";
import {
  addProject,
  ask,
  launch,
  makeTemporaryFolder,
  openAgentsPage,
  prepareHome,
  type RunningApp,
  startThread,
} from "./app.ts";
import recordedBracket from "../../../apps/web/src/cad/edit/fixtures/bracket-features.json" with { type: "json" };
import recordedAgentHole from "./agent-hole.json" with { type: "json" };
import { GAS_SPRING_LINK } from "./robot.ts";
import * as Onshape from "./onshape.ts";
import * as Report from "./report.ts";

const { values: options } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    only: { type: "string" },
    part: { type: "string", default: "1/1" },
    gpu: { type: "boolean" },
  },
});
const reports = NodePath.join(import.meta.dirname, "../../../.cadsense-weaver");
NodeFS.mkdirSync(reports, { recursive: true });
const report = Report.make(
  options.out === undefined
    ? NodeFS.mkdtempSync(NodePath.join(reports, "cad-panel-run-"))
    : NodePath.resolve(options.out),
);
const folder = makeTemporaryFolder();
const onshapePort = await new Promise<number>((resolve) => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as NodeNet.AddressInfo;
    server.close(() => resolve(port));
  });
});
const onshape = await Onshape.start({ folder, port: onshapePort });
const home = prepareHome(folder);
const start = async () => {
  const started = await launch({
    home,
    onshapePort,
    gpu: options.gpu === true,
    log: NodePath.join(report.folder, "app.log"),
  });
  started.page.setDefaultTimeout(10_000);
  return started;
};
/** The server starts, and migrates its database, before the window has anything to show. */
const STARTUP_MS = 40_000;
let running: RunningApp;
let projectId: ProjectId;

/** A check says it all itself, and its class is only for `prove-scenario.ts`. */
const errorText = (error: unknown) =>
  error instanceof NodeAssert.AssertionError ? error.message : String(error);
/** One thing the user does and what they then see. A failed step ends its chapter, not the run. */
const step = async (title: string, play: (page: Page) => Promise<ReadonlyArray<string> | void>) => {
  const from = onshape.logs.map(({ events }) => events.length);
  const began = Date.now();
  let notes: ReadonlyArray<string> = [];
  let error: unknown;
  try {
    notes = (await play(running.page)) ?? [];
  } catch (cause) {
    error = cause;
  }
  const image = report.nextImage(title);
  const hasImage = await running.page
    .screenshot({ path: NodePath.join(report.folder, image), timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  report.add({
    title,
    image: hasImage ? image : null,
    notes,
    onshape: onshape.logs.flatMap(({ name, events }, at) =>
      events.slice(from[at]).map((event) => (at === 0 ? event : `${name}: ${event}`)),
    ),
    seconds: (Date.now() - began) / 1000,
    error: error === undefined ? null : errorText(error),
    isFinding: error instanceof NodeAssert.AssertionError,
  });
  if (error !== undefined) throw error;
};
const currentThread = async (page: Page) =>
  ThreadId.make(await page.evaluate(() => decodeURIComponent(location.hash.split("/").at(-1)!)));
const decodeModelHeader = Schema.decodeUnknownSync(Schema.fromJsonString(CadModelHeader));
const decodeOperations = Schema.decodeUnknownSync(Schema.Array(CadOperation));
const chapters: Array<{ readonly title: string; readonly play: () => Promise<void> }> = [];
const chapter = (title: string, play: () => Promise<void>) => void chapters.push({ title, play });

const check = (what: string, seen: unknown, expected: unknown) => {
  if (!NodeUtil.isDeepStrictEqual(seen, expected)) {
    throw new NodeAssert.AssertionError({
      message: `${what}: expected ${JSON.stringify(expected)}, saw ${JSON.stringify(seen)}.`,
    });
  }
  return `${what}: ${JSON.stringify(seen)}`;
};
const until = async (what: string, look: () => boolean | Promise<boolean>) => {
  for (const deadline = Date.now() + 10_000; !(await look());) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const panel = () => running.page.locator('section[aria-label^="CAD"]');
const button = (name: string | RegExp, inside: Page | Locator = panel()) =>
  inside.getByRole("button", { name, ...(typeof name === "string" ? { exact: true } : {}) });
const dialog = () => running.page.getByRole("alertdialog");
const card = (title: string) => panel().getByRole("region", { name: title, exact: true });
/** The card shows what needs a look. What went well is one click away. */
const openChanges = () => card("Ready to merge").locator("summary").click();
/** The model on screen is live once this gives it an answer for a click. */
/** What the card is called when Onshape built something else than the preview. */
const ANOTHER_SHAPE = "Onshape's shape is different";
const sees = (text: string | RegExp) => panel().getByText(text).first().waitFor();

/** What asks for the sign-in, also while its window is open. Gone once somebody is signed in. */
const signInButton = (within: Page | Locator) =>
  within.getByRole("button", { name: /^(Sign in to Onshape|Show window)$/ }).first();
const signIn = async () => {
  onshape.sitDown("ada");
  await running.page.getByRole("button", { name: "Sign in to Onshape" }).first().click();
};
/**
 * Signs in again where the machine kept no sign-in over a restart, as without a keyring. Asks the server,
 * because the panel looks the same while it does not know yet, and the server answers once it does.
 */
const signInAgain = async (page: Page) => {
  const session = await ask(page, (client) =>
    client["cad.subscribeSession"]({}).pipe(Stream.runHead),
  );
  if (Option.getOrThrow(session)._tag !== "signed-out") return;
  await signIn();
  await signInButton(page).waitFor({ state: "detached" });
};
/** Opens the form that sends a new part. */
const startSending = async (page: Page) => {
  await button("Send to Onshape").click();
  await signInAgain(page);
  await panel().getByLabel("Onshape Part Studio link").waitFor();
};
const threadLinks = new Map<string, string>();
/** By its link: a click on a sidebar row can land on another one while the list still moves. */
const showThread = async (title: string) => {
  await running.page.evaluate((link) => void (location.hash = link), threadLinks.get(title)!);
  await running.page.getByTestId("composer-editor").and(running.page.getByLabel(title)).waitFor();
};
const openThread = async (title: string) => {
  threadLinks.set(title, await startThread(running.page, projectId, title));
  await showThread(title);
};
const openCadPanel = async () => {
  await running.page.getByRole("button", { name: "Toggle right panel" }).click();
  await running.page.getByRole("button", { name: /^CAD/ }).click();
};
/** No navigation or clicks to recover the chat or its CAD, even after an interrupted send. */
const restartInPlace = async (stop: "quit" | "kill") => {
  const before = await running.page.evaluate(() => location.hash);
  await running[stop]();
  running = await start();
  await panel().waitFor({ timeout: STARTUP_MS });
  check("Same chat after restart", await running.page.evaluate(() => location.hash), before);
};
/** What a chapter that ended early may have left in a document it shares. */
const removeBranches = (document: typeof onshape.fake) => {
  for (const { id } of document.branches()) document.removeWorkspace(id);
};
/** A thread of its own with the bracket open, so no chapter depends on how another one ended. */
/** An earlier chapter may have merged features of its own. */
/** With as many features as the chapters before have left in main, because each can also be played alone. */
const openBracket = async (title: string) => {
  onshape.fake.clearInterference();
  onshape.sealHoles(false);
  onshape.addHole(false);
  onshape.refuseScripts(false);
  onshape.sitDown("ada");
  removeBranches(onshape.fake);
  await openThread(title);
  await openCadPanel();
  await panel().getByLabel("Onshape link").fill(Onshape.PART_STUDIO_LINK);
  await button("Open").click();
  await button(`${onshape.fake.main().studio.features.length} features`).waitFor();
};
const sendMessage = async (text: string) => {
  await running.page.getByTestId("composer-editor").click();
  await running.page.keyboard.type(text);
  await running.page.keyboard.press("Enter");
};
/** The agent changes a size, which is the quickest way to a draft with one change. */
const draftSize = async (name: "width" | "thk" | "plate_width", size: string) => {
  await sendMessage(`Set #${name} to ${size}`);
  await button(/^Send to Onshape/).waitFor();
};
/** The one button: sends, and merges by itself if there is nothing to decide. */
const sendAndMerge = () => button("Send to Onshape and merge").click();
/** The careful way beside it, which stops before the merge. */
const checkFirst = async () => {
  await button("More ways to send").click();
  await running.page.getByRole("menuitem", { name: "Check on a branch first" }).click();
};
const sendDraft = checkFirst;
const confirm = (name: string | RegExp) => button(name, dialog()).click();
const backToDraft = async () => {
  await button("Back to draft").click();
  await confirm("Delete branch");
  await button(/^Send to Onshape/).waitFor();
};
const waitForResultToClear = async () => {
  await card("Merged").or(card("In Onshape")).waitFor({ state: "detached", timeout: 30_000 });
};

const boreOnScreen = async () => {
  const canvas = (await panel().locator("canvas").first().boundingBox())!;
  // Both brackets fit by width. The camera keeps the model centered and leaves
  // a tool rail's width on each side. The bore is 18% of the fitted span above center.
  const span = canvas.width - 2 * 48;
  return {
    x: canvas.x + canvas.width / 2 - span * 0.013,
    y: canvas.y + canvas.height / 2 - span * 0.18,
  };
};
const pickBore = async (page: Page) => {
  // Until the model is live a click finds nothing, so it is repeated like a person would.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const { x, y } = await boreOnScreen();
    await page.mouse.click(x, y);
    const found = panel().getByLabel("Bore Diameter").waitFor({ timeout: 1_000 });
    if (
      await found.then(
        () => true,
        () => false,
      )
    )
      return;
  }
  throw new Error("The click never found the bore.");
};
/** What a crop of the page looks like, as rows of red, green and blue from the top left. */
const pixels = async (
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
) => {
  await page.mouse.move(10, 10);
  // The floating tools and their shadow would count as part of the model.
  const png = await page.screenshot({
    clip,
    style: 'section[aria-label^="CAD"] [role="toolbar"] { visibility: hidden; }',
  });
  return page.evaluate(
    async ([bytes, width, height]) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)]));
      const context = new OffscreenCanvas(width, height).getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return [...context.getImageData(0, 0, width, height).data];
    },
    [[...png], clip.width, clip.height] as const,
  );
};
/** "live" is the viewer's own canvas, "still" the stored picture that the store lays over the panel. */
const pictures = (page: Page) =>
  page.locator('section[aria-label^="CAD"] canvas').evaluateAll((canvases) =>
    canvases
      // The small pictures in the row of shapes are no model.
      .filter((canvas) => canvas.closest('[role="group"]') === null)
      .filter((canvas) => getComputedStyle(canvas).visibility !== "hidden")
      .map((canvas) => ((canvas as HTMLElement).style.position === "absolute" ? "still" : "live")),
  );
const untilShows = async (page: Page, picture: "live" | "still") => {
  for (const deadline = Date.now() + 6_000; ; await page.waitForTimeout(50)) {
    const shown = (await pictures(page)).join();
    if (shown === picture) return;
    if (Date.now() > deadline) throw new Error(`It shows "${shown}", not "${picture}".`);
  }
};
/** Waits until the model itself is on screen, and nothing says that it is loading or missing. */
const seesLiveModel = async (page: Page) => {
  const isLive = async () => {
    const notes = panel().getByText(/Loading|The model could not|no model to show/);
    return (await pictures(page)).join() === "live" && (await notes.count()) === 0;
  };
  for (const deadline = Date.now() + 6_000; !(await isLive()); await page.waitForTimeout(50)) {
    if (Date.now() > deadline) throw new Error("The live model never showed.");
  }
  // The frame after the one that made it live.
  await page.waitForTimeout(300);
};
const seesNoModel = async (page: Page) => check("Models on screen", await pictures(page), []);
/** Every text of the panel that matches, in any frame until all of them are asked for. */
const watchWords = async (page: Page, words: RegExp) => {
  await page.evaluate((source) => {
    const seen = { words: new Set<string>(), isOver: false };
    Object.assign(globalThis, { cadWords: seen });
    const look = () => {
      const { innerText = "" } =
        document.querySelector<HTMLElement>('section[aria-label^="CAD"]') ?? {};
      for (const [found] of innerText.matchAll(new RegExp(source, "g"))) seen.words.add(found);
      if (!seen.isOver) requestAnimationFrame(look);
    };
    look();
  }, words.source);
  return {
    until: (word: string) =>
      page.waitForFunction(
        (word) =>
          (globalThis as unknown as { cadWords: { words: Set<string> } }).cadWords.words.has(word),
        word,
        { timeout: 60_000 },
      ),
    all: () =>
      page.evaluate(() => {
        const { cadWords } = globalThis as unknown as {
          cadWords: { words: Set<string>; isOver: boolean };
        };
        cadWords.isOver = true;
        return [...cadWords.words];
      }),
  };
};
/** Counts, in every frame until it is asked, how often a model comes on screen where there was none. */
const watchPictures = async (page: Page) => {
  await page.evaluate(() => {
    const seen = { times: 0, isThere: false, isOver: false };
    Object.assign(globalThis, { cadSeen: seen });
    const look = () => {
      const canvases = document.querySelectorAll('section[aria-label^="CAD"] canvas');
      const isThere = [...canvases].some(
        (canvas) => getComputedStyle(canvas).visibility !== "hidden",
      );
      if (isThere && !seen.isThere) seen.times += 1;
      seen.isThere = isThere;
      if (!seen.isOver) requestAnimationFrame(look);
    };
    look();
  });
  return () =>
    page.evaluate(() => {
      const { cadSeen } = globalThis as unknown as { cadSeen: { times: number; isOver: boolean } };
      cadSeen.isOver = true;
      return cadSeen.times;
    });
};
/** Which drawings the panel shows one after the other, by their labels, and the longest time without any. */
const watchDrawings = async (page: Page) => {
  await page.evaluate(() => {
    const seen = { labels: Array<string>(), longest: 0, last: performance.now(), isOver: false };
    Object.assign(globalThis, { cadDrawings: seen });
    const look = () => {
      const now = performance.now();
      const view = document.querySelector('section[aria-label^="CAD"]');
      const isThere = [...(view?.querySelectorAll("canvas") ?? [])].some(
        (canvas) =>
          canvas.closest('[role="group"]') === null &&
          getComputedStyle(canvas).visibility !== "hidden",
      );
      if (isThere) seen.last = now;
      seen.longest = Math.max(seen.longest, now - seen.last);
      const label = isThere && view?.querySelector('[role="img"][aria-label]')?.ariaLabel;
      if (label && label !== seen.labels.at(-1)) seen.labels.push(label);
      if (!seen.isOver) requestAnimationFrame(look);
    };
    look();
  });
  return () =>
    page.evaluate(() => {
      const { cadDrawings } = globalThis as unknown as {
        cadDrawings: { labels: Array<string>; longest: number; isOver: boolean };
      };
      cadDrawings.isOver = true;
      return { labels: cadDrawings.labels, longest: cadDrawings.longest };
    });
};
const LOCAL_SHAPE = "Local only";
const BRANCH_SHAPE = "Onshape · Temporary branch";
/** The selected tile can change while the old canvas stays live. The label follows the drawing,
 * and Views is enabled once the viewer has the requested model. */
const waitForDrawing = async (name: string | RegExp) => {
  await panel().getByRole("img", { name, exact: true }).waitFor();
  await panel().getByRole("button", { name: "Views", exact: true, disabled: false }).waitFor();
};
/** Where the bracket is on screen, from left to right, in the part of the panel that no control covers. */
const bracketOnScreen = async (page: Page) => {
  await seesLiveModel(page);
  const canvas = (await panel().locator("canvas").first().boundingBox())!;
  // Keep both corners of the tilted bracket in the crop as the comparison panel resizes the view.
  const width = Math.round(canvas.width);
  const height = Math.round(canvas.height / 2);
  const y = Math.round(canvas.y + (canvas.height - height) / 2);
  const data = await pixels(page, { x: Math.round(canvas.x), y, width, height });
  const lit = Array.from({ length: width }, (_, column) =>
    Array.from({ length: height }, (_, row) => data[(row * width + column) * 4 + 1]!),
  ).map((column) => column.some((green) => green > 120));
  if (!lit.includes(true)) throw new Error("No model is drawn.");
  return { canvas, left: lit.indexOf(true), right: lit.lastIndexOf(true) };
};
/** How wide the bracket is on screen, in percent of the view's height, which its scale follows. */
const widthOnScreen = async (page: Page) => {
  const { canvas, left, right } = await bracketOnScreen(page);
  return Math.round(((right - left) / canvas.height) * 100);
};
/** Leave room for a larger version so the viewer can keep the same scale. */
const zoomOut = async (page: Page) => {
  const fitted = await widthOnScreen(page);
  const { x, y } = await boreOnScreen();
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 240);
  await until("a smaller bracket", async () => (await widthOnScreen(page)) < fitted - 3);
  return { fitted, zoomed: await widthOnScreen(page) };
};
/** A size as the saved draft has it. */
const draftValue = async (page: Page, feature: keyof typeof Onshape.FEATURES) => {
  const threadId = await currentThread(page);
  const draft = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
  return Onshape.sizeOf(draft.workingFeatures, feature);
};
/** Waits until the saved draft has this size. */
const untilDraft = async (feature: keyof typeof Onshape.FEATURES, size: number) => {
  for (const deadline = Date.now() + 5_000; ;) {
    const seen = await draftValue(running.page, feature);
    if (seen === size) return;
    if (Date.now() > deadline) throw new Error(`The draft's ${feature} is ${seen}, not ${size}.`);
  }
};
/** A picked face is drawn blue, and the bracket is a pale gray. */
const isBorePicked = async (page: Page) => {
  await seesLiveModel(page);
  const { x, y } = await boreOnScreen();
  const [red = 0, green = 0, blue = 0] = await pixels(page, { x: x - 10, y, width: 1, height: 1 });
  if (blue < 100) throw new Error(`No model is drawn there, only ${red}, ${green}, ${blue}.`);
  return blue > red * 2;
};

chapter("The ordinary way", async () => {
  /** With nothing focused. The machine's own clipboard is not touched. */
  const pasteAnywhere = (text: string) =>
    running.page.evaluate((pasted) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      const event = { clipboardData, bubbles: true, cancelable: true };
      document.body.dispatchEvent(new ClipboardEvent("paste", event));
    }, text);
  const startLink = () => running.page.getByRole("textbox", { name: "Onshape link" });
  await step("The first screen asks for a link", () =>
    startLink().waitFor({ timeout: STARTUP_MS }),
  );
  await step("The app waits while Onshape's page is open", async (page) => {
    // Not the robot, whose parts another chapter watches as they come for the first time.
    await pasteAnywhere(Onshape.SHARED_LINK);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByText("Waiting for you to sign in").waitFor();
  });
  await step("Signed in, it goes on to a project with the part and a chat", async (page) => {
    onshape.sitDown("ada");
    await page.locator('section[aria-label="CAD: Shared bracket"]').waitFor();
    await page.getByRole("button", { name: /^New thread in Shared bracket/ }).waitFor();
    await page.getByTestId("composer-editor").waitFor();
    await button("Measure").waitFor();
  });
  await step("The first message makes it a thread of that project", async (page) => {
    await sendMessage("Hello");
    await until("the thread", () => page.evaluate(() => !location.hash.startsWith("#/draft/")));
    await page.locator('section[aria-label="CAD: Shared bracket"]').waitFor();
    await page.getByTestId("sidebar-draft-row").waitFor({ state: "detached" });
  });
  await step("A link without access says so, and makes no project", async (page) => {
    await page.keyboard.press("ControlOrMeta+K");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByRole("combobox").fill("> new project");
    await palette.getByRole("option", { name: "New project" }).click();
    await startLink().fill(Onshape.PRIVATE_LINK);
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "ada can't open this link" }).waitFor();
    const folders = NodeFS.readdirSync(NodePath.join(home.data, "projects"));
    return [check("Folders of projects", folders, ["shared-bracket"])];
  });
  await step("The right panel offers CAD", async (page) => {
    ({ id: projectId } = await addProject(page, "Bracket", home.project));
    await openThread("The ordinary way");
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("button", { name: /^CAD/ }).waitFor();
  });
  await step("CAD asks for a link", async (page) => {
    await page.getByRole("button", { name: /^CAD/ }).click();
    await panel().getByLabel("Onshape link").waitFor();
  });
  await step("Another link is refused", async () => {
    await panel().getByLabel("Onshape link").fill("https://cad.onshape.com/documents");
    await button("Open").click();
    await sees("This is not the link of an Onshape document.");
  });
  await step("A link without access says so", async () => {
    await panel().getByLabel("Onshape link").fill(Onshape.PRIVATE_LINK);
    await button("Open").click();
    await sees("Your Onshape account can't open this link.");
  });
  await step("The Part Studio opens, and says that Onshape gave no shape", async () => {
    onshape.withholdShape(true);
    await panel().getByLabel("Onshape link").fill(Onshape.PART_STUDIO_LINK);
    await button("Open").click();
    await button("14 features").waitFor();
    await sees("Onshape gave no shape for the 1 part of this Part Studio. Sync to ask again.");
  });
  await step("A sync brings the shape", async (page) => {
    onshape.withholdShape(false);
    onshape.reads.length = 0;
    await button(/Sync/).click();
    await seesLiveModel(page);
    return [
      // Sorted, because the shape's two halves are asked for together.
      check("Reads", onshape.reads.toSorted(), [
        "elements",
        "featurescript",
        "gltf",
        "parts",
        "tessellatededges",
      ]),
    ];
  });
  await step("A click on the bore opens its size", pickBore);
  await step("The new size is a change in the draft", async () => {
    const size = panel().getByLabel("Bore Diameter");
    await size.fill("10 mm");
    await size.press("Enter");
    await button("1 change").getByText("1", { exact: true }).waitFor();
    return [check("Main's bore", onshape.mainSize("bore"), 8)];
  });
  await step("The agent adds a change through its tools", async () => {
    await sendMessage("Set #width to 100 mm");
    await button("2 changes").getByText("2", { exact: true }).waitFor();
    await running.page.getByText("I set #width to 100 mm in the draft").waitFor();
  });
  await step("Undo takes back the agent's change", async () => {
    await button(/^Undo/).click();
    await button("1 change").getByText("1", { exact: true }).waitFor();
  });
  await step("Redo brings it back", async () => {
    await button(/^Redo/).click();
    await button("2 changes").getByText("2", { exact: true }).waitFor();
  });
  const landing = Promise.withResolvers<void>();
  await step("Send works on a temporary branch", async () => {
    onshape.fake.interfere({ on: isUpdate, before: Effect.promise(() => landing.promise) });
    await sendDraft();
    await card("Checking in Onshape").waitFor();
  });
  let rebuilt = 0;
  await step("The rebuilt shape shows before the merge", async (page) => {
    landing.resolve();
    await card("Ready to merge").waitFor();
    await waitForDrawing(BRANCH_SHAPE);
    rebuilt = await widthOnScreen(page);
    return [
      `The bracket's width on screen is ${rebuilt}% of the view's height`,
      check("Branches", onshape.fake.branches().length, 1),
      check("Main's width", onshape.mainSize("width"), 80),
    ];
  });
  await step("The synced shape is one click away, and narrower", async (page) => {
    await button("Main, from Onshape").click();
    await waitForDrawing("Onshape Main. As last synced");
    const synced = await widthOnScreen(page);
    // Seen at an angle, 80 mm instead of 100 takes about 14% off the whole bracket's width.
    const share = synced / rebuilt;
    return [
      `Its width is ${synced}% of the view's height now, ${Math.round(share * 100)}% of before`,
      check("About as much narrower as it should be", share > 0.78 && share < 0.94, true),
    ];
  });
  await step("One click merges the checked branch", async () => {
    await button("Branch, from Onshape").click();
    await button("Merge 2 changes").click();
    await card("Merged").waitFor();
    await until("the branch to be deleted", () => onshape.fake.branches().length === 0);
    return [
      check("Main's bore", onshape.mainSize("bore"), 10),
      check("Main's width", onshape.mainSize("width"), 100),
      check("Branches", onshape.fake.branches().length, 0),
    ];
  });
  await step("Sync brings in someone else's change", async () => {
    await waitForResultToClear();
    onshape.editMain("thickness", "16 mm");
    const reads = onshape.reads.length;
    await button(/Sync/).click();
    await until("the new model to be read", () =>
      onshape.reads.slice(reads).includes("featurescript"),
    );
    await untilDraft("thickness", 16);
    await seesLiveModel(running.page);
    return ["The draft's thickness: 16"];
  });
});

chapter("A part before the first message", async () => {
  const row = () => running.page.getByTestId("sidebar-draft-row");
  const isDraft = (page: Page) => page.evaluate(() => location.hash.startsWith("#/draft/"));
  await step("A new chat offers CAD, and opens a part", async (page) => {
    onshape.fake.clearInterference();
    onshape.sitDown("ada");
    removeBranches(onshape.fake);
    // Something to go to and come back from.
    await openThread("Beside the empty chat");
    await page.evaluate(() => void (location.hash = "#/"));
    await page.getByRole("heading", { name: /^What should we work on/ }).waitFor();
    await openCadPanel();
    check("Nothing is open, so the list says nothing", await row().count(), 0);
    await panel().getByLabel("Onshape link").fill(Onshape.PART_STUDIO_LINK);
    await button("Open").click();
    await button("14 features").waitFor();
    await seesLiveModel(page);
    await row().getByText("Bracket").first().waitFor();
    return [check("It is no thread yet", await isDraft(page), true)];
  });
  await step("A restart returns to the part before the first message", async () => {
    await restartInPlace("kill");
    await button("14 features").waitFor();
    await seesLiveModel(running.page);
    await signInAgain(running.page);
  });
  await step("Another chat, and back: the part is still there", async (page) => {
    await showThread("Beside the empty chat");
    await panel().waitFor({ state: "detached" });
    await row().click();
    // The project picker inside the sentence can add a space before the question mark
    // in the accessible name. Check the displayed sentence and the picker separately.
    const question = page
      .getByRole("heading")
      .filter({ hasText: "What should change on Bracket?" });
    await question.getByRole("combobox", { name: "Bracket" }).waitFor();
    await button("14 features").waitFor();
    await seesLiveModel(page);
  });
  await step("The first message goes to the agent, who has the part", async (page) => {
    await sendMessage("Set #width to 92 mm");
    // From then on the address names the thread, which the questions below are about.
    await until("the thread of the message", async () => !(await isDraft(page)));
    await untilWidth(page, 92);
    await agentSaid(page, "I set #width to 92 mm");
    await lineUnder(page, "Set #width to 92 mm")
      .getByRole("img", { name: "1 change to the model", exact: true })
      .waitFor();
    await row().waitFor({ state: "detached" });
    return [check("On screen", await panel().getByRole("button", { name: "1 change" }).count(), 1)];
  });
  await step(
    "Another CAD starts at the first screen, and this chat keeps its part",
    async (page) => {
      await button("Open another CAD").click();
      await page.getByRole("main", { name: "Home" }).getByLabel("Onshape link").waitFor();
      await page.goBack();
      await button("14 features").waitFor();
      await panel().getByRole("button", { name: "1 change" }).waitFor();
    },
  );
});

chapter("A link in a chat", async () => {
  /** Into the message box, as one paste. The machine's own clipboard is not touched. */
  const pasteInMessage = async (text: string) => {
    const box = running.page.getByTestId("composer-editor");
    await box.click();
    await box.evaluate((element, pasted) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      const event = { clipboardData, bubbles: true, cancelable: true };
      element.dispatchEvent(new ClipboardEvent("paste", event));
    }, text);
  };
  /** Above the message box, and not in the panel. */
  const offer = (name: string) => running.page.getByRole("button", { name, exact: true });
  const beside = () => offer("Open beside this chat");
  const inProject = () => offer("Open in a new project");
  await step("Pasted into an empty chat and sent at once, the agent has the part", async (page) => {
    onshape.fake.clearInterference();
    onshape.sitDown("ada");
    removeBranches(onshape.fake);
    await openThread("Before the link");
    await page.evaluate(() => void (location.hash = "#/"));
    await page.getByRole("heading", { name: /^What should we work on/ }).waitFor();
    await pasteInMessage(Onshape.PART_STUDIO_LINK);
    await page.getByText("The link opens beside this chat").waitFor();
    await page.keyboard.type(" Set #width to 93 mm");
    await page.keyboard.press("Enter");
    await until("the thread", () => page.evaluate(() => !location.hash.startsWith("#/draft/")));
    await untilWidth(page, 93);
    await agentSaid(page, "I set #width to 93 mm");
    await panel().getByRole("button", { name: "1 change" }).waitFor();
  });
  await step("With a CAD, the chat offers only a new project, and keeps its own", async (page) => {
    await pasteInMessage(Onshape.SHARED_LINK);
    await inProject().waitFor();
    const isOffered = await beside().count();
    await inProject().click();
    // The project of that document is there already, and gets another chat.
    await page.locator('section[aria-label="CAD: Shared bracket"]').waitFor();
    await page.goBack();
    await panel().getByRole("button", { name: "1 change" }).waitFor();
    const message = await page.getByTestId("composer-editor").innerText();
    await page.keyboard.press("Escape");
    return [
      check("Offers to open beside it", isOffered, 0),
      check("The message", message.trim(), Onshape.SHARED_LINK),
    ];
  });
  await step("A chat with messages opens it beside when asked to", async (page) => {
    await showThread("Before the link");
    await pasteInMessage(Onshape.SHARED_LINK);
    await inProject().waitFor();
    await beside().click();
    await page.locator('section[aria-label="CAD: Shared bracket"]').waitFor();
    await inProject().waitFor({ state: "detached" });
  });
});

chapter("Two threads", async () => {
  await step("The first thread has a picked face", async (page) => {
    await openBracket("First thread");
    await pickBore(page);
    return [check("Bore is blue", await isBorePicked(page), true)];
  });
  await step("The second thread opens the same part with nothing picked", async (page) => {
    await openBracket("Second thread");
    await page.waitForTimeout(500);
    return [check("Bore is blue", await isBorePicked(page), false)];
  });
  await step("Its change stays its own", async () => {
    await draftSize("width", "130 mm");
    await showThread("First thread");
    await button("14 features").waitFor();
    return [check("Changes in the first thread", await button(/^Send to Onshape/).count(), 0)];
  });
  await step(
    "A part made much wider while its thread is closed opens all in view",
    async (page) => {
      await showThread("Second thread");
      await seesLocalShape(page);
      const threadId = await currentThread(page);
      await showThread("First thread");
      await seesLiveModel(page);
      await ask(page, (client) =>
        Effect.gen(function* () {
          const { revision, workingFeatures } = yield* client["cad.readDraft"]({ threadId });
          const width = workingFeatures.find(
            ({ featureId }) => featureId === Onshape.FEATURES.width,
          )!;
          const feature = withParameter(width, "lengthValue", { expression: "300 mm" });
          const operations = [{ _tag: "update-feature", feature }] as const;
          const next = yield* client["cad.updateDraft"]({ threadId, revision, operations });
          // Built before anybody looks, or it would grow in front of them.
          yield* client["cad.subscribeLocalRebuild"]({ threadId }).pipe(
            Stream.filter(({ result }) => result?.draftRevision === next.revision),
            Stream.runHead,
          );
        }),
      );
      await showThread("Second thread");
      await seesLocalShape(page);
      const { canvas, left, right } = await bracketOnScreen(page);
      const room = Math.min(left, canvas.width - right);
      return [
        `Beside the bracket ${Math.round(room)} pixels are free`,
        check("Neither end is cut off", room > 5, true),
      ];
    },
  );
});

chapter("A window of its own", async () => {
  await step("Open the bracket", async () => {
    await openBracket("Popped out");
    await seesLiveModel(running.page);
  });
  /** Through the palette, because the thread's own menu is the system's and cannot be driven. */
  const choose = async (page: Page, what: RegExp) => {
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByRole("combobox").fill("pop out");
    await palette.getByRole("option", { name: what }).click();
  };
  await step("Windows for threads are turned on", async (page) => {
    await choose(page, /^Thread pop-out windows/);
    await page
      .getByRole("switch", { name: /pop-out/i })
      .first()
      .click();
    await showThread("Popped out");
    await button("14 features").getByText("14", { exact: true }).waitFor();
  });
  let own: Page | undefined;
  await step("The thread's own window shows the live model", async (page) => {
    [own] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 10_000 }),
      // Not "Thread: Pop Out into Window", which is the setting of its shortcut.
      choose(page, /^Pop out into window/),
    ]);
    const inside = own.locator('section[aria-label^="CAD"]');
    await inside
      .getByRole("button", { name: "14 features" })
      .getByText("14", { exact: true })
      .waitFor({ timeout: 10_000 });
    await untilShows(own, "live");
    await own.screenshot({ path: NodePath.join(report.folder, "own-window.png") });
  });
  await step("Another thread beside it is live, and the window keeps its picture", async (page) => {
    await openBracket("Beside it");
    await pickBore(page);
    await untilShows(page, "live");
    await untilShows(own!, "still");
  });
  await step("Closing it gives the panel back to the main window", async (page) => {
    await own!.close();
    await showThread("Popped out");
    // Nothing crashed, so the panel is there without another click.
    await button("14 features").getByText("14", { exact: true }).waitFor();
    await pickBore(page);
    await untilShows(page, "live");
  });
});

chapter("A new hole", async () => {
  const WARNING = "Not where you clicked";
  /** Spots on the plate, in the sizes that other chapters leave behind too. */
  const LEFT_OF_BOSS = { x: 0.3, y: 0.46 };
  const RIGHT_OF_BOSS = { x: 0.72, y: 0.52 };
  const addHole = async (page: Page, spot = LEFT_OF_BOSS) => {
    await button("Add hole").click();
    // On Main, while the draft has changes, that goes to this computer's shape first.
    await seesLiveModel(page);
    await panel().getByText("Click a flat face where the hole goes.", { exact: true }).waitFor();
    const canvas = (await panel().locator("canvas").first().boundingBox())!;
    await page.mouse.click(canvas.x + canvas.width * spot.x, canvas.y + canvas.height * spot.y);
    const form = panel().getByRole("form", { name: "Add hole" });
    await form.getByLabel("Across, from the origin").waitFor();
    await button("Add hole", form).click();
    await form.waitFor({ state: "detached" });
    await button(/^Send to Onshape/).waitFor();
  };
  const readyAndChecked = async (page: Page) => {
    await card("Ready to merge").waitFor();
    await seesLiveModel(page);
  };
  await step("Open the bracket", () => openBracket("A new hole"));
  await step("A hole by hand is previewed before anything is sent", async (page) => {
    // Until this computer has built the part as Onshape has it, there is no name for its faces.
    await rebuiltHere(page, 14);
    const calls = onshape.asked();
    await addHole(page);
    const result = await rebuiltHere(page, 16);
    await seesLocalShape(page);
    return [
      check("Where the build stopped", result.stop, null),
      check("Asked of Onshape", onshape.asked() - calls, 0),
    ];
  });
  await step("The next hole started on Main goes to the preview", async (page) => {
    await button(/^Main/).click();
    await seesLiveModel(page);
    // The features stay in front of the model until they are closed.
    await button("Close").click();
    await addHole(page, RIGHT_OF_BOSS);
    const { stop } = await rebuiltHere(page, 18);
    await seesLocalShape(page);
    await button(/^Undo/).click();
    await rebuiltHere(page, 16);
    return [check("Where the build stopped", stop, null)];
  });
  await step("A hole that lands where the user clicked gets no warning", async (page) => {
    await sendDraft();
    await readyAndChecked(page);
    // The check runs once the model is live.
    await page.waitForTimeout(1_000);
    const warnings = panel().getByText(/Not where you clicked|could not check/);
    return [check("Warnings", await warnings.count(), 0)];
  });
  await step("Back to the draft", async () => {
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
  });
  await step("The same hole, sealed inside the part, is named before the merge", async (page) => {
    onshape.sealHoles(true);
    await sendDraft();
    // The preview has the hole open, so both checks find it.
    await card(ANOTHER_SHAPE).waitFor();
    await seesLiveModel(page);
    await sees(WARNING);
    const said = await panel().getByText(WARNING).first().innerText();
    return [said, check("It names the hole", said.includes("Hole 1"), true)];
  });
  await step("When Onshape will not say, the user hears that nobody checked", async () => {
    await button("Discard").click();
    await confirm("Delete branch");
    onshape.sealHoles(false);
    onshape.refuseScripts(true);
    await sendDraft();
    await card("Ready to merge").waitFor();
    await sees("Weaver could not check where the new holes landed");
    return [check("Warnings", await panel().getByText(WARNING).count(), 0)];
  });
});

chapter("Onshape builds something else", async () => {
  /** The marks on the model, in pixels: how many, and how much of its width they reach over. */
  const orangeOnModel = async (page: Page, source: string) => {
    await waitForDrawing(source);
    await seesLiveModel(page);
    const canvas = (await panel().locator("canvas").first().boundingBox())!;
    // Not the card over it, whose title is nearly orange too.
    const below = (await panel().getByRole("region").first().boundingBox())!;
    const width = Math.round(canvas.width * 0.7);
    const y = Math.round(canvas.y + canvas.height * 0.2);
    const height = Math.round(below.y) - y;
    const data = await pixels(page, { x: Math.round(canvas.x), y, width, height });
    const marked = Array.from({ length: width * height }, (_, at) => at).filter((at) => {
      const [red = 0, green = 0, blue = 0] = data.slice(at * 4, at * 4 + 3);
      return red > 110 && red > green * 1.3 && green > blue * 1.3;
    });
    const across = marked.map((at) => at % width);
    const reach = across.reduce((most, x) => Math.max(most, x), 0) - Math.min(...across, width);
    return { count: marked.length, share: Math.max(0, reach) / width };
  };
  await step("Open the bracket", () => openBracket("Something else"));
  await step("A hole that nobody asked for is named, and orange on the model", async (page) => {
    await draftSize("width", "90 mm");
    onshape.addHole(true);
    await sendDraft();
    await card(ANOTHER_SHAPE).waitFor();
    check("Ready to merge", await card("Ready to merge").count(), 0);
    await sees("The part on the temporary branch differs from the preview in one place.");
    // As deep as the plate is thick, which other chapters change.
    const thick = onshape.mainSize("thickness");
    const place = `Onshape has less material around (22; -4; ${thick / 2}) mm, in an area of 6 × 6 × ${thick} mm.`;
    await sees(place);
    const { count, share } = await orangeOnModel(page, BRANCH_SHAPE);
    return [
      place,
      check("It is marked", count > 20, true),
      // Six millimeters of ninety, and not the whole plate.
      check("Only there", share < 0.2, true),
    ];
  });
  await step("The preview beside it has nothing orange", async (page) => {
    await button(/^Now, from this computer/).click();
    const { count } = await orangeOnModel(page, LOCAL_SHAPE);
    await button("Branch, from Onshape. It differs from the preview").click();
    return [check("It is marked", count > 20, false)];
  });
  await step("Ask agent writes it into the chat", async (page) => {
    await button("Ask agent").click();
    await page
      .getByTestId("composer-editor")
      .getByText("Look at the differences with cad_check")
      .waitFor();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
  });
  await step("It waits for an explicit choice of the other shape", async () => {
    await button("Merge anyway").waitFor();
    await card(ANOTHER_SHAPE)
      .getByText(/differs from your preview/)
      .waitFor();
    return [check("Main's width", onshape.mainSize("width") === 90, false)];
  });
  await step("Once Onshape builds the same, the card is ready again", async (page) => {
    await button("Discard").click();
    await confirm("Delete branch");
    onshape.addHole(false);
    await sendDraft();
    await card("Ready to merge").waitFor();
    await openChanges();
    await sees("Onshape built the same shape as this computer did.");
    return [check("It is marked", (await orangeOnModel(page, BRANCH_SHAPE)).count > 20, false)];
  });
  await step("Merge anyway merges the branch that was checked", async (page) => {
    await button("Discard").click();
    await confirm("Delete branch");
    await draftSize("width", "92 mm");
    // Send is there from the change before, and Weaver refuses to send a draft that nobody has seen yet.
    await untilWidth(page, 92);
    await agentSaid(page, "I set #width to 92 mm");
    onshape.addHole(true);
    await sendDraft();
    await card(ANOTHER_SHAPE).waitFor();
    // The stand-in would drill it in main too, where other chapters do not expect it.
    onshape.addHole(false);
    await button("Merge anyway").click();
    await card("Merged").waitFor();
    return [check("Main's width", onshape.mainSize("width"), 92)];
  });
});

chapter("A feature that does not rebuild", async () => {
  await step("Open the bracket", () => openBracket("Does not rebuild"));
  await step("The failed feature is named, and main is untouched", async () => {
    await draftSize("width", "999 mm");
    const before = onshape.mainSize("width");
    await sendDraft();
    await card("#width does not work in Onshape").waitFor();
    return [check("Main's width", onshape.mainSize("width"), before)];
  });
  await step("Ask agent writes it into the chat", async (page) => {
    await button("Ask agent").click();
    await page.getByTestId("composer-editor").getByText("do not work in Onshape").waitFor();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
  });
  await step("Discard keeps the draft", async () => {
    await backToDraft();
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
});

chapter("A conflict", async () => {
  await step("Open the bracket", () => openBracket("A conflict"));
  await step("Both sides changed the same size", async () => {
    await draftSize("width", "110 mm");
    onshape.editMain("width", "120 mm");
    await sendDraft();
    await card("1 conflict with Onshape").waitFor();
    return [check("Main's width", onshape.mainSize("width"), 120)];
  });
  await step("Back to the draft", async () => {
    await button("Back to draft").click();
    await confirm(/Go back|Delete branch/);
    await button(/^Send to Onshape/).waitFor();
  });
  await step("Sync shows both widths", async () => {
    await button(/^1 change/).click();
    await running.page.getByRole("button", { name: /Sync/ }).last().click();
    await dialog().getByText("110 mm", { exact: true }).waitFor();
    await dialog().getByText("120 mm", { exact: true }).waitFor();
  });
  await step("Synced, with their size", async () => {
    await confirm("Use Onshape");
    await button(/^Send to Onshape/).waitFor({ state: "detached" });
    await untilDraft("width", 120);
    return ["The draft's width: 120"];
  });
});

chapter("Signed out midway", async () => {
  await step("Open the bracket", () => openBracket("Signed out"));
  await step("Onshape ends the sign-in, and Send says so", async () => {
    await draftSize("width", "90 mm");
    onshape.sitDown(undefined);
    onshape.site.revokeAll();
    await sendDraft();
    await sees("You are signed out of Onshape.");
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
  await step("While Onshape's window is open, the panel waits", async () => {
    await signInButton(panel()).click();
    await sees("Waiting for you to sign in on Onshape's page…");
    return [check("Asks to sign in", await button("Sign in to Onshape").count(), 0)];
  });
  await step("Signed in again", async () => {
    onshape.sitDown("ada");
    await signInButton(panel()).waitFor({ state: "detached" });
  });
  await step("Sending continues", async () => {
    await button(/^(Send to Onshape|Try again)$/)
      .first()
      .click();
    await card("Ready to merge").waitFor();
  });
  await step("Discard, and Send says as whom", async (page) => {
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).hover();
    await page.getByText(/Signed in as ada$/).waitFor();
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
});

chapter("Another Onshape account", async () => {
  await step("Open the bracket", () => openBracket("Another account"));
  await step("Bob signs in, and may not send what Ada opened", async (page) => {
    await draftSize("width", "90 mm");
    await page.evaluate(() =>
      (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge?.signOutOfOnshape(),
    );
    onshape.sitDown("bob");
    await signInButton(panel()).click();
    await signInButton(panel()).waitFor({ state: "detached" });
    await sendDraft();
    await sees("This Part Studio was opened with another Onshape account.");
    await sees("Signed in as bob");
    return [
      check("Branches", onshape.fake.branches().length, 0),
      check("Tries that can only fail", await button("Try again").count(), 0),
    ];
  });
  await step("Switch account leads back to Ada, and sending goes on", async (page) => {
    onshape.sitDown("ada");
    await button("Switch account").first().click();
    // While nobody is signed in, trying again would be refused too.
    await until("Ada to be signed in", async () => {
      const session = await ask(page, (client) =>
        client["cad.subscribeSession"]({}).pipe(Stream.runHead),
      );
      const user = Option.getOrThrow(session);
      return user._tag === "signed-in" && user.name === "ada";
    });
    check("Nothing was sent by itself", onshape.fake.branches().length, 0);
    await button(/^(Send to Onshape|Try again)$/)
      .first()
      .click();
    await card("Ready to merge").waitFor();
    return [check("Branches", onshape.fake.branches().length, 1)];
  });
  await step("Discard", async () => {
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
});

/** The changes that are applied in the thread on screen, as the app's server has them. */
const currentBatch = async (page: Page) => {
  const threadId = await currentThread(page);
  const latest = await ask(page, (client) =>
    client["cad.subscribeBatch"]({ threadId }).pipe(
      Stream.filter((batch) => batch !== null),
      Stream.runHead,
    ),
  );
  return Option.getOrThrow(latest);
};
/** Weaver first waits half a minute for a request that may still be on its way. */
const LATE = { timeout: 45_000 };
/** Nobody knows what landed on the branch that was cut off, so it is left alone until the end. */
const goesOnOnANewBranch = async (page: Page, width: number) => {
  const { branchWorkspaceId, replacedBranchIds } = await currentBatch(page);
  const [old, next, ...others] = onshape.fake.branches();
  return [
    check("The cut-off branch is still there", old?.id, cutOffBranch),
    check("Other branches than these two", others.length, 0),
    check("The changes are on the new one", branchWorkspaceId === next?.id, true),
    check("The old one is kept as replaced", replacedBranchIds, [cutOffBranch]),
    check("Width on the new one", Onshape.sizeOf(next!.studio.features, "width"), width),
  ];
};
/** The branch in use when the contact was lost. */
let cutOffBranch = "";
const rememberCutOffBranch = () => {
  const branches = onshape.fake.branches();
  cutOffBranch = branches[0]?.id ?? "";
  return [check("Branches", branches.length, 1)];
};
const lostAnswer = (on: Interference["on"]) => onshape.fake.interfere({ on, lose: "answer" });

chapter("A dropped connection", async () => {
  await step("Open the bracket", () => openBracket("Dropped connection"));
  await step("The answer to a change is lost", async () => {
    await draftSize("width", "95 mm");
    lostAnswer(isUpdate);
    await sendDraft();
    await card("Lost contact while sending").waitFor();
    return rememberCutOffBranch();
  });
  await step("Going on starts over on a new branch with the change in it", async (page) => {
    await button("Check and continue").click();
    await card("Ready to merge").waitFor(LATE);
    return goesOnOnANewBranch(page, 95);
  });
  await step("The answer to the merge is lost", async () => {
    lostAnswer(isMerge);
    await button("Merge 1 change").click();
    await card("Lost contact while merging").waitFor();
  });
  await step("Checking finds the merge and never sends it twice", async () => {
    const from = onshape.fake.events.length;
    await button("Check what happened").click();
    await card("Merged").waitFor();
    const merges = onshape.fake.events.slice(from).filter((event) => event.includes("MERGE"));
    return [
      check("Merges sent again", merges.length, 0),
      check("Main's width", onshape.mainSize("width"), 95),
    ];
  });
  await step("The branches stay to compare with, until the user deletes them", async (page) => {
    await button("Delete temporary branch").click();
    await dialog().waitFor();
    const { branchWorkspaceId, replacedBranchIds } = await currentBatch(page);
    const kept = onshape.fake.branches().map(({ id }) => id);
    const both = check("Kept until now", kept, [...replacedBranchIds, branchWorkspaceId]);
    await confirm("Delete branch");
    await until("both branches to be deleted", () => onshape.fake.branches().length === 0);
    return [both, check("Of them replaced", replacedBranchIds, [cutOffBranch])];
  });
});

/** Edits the draft through the server, for changes that take many clicks. */
const editDraft = async (
  page: Page,
  ...edits: ReadonlyArray<(draft: CadDraft) => CadOperation>
) => {
  const threadId = await currentThread(page);
  return ask(page, (client) =>
    Effect.gen(function* () {
      const draft = yield* client["cad.readDraft"]({ threadId });
      const { revision } = draft;
      return yield* client["cad.updateDraft"]({
        threadId,
        revision,
        operations: edits.map((edit) => edit(draft)),
      });
    }),
  );
};
/** By the name that people read. The draft has it in Onshape's own form. */
const featureNamed = ({ workingFeatures }: CadDraft, name: string) =>
  workingFeatures.find((feature) => shownName(feature) === name)!;
const addFillet = (after: string) => (draft: CadDraft) =>
  ({
    _tag: "add-feature",
    feature: {
      ...featureNamed(draft, "Root fillet"),
      name: "Second fillet",
      featureId: OnshapeFeatureId.make("new"),
    },
    afterFeatureId: featureNamed(draft, after).featureId,
  }) as const;
const times = (from: number, what: string) =>
  onshape.fake.events.slice(from).filter((event) => event.includes(what)).length;
/** Waits until this was sent twice and the card has this title, and returns all the card says. */
const cardAfterTwo = async (from: number, what: string, title: string) => {
  await until(`the second "${what}"`, () => times(from, what) >= 2);
  await card(title).waitFor();
  return `The user sees: ${(await card(title).innerText()).replaceAll(/\n+/g, " | ")}`;
};
const namesIn = ({ studio }: ReturnType<typeof onshape.fake.main>) =>
  studio.features.map(({ name }) => name);

// A second fillet can need a preview before the click. Only Send should get the repeated write.
const refuseFilletPreview = () => {
  const preview = Schema.is(
    Schema.Struct({ name: Schema.String.check(Schema.isPattern(/^weaver-preview-/)) }),
  );
  onshape.fake.interfere({
    on: (call) => isCreateBranch(call) && "body" in call && preview(call.body),
    answer: { status: 403, body: {} },
  });
};

chapter("Every write sent twice: add", async () => {
  await step("Open the bracket", () => openBracket("Add twice"));
  await step("A feature that landed twice is never offered for a merge", async (page) => {
    refuseFilletPreview();
    await editDraft(page, addFillet("Root fillet"));
    const from = onshape.fake.events.length;
    onshape.repeatWrite(isAdd);
    await sendDraft();
    await card("The temporary branch was edited").waitFor();
    return [
      check("Times it was added", times(from, "add a feature"), 2),
      check("In main", namesIn(onshape.fake.main()).includes("Second fillet"), false),
    ];
  });
  await step("Back to the draft, and Send works", async () => {
    await backToDraft();
    await sendDraft();
    await card("Ready to merge").waitFor();
    return [check("Branches", onshape.fake.branches().length, 1)];
  });
});

chapter("Every write sent twice: update", async () => {
  await step("Open the bracket", () => openBracket("Update twice"));
  await step("The same size twice is still that size", async () => {
    await draftSize("width", "101 mm");
    const from = onshape.fake.events.length;
    onshape.repeatWrite(isUpdate);
    await sendDraft();
    return [await cardAfterTwo(from, "update a feature", "Ready to merge")];
  });
  await step("Merged", async () => {
    await button("Merge 1 change").click();
    await card("Merged").waitFor();
    return [check("Main's width", onshape.mainSize("width"), 101)];
  });
});

chapter("Every write sent twice: delete a feature", async () => {
  await step("Open the bracket", () => openBracket("Delete twice"));
  await step("The second delete finds nothing, and the first one counts", async (page) => {
    await editDraft(page, (draft) => ({
      _tag: "delete-feature",
      featureId: featureNamed(draft, "Root fillet").featureId,
    }));
    const from = onshape.fake.events.length;
    onshape.repeatWrite(isDeleteFeature);
    await sendDraft();
    const said = await cardAfterTwo(from, "delete a feature", "Ready to merge");
    const [branch] = onshape.fake.branches();
    return [
      said,
      check("On the branch", namesIn(branch!).includes("Root fillet"), false),
      check("Still in main", namesIn(onshape.fake.main()).includes("Root fillet"), true),
    ];
  });
});

chapter("Every write sent twice: move the rollback bar", async () => {
  await step("Open the bracket", () => openBracket("Rollback twice"));
  await step("A feature added in the middle lands where the draft has it", async (page) => {
    refuseFilletPreview();
    await editDraft(page, addFillet("Boss"));
    const from = onshape.fake.events.length;
    onshape.repeatWrite((call) => call.path.endsWith("/features/rollback"));
    await sendDraft();
    const seen = await cardAfterTwo(from, "move the rollback bar", "Ready to merge");
    const [branch] = onshape.fake.branches();
    const names = namesIn(branch!);
    return [
      `Bar moves sent: ${times(from, "move the rollback bar")}`,
      seen,
      check("After it comes", names[names.indexOf("Second fillet") - 1], "Boss"),
      check("The bar is at the end", branch!.studio.rollbackIndex, names.length),
    ];
  });
});

const mergeTwice = async (size: string, between?: () => void) => {
  await draftSize("width", size);
  await sendDraft();
  await card("Ready to merge").waitFor();
  const from = onshape.fake.events.length;
  onshape.repeatWrite(isMerge, between);
  await button("Merge 1 change").click();
  const said = await cardAfterTwo(from, "MERGE", "Merged");
  // Onshape's answer names another starting point than the one that was checked.
  const warns = said.includes("Someone saved to Onshape just before the merge");
  return [said, check("The user is told to look it over", warns, true)];
};
chapter("Every write sent twice: merge", async () => {
  await step("Open the bracket", () => openBracket("Merge twice"));
  await step("Merging twice changes nothing more", async () => [
    ...(await mergeTwice("102 mm")),
    check("Main's width", onshape.mainSize("width"), 102),
  ]);
});
chapter("Every write sent twice: merge around another save", async () => {
  await step("Open the bracket", () => openBracket("Merge around a save"));
  await step("Someone saves another size between the two merges", async () => [
    ...(await mergeTwice("103 mm", () => onshape.editMain("thickness", "18 mm"))),
    check("Main's width", onshape.mainSize("width"), 103),
    check("Main's thickness", onshape.mainSize("thickness"), 18),
  ]);
});
chapter("Every write sent twice: merge over another save", async () => {
  await step("Open the bracket", () => openBracket("Merge over a save"));
  await step("Someone saves the same size between the two merges", async () => [
    ...(await mergeTwice("104 mm", () => onshape.editMain("width", "150 mm"))),
    // Ours replaces their 150, as in any save between the check and the merge. The warning is the guard.
    check("Main's width", onshape.mainSize("width"), 104),
  ]);
});

chapter("Every write sent twice: delete the branch", async () => {
  await step("Open the bracket", () => openBracket("Delete branch twice"));
  await step("Discard finds the branch already gone", async () => {
    await draftSize("width", "106 mm");
    await sendDraft();
    await card("Ready to merge").waitFor();
    const from = onshape.fake.events.length;
    onshape.repeatWrite(isDeleteBranch);
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
    return [
      check("Times it was sent", times(from, "delete workspace"), 2),
      check("Branches", onshape.fake.branches().length, 0),
    ];
  });
});

chapter("Every write sent twice: make the branch", async () => {
  await step("Open the bracket", () => openBracket("Branch twice"));
  await step("Onshape has two branches", async () => {
    await draftSize("width", "125 mm");
    onshape.repeatWrite(isCreateBranch);
    await sendDraft();
    await card("Ready to merge").waitFor();
    return [check("Branches", onshape.fake.branches().length, 2)];
  });
  await step("Discard leaves none behind", async () => {
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
});

chapter("A restart during a send", async () => {
  let zoomed = 0;
  // Main can be live while Now loads. At the same zoom the two brackets have different widths.
  const draftWidthOnScreen = async (page: Page) => {
    await panel()
      .getByRole("button", {
        name: /^Now, from (this computer|Onshape)$/,
        pressed: true,
      })
      .waitFor();
    await waitForDrawing(/^(Local only|Onshape preview)$/);
    return widthOnScreen(page);
  };
  await step("Open the bracket, zoom out and change its width", async (page) => {
    await openBracket("Restart");
    const view = await zoomOut(page);
    await draftSize("width", "85 mm");
    zoomed = await draftWidthOnScreen(page);
    return [
      `Fitted: ${view.fitted}%, zoomed out: ${view.zoomed}%, after the edit: ${zoomed}% of the view height`,
    ];
  });
  await step("The app dies while a change is on its way", async () => {
    let isOnItsWay = false;
    const arrive = Effect.sync(() => void (isOnItsWay = true));
    onshape.fake.interfere({ on: isUpdate, before: Effect.andThen(arrive, Effect.never) });
    await sendDraft();
    await until("the change to arrive", () => isOnItsWay);
    await restartInPlace("kill");
    await card("Lost contact while sending").waitFor();
    return rememberCutOffBranch();
  });
  await step("The local copy and its model are still there", async (page) => {
    await button("14 features").getByText("14", { exact: true }).waitFor();
    const restored = await draftWidthOnScreen(page);
    return [
      check("The draft's width", await draftValue(page, "width"), 85),
      check(
        `Zoom after restart (${restored}%, expected ${zoomed}%)`,
        Math.abs(restored - zoomed) <= 1,
        true,
      ),
    ];
  });
  await step("The change never arrived, so going on finishes the same branch", async (page) => {
    await signInAgain(page);
    await button("Check and continue").click();
    await card("Ready to merge").waitFor(LATE);
    const [branch, ...others] = onshape.fake.branches();
    return [
      check("The branch from before", branch?.id, cutOffBranch),
      check("Other branches", others.length, 0),
      check("Its width", Onshape.sizeOf(branch!.studio.features, "width"), 85),
    ];
  });
  await step("Discard", async () => {
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
});

chapter("Refused reads", async () => {
  await step("Open the bracket", () => openBracket("Refused reads"));
  await step("Onshape limits the check, and the changes stay on the branch", async () => {
    await draftSize("width", "105 mm");
    onshape.fake.interfere({ on: isListRead, answer: { status: 429, body: {} } });
    await sendDraft();
    await card("The changes could not be checked").waitFor();
  });
  await step("Trying again goes on from the check", async () => {
    await new Promise((resolve) => setTimeout(resolve, Onshape.LIMIT_SECONDS * 1_000 + 100));
    const from = onshape.fake.events.length;
    await button("Try again").click();
    await card("Ready to merge").waitFor();
    const updates = onshape.fake.events
      .slice(from)
      .filter((event) => event.includes("update a feature"));
    return [check("Updates sent again", updates.length, 0)];
  });
  await step("Onshape refuses to delete the branch, and says so", async () => {
    onshape.fake.interfere({
      on: isDeleteBranch,
      answer: { status: 403, body: { message: "Not allowed." } },
    });
    await button("Discard").click();
    await confirm("Delete branch");
    await card("Onshape did not delete the temporary branch").waitFor();
  });
  await step("The second try deletes it", async () => {
    await button("Try again").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
    return [check("Branches", onshape.fake.branches().length, 0)];
  });
});

chapter("An old window", async () => {
  await step("Open the bracket", () => openBracket("An old window"));
  await step("The first branch is ready", async () => {
    await draftSize("width", "115 mm");
    await sendDraft();
    await card("Ready to merge").waitFor();
    await button("Merge 1 change").waitFor();
  });
  await step("Another window discards it and sends something else", async (page) => {
    const threadId = await currentThread(page);
    const width = onshape.mainSize("width");
    const refusal = await ask(page, (client) =>
      Effect.gen(function* () {
        const latest = client["cad.subscribeBatch"]({ threadId }).pipe(
          Stream.filter((batch) => batch !== null),
        );
        const old = Option.getOrThrow(yield* Stream.runHead(latest));
        yield* client["cad.discard"]({
          threadId,
          batchId: old.batchId,
          seen: {
            state: old.state._tag,
            checkedBranch: old.checkedBranch,
            branchWorkspaceId: old.branchWorkspaceId,
            replacedBranchIds: old.replacedBranchIds,
          },
        });
        const { revision, workingFeatures } = yield* client["cad.readDraft"]({ threadId });
        const feature = workingFeatures.find(
          ({ featureId }) => featureId === Onshape.FEATURES.bore,
        )!;
        const operations = [
          {
            _tag: "update-feature",
            feature: withParameter(feature, "holeDiameterV3", { expression: "6 mm" }),
          },
        ] as const;
        const next = yield* client["cad.updateDraft"]({ threadId, revision, operations });
        const applied = yield* client["cad.apply"]({ threadId, revision: next.revision });
        const finished = latest.pipe(
          Stream.filter(
            ({ batchId, state }) => batchId === applied.batchId && state._tag === "ready-to-merge",
          ),
          Stream.runHead,
        );
        const ready = Option.getOrThrow(yield* finished);
        // The newer batch could be merged like this, so only the old batch's id stops it.
        const stale = client["cad.merge"]({
          threadId,
          batchId: old.batchId,
          checkedBranch: ready.checkedBranch!,
        });
        const error = yield* Effect.flip(stale);
        return "reason" in error ? error.reason : error._tag;
      }),
    );
    return [
      check("The outdated merge was refused", refusal, "batch-changed"),
      check("Main's width", onshape.mainSize("width"), width),
    ];
  });
  await step("The newer branch still waits for its own click", async () => {
    await card("Ready to merge").waitFor();
    await button("Merge 2 changes").waitFor();
    return [
      check("No second question", await dialog().isVisible(), false),
      check("Branches", onshape.fake.branches().length, 1),
    ];
  });
});

/** What a real agent wrote when asked for a 5 mm hole, 25 mm to the right of the bore. */
const agentHole = decodeOperations(recordedAgentHole).map((operation) => () => operation);
const decodeSketch = Schema.decodeUnknownSync(
  Schema.Struct({
    constraints: Schema.Array(
      Schema.Struct({
        entityId: Schema.String,
        parameters: Schema.Array(
          Schema.Struct({
            queries: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  queryString: Schema.String,
                  deterministicIds: Schema.optionalKey(Schema.Array(Schema.String)),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  }),
);
/** What each constraint of a sketch refers to outside the sketch. */
const outsideReferences = (sketch: unknown) =>
  decodeSketch(sketch).constraints.flatMap(({ entityId, parameters }) =>
    parameters.flatMap(({ queries = [] }) => queries.map((query) => ({ entityId, ...query }))),
  );
const sentReferences = outsideReferences(recordedAgentHole[0]!.feature);

/**
 * The bracket as an agent would write it for a new part: ids of its own, and picks by what they mean.
 * Without the last fillet, whose edges only Onshape's compressed text names.
 */
const writtenBracket = () => {
  const features = recordedBracket.filter(({ name }) => name !== "Root fillet");
  const idOf = (name: string) => `own-${name.toLowerCase().replaceAll(/\W+/g, "-")}`;
  let text = JSON.stringify(features);
  for (const { featureId, name } of features) text = text.replaceAll(featureId, idOf(name));
  const onBoss = `query=qCapEntity(makeId("${idOf("Boss")}"), CapType.END, EntityType.FACE);`;
  return JSON.stringify(
    JSON.parse(text, (key, value: unknown) => {
      if (key === "deterministicIds") return [];
      return key === "queryString" && String(value).includes("qCompressed") ? onBoss : value;
    }),
  );
};
const seesRobotSource = () =>
  panel().getByRole("img", { name: "Onshape Main. Mates are not checked", exact: true }).waitFor();
const newPartsBadge = (count: number) =>
  button(
    `${count} new ${count === 1 ? "part" : "parts"}, only on this computer. Fit isn't checked.`,
  );
const NEW_FEATURES = 13;
/** Waits until this computer's own shape of the draft is on screen. */
const seesLocalShape = async (page: Page) => {
  await panel()
    .getByRole("button", {
      name: /^Now, from this computer$/,
      pressed: true,
    })
    .waitFor();
  await waitForDrawing(LOCAL_SHAPE);
  await seesLiveModel(page);
};
/** What this computer made of the draft, once it has built one with so many features. */
const rebuiltHere = async (page: Page, features: number) => {
  const threadId = await currentThread(page);
  return ask(page, (client) =>
    client["cad.subscribeLocalRebuild"]({ threadId }).pipe(
      Stream.map(({ result }) => result),
      Stream.filter((result) => result !== null && result.features.length === features),
      Stream.runHead,
      Effect.map((found) => Option.getOrThrow(found)!),
    ),
  );
};
/**
 * Draws around the bore, which goes through the middle of the boss, and asks the agent about it. Gives
 * what the agent was told of the top of the boss, and the middle of that in millimeters.
 */
const circleBore = async (page: Page) => {
  await button("Circle an area to ask about").click();
  const { x, y } = await boreOnScreen();
  const outline = Array.from({ length: 17 }, (_, at) => (at / 8) * Math.PI).map(
    (angle) => [x + 45 * Math.cos(angle), y + 45 * Math.sin(angle)] as const,
  );
  await page.mouse.move(...outline[0]!);
  await page.mouse.down();
  for (const point of outline) await page.mouse.move(...point);
  await page.mouse.up();
  await sees(/^Faces: \d+, edges: \d+$/);
  await page.keyboard.type("Look at this spot, it is too bulky");
  await page.keyboard.press("Enter");
  await page.getByTestId("composer-editor").getByText("Circled area").waitFor();
  await sendMessage(".");
  await page.getByText("I looked at the spot.").first().waitFor({ timeout: 60_000 });
  const told =
    (await page
      .getByText(/^on .+: middle .+; reaches X/)
      .first()
      .textContent()) ?? "";
  const middle = /: middle ([-\d., ]+);/.exec(told)?.[1]?.split(", ").map(Number) ?? [];
  // It is 27 mm high there, and in the middle of the part.
  const isRight = [0, 0, 27].every((value, axis) => Math.abs(middle[axis]! - value) < 2);
  if (!isRight) throw new Error(`The agent was told ${told}`);
  return { told, middle: middle.join(", ") };
};
const sendTo = async (link: string) => {
  await panel().getByLabel("Onshape Part Studio link").fill(link);
  await checkFirst();
};
const writesTo = (document: typeof onshape.fake) =>
  document.calls.filter(({ method }) => method !== "GET").length;

const agentSaid = (page: Page, text: string | RegExp) => page.getByText(text).first().waitFor();
/** Its shape is on screen, and the label says whose it is. */
const seesMilestone = async (page: Page, name: string) => {
  await button(`${name}, a milestone`).and(page.locator("[aria-pressed=true]")).waitFor();
  await waitForDrawing(`${name} · ${LOCAL_SHAPE}. Not checked by Onshape`);
  return widthOnScreen(page);
};
const withoutUnits = (feature: OnshapeFeature | undefined) =>
  Number.parseFloat(String(valueOf(feature, "lengthValue")));
/** A size of the new part, whose features have ids of their own, in millimeters. */
const sizeInDraft = async (page: Page, name: "#width" | "#thk") => {
  const threadId = await currentThread(page);
  const draft = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
  return withoutUnits(featureNamed(draft, name));
};
const untilWidth = (page: Page, width: number) =>
  until(
    `a width of ${width} mm in the draft`,
    async () => (await sizeInDraft(page, "#width")) === width,
  );
/**
 * How wide a milestone's own model is, in millimeters, whatever the camera shows. After a restart that can
 * stand elsewhere. The one that Weaver kept by itself has no name.
 */
const widthOfMilestone = async (page: Page, name: string | null) => {
  const threadId = await currentThread(page);
  const { modelId } = await ask(page, (client) =>
    Effect.gen(function* () {
      const all = yield* Stream.runHead(client["cad.subscribeMilestones"]({ threadId }));
      const { milestoneId } = Option.getOrThrow(all).find((one) => one.name === name)!;
      return yield* client["cad.rebuildMilestone"]({ threadId, milestoneId });
    }),
  );
  const file = NodeFS.readFileSync(
    NodePath.join(home.data, "userdata/cad-models", `${modelId}.cadm`),
  );
  const { bounds } = decodeModelHeader(file.toString("utf8", 8, 8 + file.readUInt32LE(4)));
  return Math.round((bounds.max[0] - bounds.min[0]) * 1_000);
};
/** The parts of this computer's shape of the draft, once that is of the newest edit. */
const localParts = async (page: Page) => {
  const threadId = await currentThread(page);
  const { modelId } = await ask(page, (client) =>
    client["cad.subscribeLocalRebuild"]({ threadId }).pipe(
      Stream.filter(({ rebuilding }) => rebuilding === null),
      Stream.map(({ result }) => result!),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );
  const file = NodeFS.readFileSync(
    NodePath.join(home.data, "userdata/cad-models", `${modelId}.cadm`),
  );
  return decodeModelHeader(file.toString("utf8", 8, 8 + file.readUInt32LE(4))).parts;
};
/** A message with what stands under it. The list keeps no order in the page, so it goes by its text. */
const lineUnder = (page: Page, message: string) =>
  page
    .locator("div.group", {
      has: page.locator("[data-user-message-bubble]", { hasText: message }),
    })
    .last();
const milestones = () =>
  panel()
    .getByRole("button", { name: /, a milestone$/ })
    .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("aria-label")));

/** What this computer draws of the newest draft: the casters by their ids, and how high it reaches in millimeters. */
const cartHere = async (page: Page) => {
  const threadId = await currentThread(page);
  const modelId = await ask(page, (client) =>
    client["cad.subscribeLocalRebuild"]({ threadId }).pipe(
      Stream.filter(({ rebuilding }) => rebuilding === null),
      Stream.map(({ result }) => result?.modelId ?? result?.partly?.modelId),
      Stream.filter((id) => id !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );
  const file = NodeFS.readFileSync(
    NodePath.join(home.data, "userdata/cad-models", `${modelId}.cadm`),
  );
  const { parts, bounds } = decodeModelHeader(file.toString("utf8", 8, 8 + file.readUInt32LE(4)));
  const casters = parts.filter(({ name }) => name === "Caster module").map(({ partId }) => partId);
  return { casters: casters.toSorted(), top: Math.round(bounds.max[2] * 1_000) };
};

const CASTERS = ["CA0D", "CA1D", "CA2D", "CA3D"];
const without = (...gone: ReadonlyArray<string>) => CASTERS.filter((id) => !gone.includes(id));
/** Everything drawn here, once the newest edit is. */
const shows = async (page: Page, casters: ReadonlyArray<string>, top: number) => {
  await until("the newest drawing", async () => {
    const now = await cartHere(page);
    return now.top === top && now.casters.length === casters.length;
  }).catch(() => {}); // The checks say what it shows instead.
  const now = await cartHere(page);
  const notes = [check("Casters", now.casters, casters), check("Top in mm", now.top, top)];
  // On a slow computer Onshape's own preview of the same draft can already have replaced the local drawing.
  await waitForDrawing(/^(Local only|Onshape preview)$/);
  await panel().getByText("Without your latest changes").first().waitFor({ state: "detached" });
  return notes;
};
/** A thread of its own with the cart as main has it. */
const openCart = (title: string) =>
  step("Open the cart", async (page) => {
    onshape.sitDown("ada");
    removeBranches(onshape.cart);
    onshape.resetCart();
    onshape.cart.calls.length = 0;
    await openThread(title);
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.CART_LINK);
    await button("Open").click();
    await button(/^\d+ features$/).waitFor();
    await seesLiveModel(page);
  });

// The other order: nothing tells the second deletion which parts are which but the features that made them.
chapter("Two casters, then a size", async () => {
  await openCart("Two casters, then a size");
  await step("The mirror comes out", async (page) => {
    await sendMessage("Turn the cart back");
    await button("8 features").waitFor();
    return shows(page, CASTERS, 90);
  });
  await step("Two casters go, one after the other", async (page) => {
    await sendMessage("Delete the caster CA0D");
    await button("9 features").waitFor();
    await shows(page, without("CA0D"), 90);
    await sendMessage("Delete the caster CA1D");
    await button("10 features").waitFor();
    return shows(page, without("CA0D", "CA1D"), 90);
  });
  await step("Both stay gone when the mast gets higher", async (page) => {
    await sendMessage("Set #mastHeight to 120 mm");
    return shows(page, without("CA0D", "CA1D"), 120);
  });
});

// Onshape reports no error for a deletion that does nothing. Only its parts list says that the caster is still there.
chapter("Onshape keeps a deleted caster", async () => {
  const { cart } = onshape;
  const sent = () => cart.calls.filter(isMerge).length;
  await openCart("Onshape keeps a deleted caster");
  await step("The mirror comes out, and a caster goes", async (page) => {
    await sendMessage("Turn the cart back");
    await button("8 features").waitFor();
    await sendMessage("Delete the caster CA0D");
    await button("9 features").waitFor();
    return shows(page, without("CA0D"), 90);
  });
  await step("One click on Send stops, and the card names the deletion", async () => {
    onshape.keepCasters(true);
    await sendAndMerge();
    const ready = card("Ready to merge");
    await until("the card or a merge", async () => sent() > 0 || (await ready.isVisible()));
    const merges = check("Merges", sent(), 0);
    await ready.getByText("The part is still there in Onshape.").waitFor({ timeout: 10_000 });
    return [merges, (await ready.innerText()).replaceAll(/\s*\n\s*/g, " | ")];
  });
  await step("Once Onshape deletes it too, one click merges without a question", async () => {
    await button("Discard", card("Ready to merge")).click();
    await confirm("Delete branch");
    await until("the branch to be deleted", () => cart.branches().length === 0);
    onshape.keepCasters(false);
    await sendAndMerge();
    const ready = card("Ready to merge");
    await until("a merge or the card", async () => sent() > 0 || (await ready.isVisible()));
    return [
      check("Merges", sent(), 1),
      check("Casters in main", onshape.cartInMain().casters, without("CA0D")),
    ];
  });
});

// One long chat as it happens with a real design: sizes and deletions in turn, Undo, a restart, and a Send
// with a change while it runs. A deleted part must stay gone through all of it, and nothing may get lost.
chapter("The serving cart", async () => {
  const { cart } = onshape;
  await openCart("The serving cart");
  await step("The mast gets higher", async (page) => {
    await sendMessage("Set #mastHeight to 120 mm");
    return shows(page, CASTERS, 120);
  });
  await step("The mirror comes out", async (page) => {
    await sendMessage("Turn the cart back");
    await button("8 features").waitFor();
    return shows(page, CASTERS, 120);
  });
  await step("One of four equal casters goes", async (page) => {
    await sendMessage("Delete the caster CA0D");
    await button("9 features").waitFor();
    return shows(page, without("CA0D"), 120);
  });
  await step("It stays gone when the mast gets lower", async (page) => {
    await sendMessage("Set #mastHeight to 100 mm");
    return shows(page, without("CA0D"), 100);
  });
  await step("A second caster goes", async (page) => {
    await sendMessage("Delete the caster CA3D");
    await button("10 features").waitFor();
    return shows(page, without("CA0D", "CA3D"), 100);
  });
  await step("Undo brings back only the second one", async (page) => {
    await button(/^Undo/).click();
    await button("9 features").waitFor();
    return shows(page, without("CA0D"), 100);
  });
  await step("Redo takes it away again", async (page) => {
    await button(/^Redo/).click();
    await button("10 features").waitFor();
    return shows(page, without("CA0D", "CA3D"), 100);
  });
  await step("Both are gone after a restart", async () => {
    await restartInPlace("quit");
    await signInAgain(running.page);
    return shows(running.page, without("CA0D", "CA3D"), 100);
  });
  // After the pictures, so that a part that comes back is told apart from a missing sentence.
  await step("The panel says that it could not check the deletions", () =>
    sees(/couldn.t be checked/),
  );
  await step("Send stops, because nobody could check the deletions", async () => {
    await sendAndMerge();
    await card("Ready to merge").waitFor({ timeout: 60_000 });
    return [
      check("Merges", cart.calls.filter(isMerge).length, 0),
      (await card("Ready to merge").innerText()).replaceAll(/\s*\n\s*/g, " | "),
    ];
  });
  await step("A size changes while the card is open", async (page) => {
    await sendMessage("Set #mastHeight to 110 mm");
    await agentSaid(page, "I set #mastHeight to 110 mm in the draft.");
  });
  await step(
    "After the merge, main has what was sent, and the draft the newer size",
    async (page) => {
      const drawings = await watchDrawings(page);
      await button(/^Merge/, card("Ready to merge")).click();
      await until("the merge", () => cart.calls.some(isMerge));
      await waitForResultToClear();
      const sent = onshape.cartInMain();
      const draft = await shows(page, without("CA0D", "CA3D"), 110);
      const { labels, longest } = await drawings();
      return [
        `Drawings: ${labels.join(", then ")}. Longest without one: ${Math.round(longest)} ms`,
        check("No drawing comes back after another", new Set(labels).size, labels.length),
        check("Never 10 s without a drawing", longest < 10_000, true),
        check("Casters in main", sent.casters, without("CA0D", "CA3D")),
        check("Top in main", sent.top, 100),
        ...draft,
      ];
    },
  );
});

chapter("Milestones", async () => {
  const { first } = onshape.empty;
  const widths = { plate: 0, wider: 0 };
  const all = ["Plate, a milestone", "Wider, a milestone", "Before going back, a milestone"];
  let calls = 0;
  await step("A new part, built on this computer", async (page) => {
    NodeFS.writeFileSync(NodePath.join(home.project, "written-bracket.json"), writtenBracket());
    onshape.fake.clearInterference();
    removeBranches(first);
    onshape.sitDown("ada");
    await openThread("Milestones");
    await openCadPanel();
    calls = onshape.asked();
    await button("New part").click();
    await sendMessage("Build written-bracket.json");
    await button(`${NEW_FEATURES} features`).waitFor();
    await seesLocalShape(page);
    widths.plate = (await zoomOut(page)).zoomed;
    await agentSaid(page, "The bracket is built on this computer");
  });
  await step("The user saves a milestone", async () => {
    await button("Save milestone").click();
    await panel().getByLabel("Milestone name").fill("Plate");
    await button("Save").click();
    await button("Plate, a milestone").waitFor();
  });
  await step("The agent makes it wider and saves one too", async (page) => {
    await sendMessage("Set #width to 100 mm");
    await untilWidth(page, 100);
    await seesLocalShape(page);
    await until("the wider shape", async () => (await widthOnScreen(page)) > widths.plate + 2);
    widths.wider = await widthOnScreen(page);
    // Each message waits for the answer to the one before it.
    await agentSaid(page, "I set #width to 100 mm");
    await sendMessage("Save the milestone Wider");
    await button("Wider, a milestone").waitFor();
    await agentSaid(page, "I saved the milestone Wider");
    return [`Plate ${widths.plate}% of the view, now ${widths.wider}%`];
  });
  await step("One more change, which no milestone has", async (page) => {
    await sendMessage("Set #thk to 20 mm");
    // It says so once this computer has rebuilt the draft with it.
    await agentSaid(page, "I set #thk to 20 mm");
    await seesLocalShape(page);
    return [check("The draft's thickness", await sizeInDraft(page, "#thk"), 20)];
  });
  await step(
    "The agent sees the first one as it was, and hears what changed since",
    async (page) => {
      await sendMessage("Look at the milestone Plate");
      // Longer than usual, because it starts the browser that draws.
      await page.getByText("I looked at the milestone.").first().waitFor({ timeout: 60_000 });
      await agentSaid(page, /^MILESTONE "Plate", saved .*not the draft as it is now/);
      await agentSaid(page, /^Changed in the draft since.*80 mm.*100 mm.*12 mm.*20 mm/);
      NodeFS.copyFileSync(
        NodePath.join(home.project, "milestone.jpg"),
        NodePath.join(report.folder, "agent-milestone.jpg"),
      );
      // The draft on screen is still the draft.
      await seesLocalShape(page);
      return [check("The draft's width", await sizeInDraft(page, "#width"), 100)];
    },
  );
  await step("The first one shows its own shape, and what changed since", async (page) => {
    await button("Plate, a milestone").click();
    const compared = panel().getByRole("region", { name: "Plate compared with now" });
    await compared.getByText("Its shape is built.").waitFor({ timeout: 30_000 });
    const seen = await seesMilestone(page, "Plate");
    await compared.getByText("#width").first().waitFor();
    await compared.getByText("100 mm").first().waitFor();
    return [
      check("As wide as when it was saved", Math.abs(seen - widths.plate) <= 1, true),
      check("The draft's width", await sizeInDraft(page, "#width"), 100),
    ];
  });
  await step("Going back keeps the present as a milestone", async (page) => {
    await button("Continue from Plate").click();
    await untilWidth(page, 80);
    await button("Before going back, a milestone").waitFor();
    await seesLocalShape(page);
    const isAsWide = async () => Math.abs((await widthOnScreen(page)) - widths.plate) <= 1;
    await until("the narrower shape", isAsWide);
    // What was not saved before is in it, and its shape can still be seen.
    await button("Before going back, a milestone").click();
    const compared = panel().getByRole("region", { name: "Before going back compared with now" });
    await compared.getByText("Its shape is built.").waitFor({ timeout: 30_000 });
    await compared.getByText("#thk").first().waitFor();
    await seesMilestone(page, "Before going back");
    await button("Close", compared).click();
    return [
      check("Milestones", await milestones(), all),
      check("Width of the kept one", await widthOfMilestone(page, null), 100),
    ];
  });
  await step("They are all there after a restart", async () => {
    await restartInPlace("quit");
    await seesLocalShape(running.page);
    const now = await widthOnScreen(running.page);
    await button("Wider, a milestone").click();
    const compared = panel().getByRole("region", { name: "Wider compared with now" });
    await compared.getByText("Its shape is built.").waitFor({ timeout: 30_000 });
    const wider = await seesMilestone(running.page, "Wider");
    return [
      check("Milestones", await milestones(), all),
      check("Zoom after closing the window", Math.abs(now - widths.plate) <= 1, true),
      check("On screen it is wider than now", wider > now + 2, true),
      check("As wide as the agent made it", await widthOfMilestone(running.page, "Wider"), 100),
      check("Asked of Onshape so far", onshape.asked() - calls, 0),
    ];
  });
  await step("Continuing from the agent's one, and sending it", async (page) => {
    await button("Continue from Wider").click();
    await untilWidth(page, 100);
    await seesLocalShape(page);
    await startSending(page);
    await sendTo(Onshape.EMPTY_LINKS.first);
    await card("Ready to merge").waitFor({ timeout: 30_000 });
    const { features } = first.branches()[0]!.studio;
    const sizeOf = (name: string) => withoutUnits(features.find((one) => one.name === name));
    return [
      check("On the branch", features.length, NEW_FEATURES),
      // The later one, "Before going back", is as wide but 20 mm thick.
      check("Its width and thickness", [sizeOf("#width"), sizeOf("#thk")], [100, 12]),
      // The present was the same as "Plate", so nothing had to be kept.
      check("Milestones", await milestones(), all),
    ];
  });
  await step("Discarded, and the milestones stay", async () => {
    await button("Discard").click();
    await confirm("Delete branch");
    await button(/^Send to Onshape/).waitFor();
    return [
      check("Branches", first.branches().length, 0),
      check("In main", namesIn(first.main()), []),
      check("Milestones", await milestones(), all),
    ];
  });
  // Compare two local drawings at the same scale, even if the quiet check starts mid-comparison.
  const release = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => release.resolve() };
  first.interfere({ on: isAdd, before: Effect.promise(() => release.promise) });
  await step("From before the last message, with the user's own words", async (page) => {
    await waitForDrawing(LOCAL_SHAPE);
    // The comparison card shortens the canvas. Leave room to keep the same scale.
    const before = (await zoomOut(page)).zoomed;
    await sendMessage("Set #width to 80 mm");
    await untilWidth(page, 80);
    await agentSaid(page, "I set #width to 80 mm");
    await seesLocalShape(page);
    await until("the narrow shape", async () => (await widthOnScreen(page)) < before - 2);
    await button("Show before this", lineUnder(page, "Set #width to 80 mm")).click();
    const compared = panel().getByRole("region", {
      name: "Before “Set #width to 80 mm” compared with now",
    });
    await compared.getByText("Its shape is built.").waitFor({ timeout: 30_000 });
    await until("the shape from before", async () => (await widthOnScreen(page)) > before - 2);
    return [
      check("The draft's width", await sizeInDraft(page, "#width"), 80),
      check("On screen it is as wide as before", (await widthOnScreen(page)) > before - 2, true),
    ];
  });
  await step("Holding the button, or B, shows the other one of the two", async (page) => {
    const isWide = async () => (await widthOnScreen(page)) > wide - 2;
    const wide = await widthOnScreen(page);
    const isThen = () => sees("Before “Set #width to 80 mm” · Local only");
    // As a whole, because the other label ends with these words.
    const isNow = () => sees(/^Local only/);
    await button("Hold to see now").hover();
    await page.mouse.down();
    await isNow();
    await page.mouse.up();
    await isThen();
    // Measured with the key, because measuring takes the mouse out of the way, to where the window has it.
    await page.keyboard.down("b");
    await isNow();
    await until("the shape as it is now", async () => !(await isWide()));
    const held = await widthOnScreen(page);
    await page.keyboard.up("b");
    await isThen();
    await until("the shape from before again", isWide);
    return [
      check("Narrower while it is held", held < wide - 2, true),
      check("The draft's width", await sizeInDraft(page, "#width"), 80),
    ];
  });
  release.resolve();
  await step("Going back there takes it out, and brings it back on request", async (page) => {
    await button("Continue from here").click();
    await untilWidth(page, 100);
    await lineUnder(page, "Set #width to 80 mm").getByText("Not in the model now").waitFor();
    await button("Show what was there", lineUnder(page, "Set #width to 80 mm")).click();
    const kept = panel().getByRole("region", { name: "Before going back compared with now" });
    await kept.getByText("Its shape is built.").waitFor({ timeout: 30_000 });
    await button("Continue from Before going back").click();
    await untilWidth(page, 80);
    await lineUnder(page, "Set #width to 80 mm")
      .getByRole("img", { name: "1 change to the model", exact: true })
      .waitFor();
    // Finish this linked draft's background check before the next chapter
    // counts every request to prove its unlinked part stays local.
    const threadId = await currentThread(page);
    await ask(page, (client) =>
      Effect.gen(function* () {
        const { revision } = yield* client["cad.readDraft"]({ threadId });
        yield* client["cad.subscribeLocalRebuild"]({ threadId, preview: true }).pipe(
          Stream.filter(
            ({ preview }) =>
              preview?._tag === "ready" && !preview.checking && preview.draftRevision === revision,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      }),
    );
    return [check("The draft's width", await sizeInDraft(page, "#width"), 80)];
  });
});

chapter("A part from nothing", async () => {
  const { first, second } = onshape.empty;
  const before = { calls: 0, writes: 0 };
  await step("It starts without a link", async () => {
    NodeFS.writeFileSync(NodePath.join(home.project, "written-bracket.json"), writtenBracket());
    onshape.fake.clearInterference();
    removeBranches(first);
    onshape.sitDown("ada");
    await openThread("From nothing");
    await openCadPanel();
    before.calls = onshape.asked();
    await button("New part").click();
    await sees(/Nothing built yet/);
    await sees("This part is only on this computer.");
  });
  await step("The agent builds it, and this computer shows it", async (page) => {
    await sendMessage("Build written-bracket.json");
    await button(`${NEW_FEATURES} features`).waitFor();
    await seesLocalShape(page);
    await page
      .getByText(/The whole draft was rebuilt on this computer/)
      .first()
      .waitFor();
    return [check("Asked of Onshape so far", onshape.asked() - before.calls, 0)];
  });
  await step(
    "An area circled on it reaches the agent, with what made it and where",
    async (page) => {
      const calls = onshape.asked();
      const { told, middle } = await circleBore(page);
      check("What made the face", told.startsWith("on a face made by Boss (own-boss): "), true);
      NodeFS.copyFileSync(
        NodePath.join(home.project, "spot.jpg"),
        NodePath.join(report.folder, "agent-local-spot.jpg"),
      );
      return [`Its middle: ${middle}`, check("Asked of Onshape", onshape.asked() - calls, 0)];
    },
  );
  await step("A hole by hand goes on it too, and this computer builds it", async (page) => {
    const calls = onshape.asked();
    const canvas = (await panel().locator("canvas").first().boundingBox())!;
    await button("Add hole").click();
    // The plate, between the boss and its right corner.
    await page.mouse.click(canvas.x + canvas.width * 0.7, canvas.y + canvas.height * 0.5);
    await panel().getByLabel("Diameter").fill("5 mm");
    await panel().getByLabel("Diameter").press("Enter");
    // The list opens on the new feature, over the button that counts them.
    await sees(/^Hole 1$/);
    await button(`${NEW_FEATURES + 2} changes`).waitFor();
    const threadId = await currentThread(page);
    const built = await ask(page, (client) =>
      client["cad.subscribeLocalRebuild"]({ threadId }).pipe(
        Stream.filter(({ result }) => result?.features.length === NEW_FEATURES + 2),
        Stream.runHead,
        Effect.map((found) => Option.getOrThrow(found).result),
      ),
    );
    await seesLocalShape(page);
    const [sketch] = (
      await ask(page, (client) => client["cad.readDraft"]({ threadId }))
    ).workingFeatures.slice(-2);
    const picked = /qCapEntity\(makeId\(\\"([\w-]+)/.exec(JSON.stringify(sketch))?.[1];
    // The other steps know the part without it.
    await button(/^Undo/).click();
    await button("Close").click();
    await button(`${NEW_FEATURES} features`).waitFor();
    await seesLocalShape(page);
    return [
      check("Where the build stopped", built?.stop, null),
      check("Whose face it starts from", picked, "own-base"),
      check("Asked of Onshape", onshape.asked() - calls, 0),
    ];
  });
  await step("It is all there after a restart", async () => {
    await restartInPlace("kill");
    await button(`${NEW_FEATURES} features`).waitFor();
    await seesLocalShape(running.page);
    await startSending(running.page);
  });
  await step("A Part Studio with features is refused", async () => {
    before.writes = writesTo(onshape.fake);
    await sendTo(Onshape.PART_STUDIO_LINK);
    await sees(/It already has 14 features\. Nothing was sent/);
    return [check("Written to it", writesTo(onshape.fake) - before.writes, 0)];
  });
  await step("An empty one takes it to a temporary branch", async (page) => {
    await sendTo(Onshape.EMPTY_LINKS.first);
    await card("Ready to merge").waitFor({ timeout: 30_000 });
    await seesLiveModel(page);
    return [
      check("In main", namesIn(first.main()), []),
      check("On the branch", namesIn(first.branches()[0]!).length, NEW_FEATURES),
    ];
  });
  await step("Somebody uses that Part Studio before the merge", async () => {
    first.edit(first.mainId, "adds a sketch of their own", () => [
      { ...onshape.fake.main().studio.features[2]!, name: "Theirs" },
    ]);
    await button(`Merge ${NEW_FEATURES} changes`).click();
    await card("The Part Studio is no longer empty").waitFor();
    return [
      check("In main", namesIn(first.main()), ["Theirs"]),
      check("Merges", first.calls.filter(isMerge).length, 0),
    ];
  });
  await step("Another link takes it elsewhere, and leaves nothing behind", async (page) => {
    await button("Use another link").click();
    await confirm("Delete branch");
    await sendTo(Onshape.EMPTY_LINKS.second);
    await card("Ready to merge").waitFor({ timeout: 30_000 });
    await seesLiveModel(page);
    return [
      check("Branches in the first place", first.branches().length, 0),
      check("In its main", namesIn(first.main()), ["Theirs"]),
    ];
  });
  await step("Merged, and it belongs there", async (page) => {
    await button(`Merge ${NEW_FEATURES} changes`).click();
    await card("Merged").waitFor();
    await until("the temporary branch to go", () => second.branches().length === 0);
    await panel().and(page.getByLabel("CAD: Second place")).waitFor();
    await seesLiveModel(page);
    return [
      check("In main", namesIn(second.main()).length, NEW_FEATURES),
      check("In the first place", namesIn(first.main()), ["Theirs"]),
      check("Written to the bracket", writesTo(onshape.fake) - before.writes, 0),
    ];
  });
  await step("An agent starts one itself when asked", async (page) => {
    await openThread("The agent starts it");
    const calls = onshape.asked();
    await sendMessage("Build written-bracket.json as a new part");
    await page
      .getByText(/The whole draft was rebuilt on this computer/)
      .first()
      .waitFor();
    // Nobody has opened the panel.
    await panel().waitFor();
    await seesLocalShape(page);
    await button(/^Send to Onshape/).waitFor();
    return [check("Asked of Onshape", onshape.asked() - calls, 0)];
  });
  await step("It never replaces a part", async (page) => {
    await sendMessage("Build written-bracket.json as a new part");
    await page
      .getByText(/The draft already has a part/)
      .first()
      .waitFor();
    await button(`${NEW_FEATURES} features`).waitFor();
  });
});

chapter("A helper works on after its agent", async () => {
  const wish = "Let a helper set #width to 94 mm";
  let was = 0;
  await step("Open the bracket", async (page) => {
    await openBracket("A helper");
    was = await widthOnScreen(page);
  });
  await step("The change counts for the message that the helper was started for", async (page) => {
    await sendMessage(wish);
    // The agent's own work is over, its helper is not, and nothing has changed yet.
    const threadId = await currentThread(page);
    await until("the helper alone at work", async () => {
      const { runs, subagents } = await ask(page, (client) =>
        client["orchestration.getThreadProjection"]({ threadId }),
      );
      return runs.at(-1)?.status === "completed" && subagents.at(-1)?.status === "running";
    });
    const before = await sizeInDraft(page, "#width");
    await untilWidth(page, 94);
    await lineUnder(page, wish)
      .getByRole("img", { name: "1 change to the model", exact: true })
      .waitFor();
    await button("Show before this", lineUnder(page, wish)).waitFor();
    return [check("It was the helper", before === 94, false)];
  });
  await step("Merged and synced, the shape from before it is still there", async (page) => {
    const inMain = onshape.mainSize("width");
    const showBefore = () => button("Show before this", lineUnder(page, wish)).click();
    // The label can be a frame ahead of the shape.
    const isAsBefore = async () => Math.abs((await widthOnScreen(page)) - was) <= 1;
    // Nobody has looked at it until then.
    await sendDraft();
    await button("Merge 1 change").click();
    await card("Merged").waitFor();
    await waitForResultToClear();
    await button(/Sync/).click();
    await untilDraft("width", 94);
    await seesLiveModel(page);

    await showBefore();
    const old = panel().getByRole("img", { name: /From before the last sync, to look at only$/ });
    await old.waitFor();
    await until("the shape from before the merge", isAsBefore);
    const sends = await button(/^Send to Onshape/).count();
    await page.keyboard.down("b");
    await sees("Onshape Main");
    await until("the wider one of now", async () => (await widthOnScreen(page)) > was + 1);
    await page.keyboard.up("b");
    await old.waitFor();
    // As the other chapters expect it.
    onshape.editMain("width", `${inMain} mm`);
    return [check("Nothing to send from it", sends, 0)];
  });
});

// Last, because it leaves two more features in main than the other chapters expect.
chapter("An agent's hole", async () => {
  await step("Open the bracket", () => openBracket("An agent's hole"));
  await step("A hole dimensioned from the bore passes the check", async (page) => {
    await editDraft(page, ...agentHole);
    await sendDraft();
    await card("Ready to merge").waitFor();
    await seesLiveModel(page);
    const branch = onshape.fake.branches()[0]!;
    const [sketch] = branch.studio.features.slice(-2);
    // Onshape drops the text of these references and keeps the id of what it found. The stand-in
    // makes that id from the text, so an id that fits means that the text arrived.
    const stored = sentReferences.map(({ entityId, queryString }) => ({
      entityId,
      queryString: "",
      deterministicIds: [`J${queryString.replaceAll(/\W/g, "")}`],
    }));
    check("What the constraints refer to", outsideReferences(sketch), stored);
    return [
      check("Added", namesIn(branch).slice(-2), ["Side hole point", "Side hole"]),
      check("References to the bore", stored.length, 2),
    ];
  });
  await step("Merged", async () => {
    await button("Merge 2 changes").click();
    await card("Merged").waitFor();
    return [check("In main", namesIn(onshape.fake.main()).includes("Side hole"), true)];
  });
});

chapter("An assembly loses a part", async () => {
  await step("Open the bracket", () => openBracket("Lost part"));
  await step("The assembly is named before the merge", async (page) => {
    await editDraft(page, (draft) => {
      const { featureId } = featureNamed(draft, "Root fillet");
      // The stand-in's assembly has a part for as long as this feature is there.
      onshape.fake.addAssembly({
        name: "Gearbox",
        copies: ["Spacer <1>", "Spacer <2>"].map((name) => ({ name, madeBy: featureId })),
      });
      return { _tag: "delete-feature", featureId };
    });
    await sendDraft();
    const ready = card("Ready to merge");
    await ready.getByText("Gearbox loses a part.").waitFor();
    await ready.getByText("Its 2 copies in Gearbox stay there without a part.").waitFor();
  });
  await step("It is only a warning", async () => {
    await button("Merge 1 change").click();
    await card("Merged").waitFor();
    return [check("In main", namesIn(onshape.fake.main()).includes("Root fillet"), false)];
  });
});

chapter("The next message after a change by hand", async () => {
  const field = () => panel().getByLabel("#plate_width Value");
  const checkMessage = async (page: Page, width: number, change: string) => {
    await sendMessage("What width do we have now?");
    await agentSaid(page, new RegExp(`^Width now ${width} mm after ${change}`));
    return [check("Width in Onshape", onshape.shared.width(), 80)];
  };
  await step("The agent edits a shared size", async (page) => {
    await openThread("Changes between messages");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.SHARED_LINK);
    await button("Open").click();
    await button("14 features").click();
    await button("Variables").click();
    await draftSize("plate_width", "106 mm");
    await agentSaid(page, /I set #plate_width to 106 mm/);
  });
  await step("Undo supersedes the agent's edit", async (page) => {
    await button("Undo: #plate_width = 106 mm").click();
    await button("Redo: #plate_width = 106 mm").waitFor();
    return checkMessage(page, 80, "undo");
  });
  await step("Redo brings the edit back", async (page) => {
    await button("Redo: #plate_width = 106 mm").click();
    await button("Undo: #plate_width = 106 mm").waitFor();
    return checkMessage(page, 106, "redo");
  });
  await step("A typed width replaces it", async (page) => {
    await field().fill("103");
    await field().press("Enter");
    await button("Undo: #plate_width = 103 mm").waitFor();
    return checkMessage(page, 103, "edit");
  });
  await step("Dropping local edits restores the synced width", async (page) => {
    // Ordinary Sync keeps compatible edits. Exercise the explicit discard of this revision.
    const threadId = await currentThread(page);
    const draft = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
    check(
      "Width before discard",
      draft.variableChanges.map((v) => v.expression),
      ["103 mm"],
    );
    await ask(page, (client) => client["cad.sync"]({ threadId, discardRevision: draft.revision }));
    await button(/^Send to Onshape/).waitFor({ state: "detached" });
    return checkMessage(page, 80, "new baseline");
  });
});

chapter("A size that parts share", async () => {
  const { shared } = onshape;
  const sizes = () => panel().getByRole("region", { name: "Sizes", exact: true });
  const width = () => panel().getByLabel("#plate_width Value");
  await step("The bracket opens, and says who shares its sizes", async () => {
    await openThread("Shared sizes");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.SHARED_LINK);
    await button("Open").click();
    await button("14 features").click();
    await button("Variables").click();
    await sizes().getByText("Also available in Side plate").waitFor();
  });
  let narrow = 0;
  await step("A new width shows at once, built on this computer", async (page) => {
    narrow = await widthOnScreen(page);
    await width().fill("100");
    await width().press("Enter");
    await button("1 change").getByText("1", { exact: true }).waitFor();
    await sees("Local only");
    await until("the wider shape", async () => (await widthOnScreen(page)) > narrow + 2);
    return [
      `The bracket's width on screen is ${await widthOnScreen(page)}% of the view's height, before ${narrow}%`,
      check("Main's width", shared.width(), 80),
    ];
  });
  await step("Undo and redo", async () => {
    await button("Undo: #plate_width = 100 mm").click();
    await button(/^Send to Onshape/).waitFor({ state: "detached" });
    await button("Redo: #plate_width = 100 mm").click();
    await button(/^Send to Onshape/).waitFor();
    await until("the field to follow", async () => (await width().inputValue()) === "100 mm");
  });
  await step("The change is listed with its table", async () => {
    await button("1 change").click();
    const change = panel().getByRole("list", { name: "Changes" }).getByRole("listitem");
    await change.getByText("#plate_width").waitFor();
    await change.getByText("Sizes").waitFor();
    await button("1 change").click();
  });
  await step(
    "One click updates both parts and says which assembly still needs a look",
    async (page) => {
      await panel().getByRole("button", { name: "Close", exact: true }).click();
      await sendAndMerge();
      const done = card("In Onshape");
      const details = button("In Onshape", done);
      await details.click();
      await done.getByText("Also updated Side plate.").waitFor();
      await done.getByText("Weaver did not check Gearbox in detail.").waitFor();
      await details.click();
      await seesLiveModel(page);
      await until("the branch to be deleted", () => shared.fake.branches().length === 0);
      return [check("Main's width", shared.width(), 100)];
    },
  );
  await step("An agent sets the next one, too wide for the other part", async (page) => {
    await waitForResultToClear();
    const calls = onshape.asked();
    await draftSize("plate_width", "200 mm");
    // It says so only once its check of the draft found nothing, and names who else changes.
    await running.page
      .getByText(/^I set #plate_width to 200 mm in the draft\..*also available in Side plate/)
      .waitFor();
    await seesLocalShape(page);
    const { canvas, left, right } = await bracketOnScreen(page);
    const room = Math.min(left, canvas.width - right);
    const asked = onshape.asked() - calls;
    await sendDraft();
    await card("Side plate would break in Onshape").waitFor();
    return [
      `Beside the bracket, twice as wide now, ${Math.round(room)} pixels are free`,
      check("Asked of Onshape before Send", asked, 0),
      check("Neither end is cut off", room > 5, true),
      check("Main's width", shared.width(), 100),
    ];
  });
  await step("Somebody else changes the same size", async () => {
    await backToDraft();
    shared.editWidth("90 mm");
    await sendDraft();
    const conflict = card("1 conflict with Onshape");
    await conflict
      .getByText("#plate_width in Sizes is 200 mm here and 90 mm in Onshape.")
      .waitFor();
    return [check("Main's width", shared.width(), 90)];
  });
});

const loadPracticeRobot = async (parts: Locator, loading: Locator) => {
  const { robot, shapeRequests } = onshape;
  const firstRequest = shapeRequests.length;
  const open = async () => {
    await panel().getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
    await button("Open").click();
    await loading.waitFor();
  };
  const arrived = async () => Number(await loading.getAttribute("aria-valuenow"));
  const thumbnail = () => panel().getByRole("img", { name: "Practice robot", exact: true });
  const tab = new URL(Onshape.ROBOT_LINK).pathname.replace("/documents/", "/thumbnails/d/");
  const thumbnailPath = `${tab}/s/300x300`;
  await step("While the robot loads, only its thumbnail is shown", async (page) => {
    robot.slowDown(700);
    robot.withhold("Cross tube");
    robot.slowEdges(true);
    await openThread("Practice robot");
    await openCadPanel();
    // A top view of the practice chassis. The next opening has no thumbnail.
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 300;
      const ctx = canvas.getContext("2d")!;
      ctx.lineWidth = 16;
      ctx.strokeStyle = "#6384a3";
      ctx.strokeRect(45, 32, 210, 236);
      ctx.fillStyle = "#808890";
      for (const x of [41, 235]) {
        for (const y of [46, 128, 210]) ctx.fillRect(x, y, 24, 44);
      }
      return canvas.toDataURL().split(",")[1]!;
    });
    onshape.site.replies.set(thumbnailPath, (request, response) => {
      response.writeHead(200, {
        "content-type": "image/png",
        "x-api-version": "v17",
        "set-cookie": onshape.site.cookiesFor(request),
      });
      response.end(Buffer.from(png, "base64"));
    });
    try {
      await open();
      await thumbnail().waitFor();
    } finally {
      onshape.site.replies.delete(thumbnailPath);
    }
    await until("a few of its parts", async () => (await arrived()) >= 4);
    await sees("Opening Practice robot");
    await seesNoModel(page);
    check("The list of parts", await parts.count(), 0);
    return [check("Kinds of parts", await loading.getAttribute("aria-valuemax"), "11")];
  });
  const ready = new Set<string>();
  let reopenedAt = 0;
  await step("Cancel leads back to the link, and what was read is not read again", async (page) => {
    const before = await arrived();
    const input = { threadId: await currentThread(page) };
    const { assembly } = await ask(page, (client) => client["cad.readAssembly"](input));
    const status = Option.getOrThrow(
      await ask(page, (client) => client["cad.subscribeAssembly"](input).pipe(Stream.runHead)),
    );
    assembly.sources.forEach(({ elementId }, index) => {
      if (status?.shapes[index] === "ready") ready.add(elementId);
    });
    check("Shapes ready before Cancel", ready.size > 0, true);
    const initial = shapeRequests.slice(firstRequest);
    check(
      "Ready shapes absent from the request log",
      [...ready].filter((id) => !initial.includes(id)),
      [],
    );
    await button("Cancel").click();
    await panel().getByLabel("Onshape link").waitFor();
    reopenedAt = shapeRequests.length;
    // An ordinary refusal is local to the picture. An account limit or firewall block still stops all reads.
    let refused = false;
    onshape.site.replies.set(thumbnailPath, (request, response) => {
      refused = true;
      onshape.site.json(
        response,
        403,
        { message: "No access" },
        {
          "set-cookie": onshape.site.cookiesFor(request),
        },
      );
    });
    try {
      await open();
      await until("a refused thumbnail", () => refused);
    } finally {
      onshape.site.replies.delete(thumbnailPath);
    }
    await until("what was here before", async () => (await arrived()) >= before);
    check("Old thumbnail", await thumbnail().count(), 0);
    await seesNoModel(page);
    return [`${ready.size} kinds were ready before Cancel`];
  });
  await step("All that Onshape has appears at once, and it says what is missing", async (page) => {
    const shown = await watchPictures(page);
    robot.slowDown(0);
    // The bumpers wait 10 seconds for their edges, and are then drawn without them.
    await loading.waitFor({ state: "detached", timeout: 30_000 });
    // Check the whole second load. Unfinished shapes can be requested again, even while
    // the stand-in is still sending their replies from before Cancel.
    const requested = shapeRequests.slice(reopenedAt);

    const count = robot.countOf("Cross tube");
    await sees(`${count} parts are not shown: Onshape gave no shape for them.`);
    await seesLiveModel(page);
    return [
      `${count} cross tubes`,
      check("Pictures on the way there", await shown(), 1),
      check("Requests for unfinished shapes", requested.length > 0, true),
      check(
        "Requests for ready shapes",
        requested.filter((id) => ready.has(id)),
        [],
      ),
    ];
  });
};

chapter("The whole robot", async () => {
  // A CSS translation can add a fractional pixel to the bounding box without resizing the canvas.
  const canvasWidth = () =>
    panel()
      .locator("canvas")
      .first()
      .evaluate((canvas) => canvas.clientWidth);
  let original = { x: 0, width: 0 };
  // The red bumper stays below the card. Its vertical extent detects a refit even
  // if the canvas keeps its width or the drawing slides to uncover the pick.
  const bumperHeight = async (page: Page) => {
    const frame = (await panel().locator("[data-cad-frame]").boundingBox())!;
    const width = Math.floor(frame.width);
    const data = await pixels(page, {
      x: Math.floor(frame.x),
      y: Math.floor(frame.y + frame.height / 2),
      width,
      height: Math.floor(frame.height / 2),
    });
    let top = Infinity;
    let bottom = 0;
    for (let i = 0; i < data.length; i += 4) {
      const red = data[i]!;
      if (red < 80 || red < 2 * Math.max(data[i + 1]!, data[i + 2]!)) continue;
      const y = Math.floor(i / (4 * width));
      top = Math.min(top, y);
      bottom = y;
    }
    if (bottom <= top) throw new Error("Could not see the red bumper");
    return bottom - top;
  };
  let fitted = 0;
  const { robot } = onshape;
  const parts = () => panel().getByRole("region", { name: "Parts", exact: true });
  const loading = () => panel().getByRole("progressbar", { name: "Loading parts" });
  const sizes = () => panel().getByRole("region", { name: "Features and variables" });
  const row = (name: string | RegExp) => parts().getByRole("button", { name, exact: true });
  try {
    await loadPracticeRobot(parts(), loading());
  } finally {
    robot.slowDown(0);
    robot.slowEdges(false);
    robot.withhold(null);
  }
  await step("All of it is there after another try", async (page) => {
    await button("Try again").click();
    await panel().getByText("Onshape gave no shape").waitFor({ state: "detached" });
    await loading().waitFor({ state: "detached" });
    await seesRobotSource();
    await seesLiveModel(page);
    check("No panel before picking a part", await parts().count(), 0);
    const canvas = (await panel().locator("canvas").first().boundingBox())!;
    original = { x: canvas.x, width: await canvasWidth() };
    fitted = await bumperHeight(page);
    const y = Math.round(canvas.y + canvas.height * 0.3);
    const edge = await pixels(page, {
      x: Math.round(canvas.x + canvas.width) - 12,
      y,
      width: 8,
      height: 8,
    });
    check(
      "The robot ends before the edge of the panel",
      edge.every((_, at) => at % 4 === 3 || edge[at] === edge[at % 4]),
      true,
    );
    return [
      `${robot.partCount} parts of ${robot.kindCount} kinds`,
      check("Reads of a shape", onshape.reads.filter((one) => one === "gltf").length >= 11, true),
    ];
  });
  await step("A row lights up its part, and says where it is", async () => {
    await button(/^\d+ parts\b/).click();
    await button("Open Arm").click();
    await row("Arm plate <2>").click();
    await button("Open part").waitFor();
    await button("Arm plate <2>. In Arm.").waitFor();
    await running.page.mouse.move(300, 200);
    await running.page.waitForTimeout(300);
    return [
      check("Picking the right arm keeps the canvas width", await canvasWidth(), original.width),
      check(
        "The bumper stays at its original scale",
        Math.abs((await bumperHeight(running.page)) - fitted) <= 2,
        true,
      ),
    ];
  });
  await step("A click on the model finds the row", async (page) => {
    await button("Close").click();
    await until(
      "the original view",
      async () => (await panel().locator("canvas").first().boundingBox())?.x === original.x,
    );
    const canvas = (await panel().locator("canvas").first().boundingBox())!;
    const lit = () => parts().getByRole("button", { pressed: true });
    await until("a part under the pointer", async () => {
      await page.mouse.click(canvas.x + canvas.width * 0.56, canvas.y + canvas.height * 0.56);
      await page.waitForTimeout(150);
      // Its group is lit up as well when there is nothing else in it.
      return (await button("Back to Parts").count()) > 0;
    });
    await button("Back to Parts").click();
    return [`It is ${await lit().last().textContent()}`];
  });
  await step("The search finds the motors", async () => {
    await parts().getByRole("searchbox").fill("motor");
    await row(/^Drive motor/).click();
    await sees("4 × Drive motor");
  });
  await step("A click on the bracket brings its sizes", async (page) => {
    await button("Back to Parts").click();
    await parts().getByRole("searchbox").fill("bracket");
    // The other copy sits behind the upright in the initial view.
    await row("Bracket <2>").click();
    await sizes().waitFor();
    await button("Sizes", sizes()).waitFor();
    await sizes().getByLabel("#width Value").waitFor();
    await seesRobotSource();
    await seesLiveModel(page);
    await sizes().getByText("Bracket width").waitFor();
    await page.mouse.move(300, 200);
    await page.waitForTimeout(300);
    return [
      check("The sizes replace the parts list", await parts().count(), 0),
      check("The model stays at full scale", await canvasWidth(), original.width),
    ];
  });
  await step("The bracket opens from the robot", async () => {
    await button("Open part").click();
    await button("14 features").waitFor();
    await panel()
      .getByRole("img", { name: "2 pieces in it" })
      .getByText("2", { exact: true })
      .waitFor();
  });
  await step("Its sizes from a table inside another one can be read, not changed", async () => {
    await button("14 features").click();
    await button("Variables").click();
    const fixed = panel().getByRole("region", { name: "Variable Studio", exact: true });
    await fixed.getByText("#corner").waitFor();
    await fixed.getByText("5 mm").waitFor();
    const fields = await fixed.getByRole("textbox").count();
    await button("Close").click();
    await button("14 features").waitFor();
    return [check("Fields to type in", fields, 0)];
  });
  await step(
    "Somebody changes it in Onshape, and one sync of the robot updates it too",
    async () => {
      const width = robot.width();
      for (const next of [width + 7, width]) {
        await button("Back to Practice robot").click();
        robot.setWidth(`${next} mm`);
        await button(/Sync/).click();
        // Without a sync of its own.
        await untilDraft("width", next);
        await button("Back to Bracket").click();
        await button("14 features").waitFor();
      }
      return [check("Changes in the draft", await button("1 change").count(), 0)];
    },
  );
  await step("A merge of the bracket updates the robot too", async () => {
    const width = robot.width();
    const areTheSame = async () => {
      const input = { threadId: await currentThread(running.page) };
      const { manifest } = await ask(running.page, (client) => client["cad.readDraft"](input));
      const { assembly } = await ask(running.page, (client) => client["cad.readAssembly"](input));
      return assembly.ref.microversionId === manifest?.source.microversionId;
    };
    await draftSize("width", `${width + 7} mm`);
    await sendDraft();
    await button("Merge 1 change").click();
    await card("Merged").waitFor();
    await untilDraft("width", width + 7);
    // Without a sync of its own.
    await until("the robot to have the merge", areTheSame);
    const merged = robot.width();
    await waitForResultToClear();
    robot.setWidth(`${width} mm`);
    await button(/Sync/).click();
    await untilDraft("width", width);
    await until("the robot to follow a sync of the part", areTheSame);
    return [
      check("Main's width after the merge", merged, width + 7),
      check("Changes in the draft", await button("1 change").count(), 0),
    ];
  });
  await step("The agent hears where an area was circled, also on the robot", async (page) => {
    await seesLiveModel(page);
    const before = onshape.asked();
    const { told } = await circleBore(page);
    check("The face, by its id", /^on face \S+ of part \S+: /.test(told), true);
    check(
      "Where both copies are",
      /in the assembly.*: middle .+ for ".+"; middle .+ for ".+"/.test(told),
      true,
    );
    NodeFS.copyFileSync(
      NodePath.join(home.project, "spot.jpg"),
      NodePath.join(report.folder, "agent-spot.jpg"),
    );
    return [check("Calls to Onshape since", onshape.asked() - before, 0)];
  });
  await step("It can be changed as ever", () => draftSize("width", "90 mm"));
  await step("Switching to the battery keeps the bracket change", async () => {
    await button("Back to Practice robot").click();
    await button(/^\d+ parts\b/).click();
    await parts().getByRole("searchbox").fill("battery");
    await row("Battery").click();
    await button("Back to Battery").waitFor();
    await panel().getByRole("img", { name: "1 change, Bracket", exact: true }).waitFor();
    return [check("Drop changes questions", await dialog().count(), 0)];
  });
  await step("Chat sees the retained bracket edit without leaving the battery", async (page) => {
    await sendMessage("What width is the bracket now?");
    await agentSaid(page, /^Bracket width: .*90 mm/);
    await button("Back to Battery").waitFor();
  });
  await step("Its sizes can be changed right in the assembly", async (page) => {
    await button("Back to Parts").click();
    await parts().getByRole("searchbox").fill("bracket");
    await row("Bracket <2>").click();
    await button("Back to Bracket").waitFor();
    await untilDraft("width", 90);
    await button("Sizes", sizes()).waitFor();
    const field = sizes().getByLabel("#width Value");
    await field.fill("94 mm");
    await field.press("Enter");
    await untilDraft("width", 94);
    await seesLiveModel(page);
    await button(/^Undo/, sizes()).click();
    await untilDraft("width", 90);
    await seesLiveModel(page);
    return [check("Changes", await panel().getByRole("img", { name: "1 change" }).count(), 1)];
  });
  await step("Asking about a part puts it in the chat box", async () => {
    await button("Back to Parts").click();
    await parts().getByRole("searchbox").fill("arm plate");
    await row("Arm plate <2>").click();
    await button("Back to Arm plate").waitFor();
    await button("Ask about this").click();
    await running.page.getByTestId("composer-editor").getByText("Arm plate <2>").waitFor();
  });
  await step("The agent looks at the robot too, and reads nothing from Onshape", async (page) => {
    const before = onshape.asked();
    await sendMessage("Look at Arm plate on the robot");
    // The app installs its browser first, and then draws in software, for which a tool has 55 seconds.
    await page.getByText("I looked at the robot.").first().waitFor({ timeout: 60_000 });
    await agentSaid(page, `2 x "Arm plate"; in "Arm <1>"; the user's own`);
    NodeFS.copyFileSync(
      NodePath.join(home.project, "robot.jpg"),
      NodePath.join(report.folder, "agent-robot.jpg"),
    );
    return [check("Calls to Onshape since", onshape.asked() - before, 0)];
  });
  await step("The next time it is there at once", async (page) => {
    const { asked } = onshape;
    const before = asked();
    await openThread("Something else");
    await showThread("Practice robot");
    await seesLiveModel(page);
    return [check("Calls to Onshape since", asked() - before, 0)];
  });
});

// The whole robot needs an empty shape cache, including the bought parts shared by both documents.
// No part was selected. A failed lookup must not fall back to the part changed by the previous message.
chapter("Assembly edits from chat", async () => {
  await step("A shared size is changed directly from the first message", async (page) => {
    await openThread("Plate sizes");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.SIZED_ROBOT_LINK);
    await button("Open").click();
    await seesRobotSource();
    await sendMessage("Widen the base plate by 10 mm");
    await agentSaid(page, /^Set #plate_width .*80 mm -> 90 mm/);
    await button(/^Send to Onshape/).waitFor();
    return [check("Still in Onshape", onshape.assemblyWidth(), 80)];
  });
  await step(
    "A different tab changed, and the same shared size can still be edited",
    async (page) => {
      onshape.changeOtherTab();
      const threadId = await currentThread(page);
      await ask(page, (client) => client["cad.syncAssembly"]({ threadId }));
      await sendMessage("Add another 5 mm to that width");
      await agentSaid(page, /^Set #plate_width .*95 mm/);
      const draft = await ask(page, (client) => client["cad.readDraft"]({ threadId }));
      return [
        check(
          "Draft",
          draft.variableChanges.map((v) => v.expression),
          ["95 mm"],
        ),
        check("Still in Onshape", onshape.assemblyWidth(), 80),
      ];
    },
  );
  await step("A wrong name leaves the draft alone", async (page) => {
    await sendMessage("Make the lost flange wider");
    await agentSaid(page, /No part named "Lost flange"/);
    await button(/^Send to Onshape/).waitFor();
    return [check("Still in Onshape", onshape.assemblyWidth(), 80)];
  });
  await step("The plate on the left is one of two copies of the same design", async (page) => {
    await openThread("Bracket thickness");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.SIZED_ROBOT_LINK);
    await button("Open").click();
    await seesRobotSource();
    await sendMessage("Make just the arm plate on the left thicker");
    await agentSaid(page, /Both plates share one design/);
    return [check("Unsent edits", await button(/^Send to Onshape/).count(), 0)];
  });
  await step("A named part changes without selecting it first", async (page) => {
    await sendMessage("Make the bracket 16 mm thick");
    await agentSaid(page, /^Edited .*16 mm/);
    await untilDraft("thickness", 16);
    await button(/^Send to Onshape/).waitFor();
  });
});

chapter("New parts on the robot", async () => {
  const { robot } = onshape;
  const parts = () => panel().getByRole("region", { name: "Parts", exact: true });
  const row = (name: string | RegExp) => parts().getByRole("button", { name, exact: true });
  const ready = () => card("Ready to merge");
  await step("The bracket gets wider, and the agent places it on the robot twice", async (page) => {
    await openThread("Tower braces");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
    await button("Open").click();
    await seesRobotSource();
    await button(/^\d+ parts\b/).click();
    await parts().getByRole("searchbox").fill("bracket");
    await row("Bracket <1>").click();
    await button("Open part").click();
    await button("14 features").waitFor();
    // Let the original finish locally so a cold start can't replace "Local only" with an exact preview.
    await rebuiltHere(page, 14);
    // Hold the width check at its write so its follow-up reads cannot overlap
    // placement. The agent must place both braces without waiting for that check.
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => release.resolve() };
    robot.fake.interfere({
      on: isUpdate,
      before: Effect.promise(() => {
        writing.resolve();
        return release.promise;
      }),
    });
    await draftSize("width", "90 mm");
    await sees(/built on this computer|Local only/);
    await button("Back to Practice robot").click();
    await Effect.runPromise(
      Effect.promise(() => writing.promise).pipe(Effect.timeout("30 seconds")),
    );
    const before = onshape.asked();
    await sendMessage("Place the part on the robot at 60, 60, 350 and -140, 60, 350");
    // It draws in software, for which a tool has 55 seconds.
    await page.getByText("I placed them.").first().waitFor({ timeout: 60_000 });
    NodeFS.copyFileSync(
      NodePath.join(home.project, "placed.jpg"),
      NodePath.join(report.folder, "agent-placed.jpg"),
    );
    return [check("Calls to Onshape since", onshape.asked() - before, 0)];
  });
  await step(
    "The panel has both as new, and the pictures show them on a faded robot",
    async (page) => {
      await button(/^\d+ parts\b/).click();
      await parts().getByRole("searchbox").fill("");
      await row("Tower brace <1>").waitFor();
      await seesLiveModel(page);
      await panel()
        .getByRole("img", { name: "1 change, 2 new parts", exact: true })
        .getByText(String(1), { exact: true })
        .waitFor();
      await newPartsBadge(2).waitFor();
    },
  );
  await step("One click asks for the whole robot again", async (page) => {
    await button("Show the assembly").click();
    await button("Fade the assembly").waitFor();
    await seesLiveModel(page);
  });
  const movedUp = () => panel().getByRole("textbox", { name: "Moved Up, in millimeters" });
  /** Up on the screen, whichever way the robot stands. */
  const dragUp = async (page: Page) => {
    const up = panel().getByRole("slider", { name: "Move Up", exact: true });
    await up.waitFor();
    const box = (await up.boundingBox())!;
    const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x, from.y - 20, { steps: 4 });
    await page.mouse.up();
  };
  await step("One brace moves up by an arrow, and then exactly", async (page) => {
    await row("Tower brace <1>").click();
    await button("Tower brace <1>. New, not in Onshape. Placed by the agent.").waitFor();
    await parts().getByRole("button", { name: "Close", exact: true }).click();
    await dragUp(page);
    await until(
      "the arrow to have moved it up",
      async () => Number(await movedUp().inputValue()) > 0,
    );
    const dragged = await movedUp().inputValue();
    await movedUp().fill("60");
    await movedUp().press("Enter");
    await until("the exact number", async () => (await movedUp().inputValue()) === "60");
    return [`Dragged up by ${dragged} mm`];
  });
  await step(
    "The undo key right after a drag is for the brace, and for no thread",
    async (page) => {
      // For some seconds after this, the thread list offers to undo it by the same key.
      const link = await startThread(page, projectId, "Done before a drag");
      const thread = page.locator(
        `li[data-thread-item$=":${decodeURIComponent(link.split("/").at(-1)!)}"]`,
      );
      const isThere = async () => (await thread.count()) > 0;
      await until("the other thread", isThere);
      const threadId = await currentThread(page);
      const places = async () => {
        const placing = await ask(page, (client) =>
          client["cad.subscribePlacing"]({ threadId }).pipe(Stream.runHead),
        );
        return Option.getOrThrow(placing)!.parts.map(({ place }) => place);
      };
      const before = await places();
      // It is there once more for screen readers.
      const offer = page.getByText("Ctrl+Z to undo").first();
      await until("the other thread to be marked as done", async () => {
        if (await offer.isVisible()) return true;
        // Refused for as long as its agent still works, and the row may move or be gone by now. So a try
        // that fails is no reason to stop.
        await thread
          .hover({ timeout: 1_000 })
          .then(() =>
            thread.getByRole("button", { name: "Mark as done" }).click({ timeout: 1_000 }),
          )
          .catch(() => undefined);
        await page.waitForTimeout(300);
        return offer.isVisible();
      });
      await dragUp(page);
      await page.keyboard.press("Control+z");
      // Only something that was undone can be redone.
      await until("the drag to be undone", () => button("Redo placing").isEnabled());
      const after = await places();
      const shown = await movedUp().inputValue();
      await page.keyboard.press("Control+Shift+Z");
      await until(
        "the drag to be there again",
        async () => Number(await movedUp().inputValue()) > Number(shown),
      );
      await page.keyboard.press("Control+z");
      await until(
        "the drag to be undone again",
        async () => (await movedUp().inputValue()) === shown,
      );
      return [
        check("The brace is up by", shown, "60"),
        check("It is where it was for the agent too", after, before),
        check("The thread came back", await isThere(), false),
      ];
    },
  );
  await step("Taken back and undone, it is where it was", async () => {
    await button("Take back").click();
    await newPartsBadge(1).waitFor();
    await button("Undo placing").click();
    await newPartsBadge(2).click();
    await parts().waitFor();
  });
  await step("One click sends the change and both parts to a temporary branch", async () => {
    const before = robot.placed();
    await sendDraft();
    await ready().waitFor();
    await openChanges();
    await ready().getByText("The 2 new parts are where you placed them.").waitFor();
    await ready().getByText("The new parts are loose. Hold them with mates in Onshape.").waitFor();
    return [
      check("On the robot in main before the merge", before.concat(robot.placed()).length, 0),
    ];
  });
  await step("One merge brings both, exactly there", async (page) => {
    await card("Ready to merge").getByText("2 new parts go on Practice robot.").waitFor();
    const before = onshape.reads.length;
    await button("Merge all").click();
    await card("Merged").waitFor();
    await waitForResultToClear();
    await parts().waitFor();
    await until("the new list", async () => (await row(/^Tower brace/).count()) === 0);
    await seesLiveModel(page);
    const shapes = onshape.reads.slice(before).filter((one) => one === "gltf").length;
    return [
      // The bracket's, for itself and for the robot. No other tab has changed.
      check("Reads of a shape since the merge", shapes <= 2, true),
      check(
        "On the robot in main",
        robot.placed().join(" | "),
        "JHD at 60, 60, 410 | JHD at -140, 60, 350",
      ),
      check("The bracket's width in main", robot.width(), 90),
    ];
  });
  await step(
    "The agent places a motor, and a teammate moves the battery meanwhile",
    async (page) => {
      await sendMessage("Place Drive motor on the robot at 0, 60, 500");
      await page.getByText("I placed them.").nth(1).waitFor({ timeout: 60_000 });
      await newPartsBadge(1).waitFor();
      robot.moveBattery();
      await sendDraft();
      await ready().getByText("The new part is loose. Hold it with mates in Onshape.").waitFor();
      await ready()
        .getByText(
          /^Somebody changed Battery.* in the assembly since your last sync\. What changed is orange now\./,
        )
        .waitFor();
      await seesLiveModel(page);
    },
  );
  await step("It is merged all the same, beside the two from before", async () => {
    await button("Merge 1 new part").click();
    await card("Merged").waitFor();
    return [
      check(
        "On the robot in main",
        robot.placed().join(" | "),
        "JHD at 60, 60, 410 | JHD at -140, 60, 350 | PART at 0, 60, 500",
      ),
    ];
  });
});

chapter("New parts with no part open", async () => {
  const { robot } = onshape;
  // Other chapters may have put parts there already.
  const before = robot.placed();
  const parts = () => panel().getByRole("region", { name: "Parts", exact: true });
  await step("The robot is open, and the agent places one part", async (page) => {
    await openThread("Second motor");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
    await button("Open").click();
    await seesRobotSource();
    await sendMessage("Place Drive motor on the robot at 0, 60, 420");
    await page.getByText("I placed them.").first().waitFor({ timeout: 60_000 });
    await newPartsBadge(1).waitFor();
    return [check("Parts open", await button(/^Back to /).count(), 0)];
  });
  await step("Send is there, and one click brings it to a temporary branch", async (page) => {
    await sendDraft();
    await card("Ready to merge").waitFor();
    await openChanges();
    await sees("The new part is where you placed it.");
    await seesLiveModel(page);
    return [check("On the robot in main before the merge", robot.placed(), before)];
  });
  await step("It is merged, and the panel is still at the robot", async () => {
    await button("Merge 1 new part").click();
    await card("Merged").waitFor();
    await waitForResultToClear();
    await button(/^\d+ parts\b/).click();
    await parts().waitFor();
    return [check("On the robot in main", robot.placed(), [...before, "PART at 0, 60, 420"])];
  });
});

chapter("A new part for the robot", async () => {
  const { newRobot } = onshape;
  const parts = () => panel().getByRole("region", { name: "Parts", exact: true });
  await step("The agent draws a part from nothing and places it twice", async (page) => {
    NodeFS.writeFileSync(NodePath.join(home.project, "written-bracket.json"), writtenBracket());
    await openThread("Gussets");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.NEW_ROBOT_LINKS.assembly);
    await button("Open").click();
    await seesRobotSource();
    const before = onshape.asked();
    const prepared = newRobot.preparationReads();
    await sendMessage("Build written-bracket.json as a new part");
    // The panel goes along: to the part that the agent draws, and back when it places that.
    await button("Back to Practice robot").waitFor();
    await agentSaid(page, "The bracket is built on this computer");
    await seesLocalShape(page);
    await sendMessage("Name the part Gusset, color #6b7075");
    await agentSaid(page, /^The part is "Gusset"; .*#6b7075; .* mm along X, Y, Z, from .*\.$/);
    // The agent knows the part without asking, and the user sees only their own words.
    await sendMessage("What were you told?");
    await agentSaid(
      page,
      new RegExp(`^The app told me: [^]*revision \\d+, ${NEW_FEATURES} features`),
    );
    // When its context is shortened, it hears again what the user wrote: at once, and with the next message.
    await sendMessage("Keep 12 mm free at the edge. Shorten your context, then look at the part");
    await agentSaid(
      page,
      /^Weaver reminded me: [^]*Build written-bracket\.json[^]*Keep 12 mm free/,
    );
    await sendMessage("Now, what were you told?");
    await agentSaid(page, /^The app told me: [^]*Keep 12 mm free[^]*revision \d+/);
    await page.getByText("Now, what were you told?", { exact: true }).waitFor();
    await page.getByText("What were you told?", { exact: true }).waitFor();
    // The user has another name for it, and the color stays.
    await button(`${NEW_FEATURES + 1} changes`).click();
    await button("Rename Gusset").click();
    await panel().getByRole("textbox", { name: "Name of the part" }).fill("Tower gusset");
    await page.keyboard.press("Enter");
    await button("Rename Tower gusset").waitFor();
    await button(`${NEW_FEATURES + 1} changes`).click();
    const named = async () => (await localParts(page))[0];
    await until("the shape with the new name", async () => (await named())?.name !== "Gusset");
    const part = await named();
    check("Here", [part?.name, part?.color], ["Tower gusset", [107, 112, 117, 255]]);
    await sendMessage("Place the part on the robot at 60, 60, 350 and -140, 60, 350");
    // The agent knows where the new part must go before the user opens Send.
    await page
      .getByText(/empty tab in the assembly's document.*together.*Send to Onshape/)
      .first()
      .waitFor({ timeout: 60_000 });
    await panel()
      .getByRole("img", { name: `${NEW_FEATURES + 1} changes, 2 new parts`, exact: true })
      .getByText(String(NEW_FEATURES + 1), { exact: true })
      .waitFor();
    await newPartsBadge(2).waitFor();
    await seesLiveModel(page);
    const background = newRobot.preparationReads() - prepared;
    return [
      `Reads to prepare existing parts: ${background}`,
      check("Other calls to Onshape", onshape.asked() - before - background, 0),
    ];
  });
  await step("A link of another document is refused, and nothing is sent", async (page) => {
    await startSending(page);
    await sees(/^Add an empty Part Studio to the assembly's document in Onshape/);
    const before = writesTo(onshape.empty.second);
    await sendTo(Onshape.EMPTY_LINKS.second);
    await sees(/in the same Onshape document and the same workspace/);
    return [
      check("Written there", writesTo(onshape.empty.second) - before, 0),
      check("Written to the robot's document", writesTo(newRobot.fake), 0),
    ];
  });
  await step("The empty Part Studio of the robot's document takes both at once", async (page) => {
    await sendTo(Onshape.NEW_ROBOT_LINKS.emptyStudio);
    await card("Ready to merge").waitFor({ timeout: 30_000 });
    await openChanges();
    await sees("The 2 new parts are where you placed them.");
    await seesLiveModel(page);
    return [
      check("In main before the merge", newRobot.fake.main().studio.features.length, 0),
      check("On the robot before the merge", newRobot.placed().length, 0),
      check("Named before the merge", Object.keys(newRobot.fake.main().looks).length, 0),
    ];
  });
  await step("One merge brings the part and its two copies", async (page) => {
    await card("Ready to merge").getByText("2 new parts go on Practice robot.").waitFor();
    await button("Merge all").click();
    await card("Merged").waitFor();
    await waitForResultToClear();
    await button(/^\d+ parts\b/).click();
    await parts().waitFor();
    await seesLiveModel(page);
    return [
      check("In main", newRobot.fake.main().studio.features.length, NEW_FEATURES),
      check(
        "On the robot in main",
        newRobot.placed().join(" | "),
        "JHD at 60, 60, 350 | JHD at -140, 60, 350",
      ),
    ];
  });
  await step(
    "Its name and color are in main, and still there for the next change",
    async (page) => {
      const [look] = Object.values(newRobot.fake.main().looks);
      const next = await editDraft(page, (draft) => ({
        _tag: "update-feature",
        feature: withParameter(featureNamed(draft, "#width"), "lengthValue", {
          expression: "90 mm",
        }),
      }));
      // cad_check samples the drawing. Let the local build reach this edit before asking for names.
      const threadId = await currentThread(page);
      await ask(page, (client) =>
        client["cad.subscribeLocalRebuild"]({ threadId }).pipe(
          Stream.filter(({ result }) => result?.draftRevision === next.revision),
          Stream.runHead,
        ),
      );
      await sendMessage("What is the part called?");
      await agentSaid(page, /^The part is "Tower gusset"; part 1 of/);
      return [
        check("In main", look, {
          name: "Tower gusset",
          appearance: {
            isGenerated: false,
            color: { red: 107, green: 112, blue: 117 },
            opacity: 255,
          },
        }),
      ];
    },
  );
  await step("The parts list stays closed on the way to the part and back", async () => {
    await parts().getByRole("button", { name: "Close", exact: true }).click();
    await button("Back to Gusset").click();
    // An edit that is left here gets its automatic check in the middle of a later chapter.
    await button(/^Undo/).click();
    await button("Back to Practice robot").click();
    await panel()
      .getByRole("button", { name: /^\d+ parts$/ })
      .waitFor();
    return [check("Lists of parts", await parts().count(), 0)];
  });
});

chapter("Hundreds of new parts", async () => {
  const parts = () => panel().getByRole("region", { name: "Parts", exact: true });
  const COUNT = 341;
  await step("The agent places them, and the panel stays quick", async (page) => {
    await openThread("Many bolts");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
    await button("Open").click();
    await seesRobotSource();
    await seesLiveModel(page);
    await button(/^\d+ parts\b/).click();
    const stop = await page.evaluateHandle(() => {
      let longest = 0;
      const observer = new PerformanceObserver((list) => {
        for (const { duration } of list.getEntries()) longest = Math.max(longest, duration);
      });
      observer.observe({ type: "longtask" });
      return () => {
        observer.disconnect();
        return Math.round(longest);
      };
    });
    const from = Date.now();
    await sendMessage(`Place ${COUNT} of Bolt on the robot`);
    await newPartsBadge(COUNT).waitFor();
    const placed = Date.now() - from;
    await agentSaid(page, `I placed all ${COUNT}.`);
    // A row says so for as long as one of its parts is not in the robot's file.
    await until(
      "all of them in the robot's file",
      async () =>
        (await parts()
          .getByText(/^Not drawn now/)
          .count()) === 0,
    );
    await seesLiveModel(page);
    const drawn = Date.now() - from;
    const longest = await stop.evaluate((read) => read());
    // It would have been noticed.
    const noticed = await page.evaluate(async () => {
      const seen = new Promise<number>((resolve) => {
        new PerformanceObserver((list) => resolve(list.getEntries()[0]!.duration)).observe({
          type: "longtask",
        });
      });
      setTimeout(() => {
        const until = performance.now() + 100;
        while (performance.now() < until);
      });
      return seen;
    });
    check("A stop of 100 ms on purpose is seen", noticed >= 100, true);
    // A machine without graphics draws in software, so this only finds what is far off.
    check("The window never stood still for 2 seconds", longest < 2_000, true);
    return [
      `All in the list after ${(placed / 1_000).toFixed(1)} s, drawn after ${(drawn / 1_000).toFixed(1)} s`,
      `The longest the window did not answer: ${longest} ms`,
    ];
  });
  await step("The list counts them, open and closed", async (page) => {
    // With what the chapters before this one have merged.
    const partCount = onshape.robot.partCount + onshape.robot.placed().length;
    await parts()
      .getByRole("searchbox", { name: `Search ${partCount + COUNT} parts` })
      .waitFor();
    await parts().getByRole("button", { name: "Close", exact: true }).click();
    await button(
      `${partCount + COUNT} parts. ${COUNT} new parts, only on this computer. Fit isn't checked.`,
    )
      .getByText(String(partCount + COUNT), { exact: true })
      .waitFor();
    await newPartsBadge(COUNT).getByText(`+${COUNT}`, { exact: true }).click();
    await parts()
      .getByRole("button", { name: /^Row 1\b/ })
      .first()
      .and(page.locator(":focus"))
      .waitFor();
  });
  await step("One undo takes back what the agent placed at once, and redo brings it", async () => {
    await button("Undo placing").click();
    await newPartsBadge(300).waitFor();
    await button("Undo placing").click();
    await newPartsBadge(250).waitFor();
    await button("Redo placing").click();
    await newPartsBadge(300).waitFor();
    await button("Redo placing").click();
    await newPartsBadge(COUNT).waitFor();
  });
});

chapter("A bought part on the robot", async () => {
  const { robot } = onshape;
  const parts = () => panel().getByRole("region", { name: "Parts", exact: true });
  const row = (name: string | RegExp) => parts().getByRole("button", { name, exact: true });
  const ready = () => card("Ready to merge");
  const onRobot = robot.placed().length;
  await step(
    "The user loads a gas spring from the shop's link, at its newest version",
    async () => {
      await openThread("Gas springs");
      await openCadPanel();
      await panel().getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
      await button("Open").click();
      await seesRobotSource();
      // New parts go to Onshape together with an open part.
      await button(/^\d+ parts\b/).click();
      await parts().getByRole("searchbox").fill("bracket");
      await row("Bracket <1>").click();
      await button("Open part").click();
      await button("14 features").waitFor();
      await button("Back to Practice robot").click();
      await button(/^\d+ parts\b/).click();
      await button("Add a bought part").click();
      await panel().getByLabel("Link of a bought part").fill(GAS_SPRING_LINK);
      await button("Load").click();
      await sees("From another document, version V4. It never changes by itself.");
      await sees("not placed");
    },
  );
  await step("They place one themselves, over the robot, and move it by a number", async (page) => {
    const before = onshape.asked();
    await button("Place it myself").click();
    await newPartsBadge(1).waitFor();
    // It would lie over the part.
    await parts().waitFor({ state: "detached" });
    const field = panel().getByRole("textbox", { name: "Moved Up, in millimeters" });
    await field.fill("40");
    await field.press("Enter");
    await until("the exact number", async () => (await field.inputValue()) === "40");
    await seesLiveModel(page);
    return [check("Calls to Onshape since", onshape.asked() - before, 0)];
  });
  await step("The agent places another one, by the name in its list", async (page) => {
    const before = onshape.asked();
    await sendMessage("Place Gas spring on the robot at 130, 60, 500");
    await page.getByText("I placed them.").first().waitFor({ timeout: 60_000 });
    // As the panel calls it too.
    await page.getByText("By the name Gas spring (Gas spring, V4).").waitFor();
    await newPartsBadge(2).waitFor();
    await seesLiveModel(page);
    return [check("Calls to Onshape since", onshape.asked() - before, 0)];
  });
  await step("Both go into Onshape at that version with one merge", async (page) => {
    await sendDraft();
    await openChanges();
    await ready().getByText("The 2 new parts are where you placed them.").waitFor();
    await button("Merge 2 new parts").click();
    await card("Merged").waitFor();
    await waitForResultToClear();
    await button(/^\d+ parts$/).click();
    await parts().waitFor();
    // The robot has been read again, with both of them on it.
    const pieces = parts().getByRole("button", { name: /^PART/ });
    const wanted = robot.placed().filter((one) => one.startsWith("PART")).length;
    await until("both in the list", async () => (await pieces.count()) === wanted);
    // They can be used again later, and are no longer called unplaced.
    await parts().getByText("Bought parts").waitFor();
    await until(
      "no word of unplaced",
      async () => (await parts().getByText("not placed").count()) === 0,
    );
    await seesLiveModel(page);
    return [
      // Over the middle of the robot, which is 900 mm high, and then 40 mm up.
      check(
        "New on the robot in main",
        robot.placed().slice(onRobot).join(" | "),
        "PART at 0, 0, 940 | PART at 130, 60, 500",
      ),
      check("At the shop's version", robot.versions().slice(onRobot).join(), "V4,V4"),
    ];
  });
});

// The last, because it leaves another motor on the robot, which the list then shows in a group.
chapter("One click into main", async () => {
  const { robot } = onshape;
  const line = () => card("Send to Onshape and merge");
  const isInMain = () => card("In Onshape").waitFor({ timeout: 60_000 });
  /** What the server sent to Onshape since, to count the merges. */
  let from = onshape.fake.events.length;
  await step("Open the bracket", async () => {
    // Onshape drops the text of what the agent's hole refers to. Without it nothing is built here, and so no
    // shape can be compared.
    onshape.fake.edit(onshape.fake.mainId, "takes out the agent's hole", (features) =>
      features.filter(({ name }) => !name.startsWith("Side hole")),
    );
    await openBracket("One click");
  });
  const landing = Promise.withResolvers<void>();
  await step("One line says how far it is, and no card asks to merge", async (page) => {
    await draftSize("width", "88 mm");
    // Else main is still on screen, and the panel says after the merge that it is from before it.
    await waitForDrawing(LOCAL_SHAPE);
    onshape.fake.interfere({ on: isUpdate, before: Effect.promise(() => landing.promise) });
    from = onshape.fake.events.length;
    await sendAndMerge();
    await line().waitFor();
    await button("Stop", line()).waitFor();
    await seesLiveModel(page);
    return [check("Main's width", onshape.mainSize("width") === 88, false)];
  });
  await step("It is in main, with one merge, and the branch is gone", async (page) => {
    // Main can be checked by its version or its feature list. Hold that read and cleanup separately.
    const checkSeen = Promise.withResolvers<void>();
    const updateSeen = Promise.withResolvers<void>();
    onshape.fake.interfere({
      on: isMerge,
      after: Effect.sync(() => {
        onshape.fake.interfere({
          on: (call) =>
            call.method === "GET" &&
            call.path.includes(`/w/${onshape.fake.mainId}/`) &&
            (isListRead(call) || call.path.endsWith("/currentmicroversion")),
          before: Effect.promise(() => checkSeen.promise),
        });
        onshape.fake.interfere({
          on: isDeleteBranch,
          before: Effect.promise(() => updateSeen.promise),
        });
      }),
    });
    const details = button("In Onshape", card("In Onshape"));
    const updating = card("In Onshape").getByText("Updating the panel");
    const heard = await watchWords(
      page,
      /Merged, not checked yet|Check what happened|from before the merge|Delete the temporary branch|Checking your main workspace|Updating the panel/,
    );
    landing.resolve();
    try {
      await heard.until("Checking your main workspace");
      check("Confirmations before Main was checked", await card("In Onshape").count(), 0);
      checkSeen.resolve();
      // Only the expanded receipt shows the work left after verification.
      await isInMain();
      await details.click();
      await updating.waitFor();
      await heard.until("Updating the panel");
      updateSeen.resolve();
      await sees("1 change");
      await until("the branch to be deleted", () => onshape.fake.branches().length === 0);
      await updating.waitFor({ state: "detached" });
    } finally {
      checkSeen.resolve();
      updateSeen.resolve();
    }
    const notCompared = await panel().getByText("Weaver could not compare the shapes").count();
    await details.click();
    return [
      check("What it said meanwhile", await heard.all(), [
        "Checking your main workspace",
        "Updating the panel",
      ]),
      check("Main's width", onshape.mainSize("width"), 88),
      check("Merges", times(from, "MERGE"), 1),
      check("Shapes not compared", notCompared, 0),
    ];
  });
  await step(
    "While Onshape waits the agent edits twice, and only the queued click follows",
    async () => {
      await waitForResultToClear();
      const held = Promise.withResolvers<void>();
      await draftSize("width", "86 mm");
      onshape.fake.interfere({ on: isUpdate, before: Effect.promise(() => held.promise) });
      from = onshape.fake.events.length;
      await sendAndMerge();
      try {
        await line().waitFor();
        await draftSize("width", "84 mm");
        await sendAndMerge();
        await sees("Next send queued");
        await sendMessage("Set #width to 82 mm");
        await sees("Newer edits stay in the draft.");
      } finally {
        held.resolve();
      }
      await until(
        "both sends to finish",
        () => times(from, "MERGE") === 2 && onshape.fake.branches().length === 0,
      );
      await button("Send to Onshape and merge").waitFor();
      await untilDraft("width", 82);
      return [
        check("Main stopped at the second click", onshape.mainSize("width"), 84),
        check("Merges", times(from, "MERGE"), 2),
      ];
    },
  );
  await step("Continue finishes the original send with one merge", async () => {
    await waitForResultToClear();
    await draftSize("width", "87 mm");
    await untilDraft("width", 87);
    // Send is already available for the 82 mm draft. The panel can still have it after the server saves 87 mm.
    await button("1 change").click();
    await panel()
      .getByRole("list", { name: "Changes" })
      .getByText("87 mm", { exact: true })
      .waitFor();
    await button("1 change").click();
    onshape.fake.interfere({ on: isUpdate, lose: "request" });
    from = onshape.fake.events.length;
    await sendAndMerge();
    await card("Lost contact while sending").waitFor();
    await button("Continue and merge if clean").click();
    await isInMain();
    return [
      check("Main's width", onshape.mainSize("width"), 87),
      check("Merges", times(from, "MERGE"), 1),
      check("No confirmation", await dialog().isVisible(), false),
      check("No Done button", await button("Done").count(), 0),
    ];
  });
  await step("Stop takes back the yes, and the user decides", async () => {
    await waitForResultToClear();
    const sent = Promise.withResolvers<void>();
    await draftSize("width", "89 mm");
    onshape.fake.interfere({ on: isUpdate, before: Effect.promise(() => sent.promise) });
    from = onshape.fake.events.length;
    await sendAndMerge();
    await button("Stop", line()).click();
    await line().waitFor({ state: "detached" });
    sent.resolve();
    await card("Ready to merge").waitFor();
    return [
      check("Main's width", onshape.mainSize("width"), 87),
      check("Merges", times(from, "MERGE"), 0),
    ];
  });
  await step("A shape that nobody expected waits for the user", async () => {
    await button("Discard").click();
    await confirm(/Discard|Delete branch/);
    await button(/^Send to Onshape/).waitFor();
    onshape.addHole(true);
    from = onshape.fake.events.length;
    await sendAndMerge();
    await card(ANOTHER_SHAPE).waitFor();
    onshape.addHole(false);
    return [check("Merges", times(from, "MERGE"), 0)];
  });
  await step("A teammate's change of the same size waits too", async () => {
    await button("Discard").click();
    await confirm(/Discard|Delete branch/);
    await button(/^Send to Onshape/).waitFor();
    onshape.editMain("width", "95 mm");
    from = onshape.fake.events.length;
    await sendAndMerge();
    await card("1 conflict with Onshape").waitFor();
    await button("Back to draft").click();
    await confirm(/Go back|Delete branch/);
    await button(/^1 change/).click();
    await running.page.getByRole("button", { name: /Sync/ }).last().click();
    await confirm("Use Onshape");
    await untilDraft("width", 95);
    return [
      check("Main's width", onshape.mainSize("width"), 95),
      check("Merges", times(from, "MERGE"), 0),
    ];
  });
  await step("On the robot, one click brings a new part", async (page) => {
    const before = robot.placed().length;
    await openThread("One click on the robot");
    await openCadPanel();
    await panel().getByLabel("Onshape link").fill(Onshape.ROBOT_LINK);
    await button("Open").click();
    await seesRobotSource();
    await sendMessage("Place Drive motor on the robot at 60, 60, 420");
    await page.getByText("I placed them.").first().waitFor({ timeout: 60_000 });
    await newPartsBadge(1).waitFor();
    const events = robot.fake.events.length;
    await sendAndMerge();
    await isInMain();
    await button("In Onshape", card("In Onshape")).click();
    await sees("1 new part");
    return [
      check("New on the robot in main", robot.placed().slice(before), ["PART at 60, 60, 420"]),
      check(
        "Merges",
        robot.fake.events.slice(events).filter((event) => event.includes("MERGE")).length,
        1,
      ),
    ];
  });
});

chapter("An exact draft before Send", async () => {
  const { shared } = onshape;
  const { fake } = shared;
  const from = fake.calls.length;
  const calls = () => fake.calls.slice(from);
  let original = 0;
  const release = Promise.withResolvers<void>();
  try {
    await step("Open a bracket with a custom base driven by a shared width", async (page) => {
      removeBranches(fake);
      fake.edit(fake.mainId, "makes the base with a custom feature", (features) =>
        features.map((feature) =>
          feature.name === "Base" ? { ...feature, featureType: "customBase" } : feature,
        ),
      );
      shared.editWidth("80 mm");
      await openThread("Preview a shared size");
      await openCadPanel();
      await panel().getByLabel("Onshape link").fill(Onshape.SHARED_LINK);
      await button("Open").click();
      await button("14 features").waitFor();
      original = await widthOnScreen(page);
    });
    await step(
      "Chat answers while the preview write is held and leaves main alone",
      async (page) => {
        const writing = Promise.withResolvers<void>();
        fake.interfere({
          on: isTableWrite,
          before: Effect.promise(() => {
            writing.resolve();
            return release.promise;
          }),
        });
        const progress = await watchWords(page, /Exact shape is coming|Exact shape in about/);
        await draftSize("plate_width", "60 mm");
        await agentSaid(page, "I set #plate_width to 60 mm in the draft.");
        await Effect.runPromise(
          Effect.promise(() => writing.promise).pipe(Effect.timeout("30 seconds")),
        );
        return [
          check("Preview progress during the chat edit", await progress.all(), []),
          check("Preview branches", fake.branches().length, 1),
          check("Main's width", shared.width(), 80),
          check("Merges", calls().filter(isMerge).length, 0),
        ];
      },
    );
    await step("The actual drawing gets narrower without sending", async (page) => {
      release.resolve();
      await panel()
        .getByRole("button", { name: "Now, from Onshape", pressed: true })
        .waitFor({ timeout: 60_000 });
      await waitForDrawing("Onshape preview");
      const narrower = await widthOnScreen(page);
      return [
        `Width as a share of the view's height: ${original}% before, ${narrower}% after`,
        check("The bracket got narrower", narrower < original - 2, true),
        check("Main's width", shared.width(), 80),
        check("Merges", calls().filter(isMerge).length, 0),
        check("Branch tiles", await button("Branch, from Onshape").count(), 0),
      ];
    });
    await step("Chat sees the user's Send before the merge returns", async (page) => {
      const merging = Promise.withResolvers<void>();
      fake.interfere({ on: isMerge, before: Effect.promise(() => merging.promise) });
      try {
        await sendAndMerge();
        await until("the merge request", () => calls().some(isMerge));
        await sendMessage("What plate width did I just send?");
        await agentSaid(page, "The send from 80 mm to 60 mm is still running.");
        return [check("Main's width while answering", shared.width(), 80)];
      } finally {
        merging.resolve();
      }
    });
    await step("One click uses that very check and removes the branch", async () => {
      await card("In Onshape").waitFor({ timeout: 60_000 });
      await until("the branch to be deleted", () => fake.branches().length === 0);
      return [
        check("Main's width", shared.width(), 60),
        check("Branches created", calls().filter(isCreateBranch).length, 1),
        check("Table writes", calls().filter(isTableWrite).length, 1),
        check("Merges", calls().filter(isMerge).length, 1),
      ];
    });
  } finally {
    release.resolve();
    fake.clearInterference();
  }
});

/** What the first chapter leaves behind for the others. */
const setUp = async () => {
  await running.page
    .getByRole("textbox", { name: "Onshape link" })
    .waitFor({ timeout: STARTUP_MS });
  await openAgentsPage(running.page);
  await running.page.getByRole("button", { name: "Sign in to Onshape" }).waitFor();
  await signIn();
  await running.page.getByText("Signed in as ada").waitFor();
  ({ id: projectId } = await addProject(running.page, "Bracket", home.project));
  await running.page.getByRole("button", { name: "Start", exact: true }).click();
};

const began = Date.now();
const save = () =>
  report.save(
    `The built desktop app and its own server against a local Onshape. ${Math.round((Date.now() - began) / 1000)} s.`,
  );
/**
 * CI plays the chapters in two parts on two machines. The second one starts with this chapter, so that
 * both take about as long. A new chapter is in one of them by its place.
 */
const SECOND_PART = "Milestones";
const chaptersOf = (part: string) => {
  const middle = chapters.findIndex(({ title }) => title === SECOND_PART);
  if (middle < 1) throw new Error(`No chapter "${SECOND_PART}" to start the second part with.`);
  if (part === "1/1") return chapters;
  if (part === "1/2") return chapters.slice(0, middle);
  if (part === "2/2") return chapters.slice(middle);
  throw new Error(`There is no part ${part}, only 1/2 and 2/2, or 1/1 for everything.`);
};
const only = (options.only ?? "").toLowerCase().split(",");
const wanted = chaptersOf(options.part).filter(({ title }) =>
  only.some((part) => title.toLowerCase().includes(part)),
);
if (wanted.length === 0) throw new Error(`No chapter has "${options.only}" in its title.`);
running = await start();
try {
  if (wanted[0] !== chapters[0]) await setUp();
  for (const { title, play } of wanted) {
    report.startChapter(title);
    const failed = report.failures().length;
    await play().catch((cause: unknown) => {
      // Usually a step recorded this already.
      if (report.failures().length > failed) return;
      const error = errorText(cause);
      const title = "Between two steps";
      const isFinding = cause instanceof NodeAssert.AssertionError;
      report.add({ title, image: null, notes: [], onshape: [], seconds: 0, error, isFinding });
    });
    // After every chapter, so that a run that is stopped leaves what it has seen.
    save();
  }
} finally {
  await running.kill();
  await onshape.site.close();
}
console.log(save());
process.exit(report.failures().length === 0 ? 0 : 1);
