// Measures how fast a thread's model appears, with the app's own server route, store and viewer.
// From apps/web: node src/cad/store/measure/measure.ts <results folder> [another model .cadm]
// Uses the real GPU under WSL. CHROME_BIN picks another browser.
// oxlint-disable effecttsgo/node-builtin-import -- a plain Node script run by hand.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { chromium, type Page } from "playwright";
import { build } from "vite";

import type { MeasurePage, Switch } from "./page";

declare const measure: MeasurePage;

/** Two threads of each size, because switching needs somewhere to come from. */
const SIZES = { small: ["small-1", "small-2"], robot: ["robot-1", "robot-2"] } as const;
type Size = keyof typeof SIZES;

const median = (values: ReadonlyArray<number>) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
const summarize = (runs: ReadonlyArray<Switch>) => {
  const of = (pick: (run: Switch) => number) => ({
    median: Math.round(median(runs.map(pick)) * 10) / 10,
    worst: Math.round(Math.max(...runs.map(pick)) * 10) / 10,
  });
  return {
    runs: runs.length,
    textMs: of((run) => run.text),
    pictureMs: of((run) => run.picture),
    pictureFramesAfterText: of((run) => run.framesLate),
    interactiveMs: of((run) => run.interactive),
    longestFrameMs: of((run) => run.longestFrame),
    appBlockedMs: of((run) => run.blocked),
    downloadMs: of((run) => run.download),
    uploadMs: of((run) => run.upload),
  };
};

/** Every case, each repeated, as the page saw them. */
async function runCases(page: Page, size: Size, repeats: number) {
  const [first, second] = SIZES[size];
  const at = (run: number) => (run % 2 === 0 ? second : first);
  const switchTo = (id: string) => page.evaluate((to) => measure.switchTo(to), id);
  const settle = () => page.evaluate(() => measure.settle());
  const restart = (limit: number, warm: boolean) =>
    page.evaluate(([bytes, warmUp]) => measure.restart(bytes, warmUp), [limit, warm] as const);
  const cases: Record<string, Array<Switch>> = {};
  const record = async (name: string, id: string) => {
    (cases[name] ??= []).push(await switchTo(id));
  };

  const forgetStills = async () => {
    await page.reload();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase("cadsense-weaver:cad-stills");
          request.addEventListener("success", () => resolve());
          request.addEventListener("error", () => resolve());
        }),
    );
    await page.reload();
  };

  // Nothing on the graphics card and no still. The other small part only starts the viewer.
  for (let run = 0; run < Math.min(repeats, 4); run += 1) {
    await forgetStills();
    await switchTo(size === "small" ? second : "small-1");
    await record("never opened", first);
  }

  // Both stay on the graphics card.
  await settle();
  await switchTo(second);
  await settle();
  for (let run = 1; run <= repeats; run += 1) await record("still loaded", at(run));
  for (let run = 1; run <= repeats; run += 1) {
    await page.evaluate((id) => measure.prepare(id), at(run));
    await record("still loaded, pointer rested on the row", at(run));
  }

  // A limit too small for two, so each switch loads its model again behind its still.
  await restart(1, true);
  await switchTo(second);
  for (let run = 1; run <= repeats; run += 1) await record("has a still", at(run));
  for (let run = 1; run <= repeats; run += 1) {
    await page.evaluate((id) => measure.prepare(id), at(run));
    await record("has a still, pointer rested on the row", at(run));
  }

  // The first switch after the app starts, before stills are read ahead.
  for (let run = 0; run < Math.min(repeats, 4); run += 1) {
    await page.reload();
    await record("has a still, app just started", first);
  }
  // The same once the app has been idle, which is when it creates the viewer.
  for (let run = 0; run < Math.min(repeats, 4); run += 1) {
    await page.reload();
    await page.evaluate(() => measure.createViewer());
    await settle();
    await record("has a still, app started a moment ago", first);
  }
  return cases;
}

/** How far any pixel of the still is from the live model that replaces it, from 0 to 255. */
async function compareStill(page: Page, id: string, folder: string) {
  await page.reload();
  await page.evaluate((to) => measure.holdAtStill(to), id);
  const still = await page.screenshot({ path: `${folder}/${id}-still.png` });
  await page.evaluate(() => measure.release());
  const live = await page.screenshot({ path: `${folder}/${id}-live.png` });
  return page.evaluate(
    async ([a, b]) => {
      const pixels = async (png: string) => {
        const image = await createImageBitmap(
          await (await fetch(`data:image/png;base64,${png}`)).blob(),
        );
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
      };
      const [before, after] = [await pixels(a), await pixels(b)];
      let [largest, changed] = [0, 0];
      for (let at = 0; at < before.length; at += 1) {
        const by = Math.abs(before[at]! - after[at]!);
        largest = Math.max(largest, by);
        if (by > 2) changed += 1;
      }
      return { largestDifference: largest, partOfPixelsChanged: changed / before.length };
    },
    [still.toString("base64"), live.toString("base64")] as const,
  );
}

/** The server half: prepares the models, then serves them and the page until it is stopped. */
async function startServer(pageFolder: string, extraModel: string | undefined) {
  const script = NodePath.join(
    import.meta.dirname,
    "../../../../../server/src/cad/models/measure/serveModels.ts",
  );
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--max-old-space-size=6144", script, pageFolder, ...(extraModel ? [extraModel] : [])],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  for await (const line of NodeReadline.createInterface({ input: child.stdout })) {
    if (!line.startsWith("{")) continue;
    return { child, ...(JSON.parse(line) as { origin: string; models: unknown }) };
  }
  throw new Error("The server stopped before it was ready.");
}

function openBrowser() {
  const wsl = NodeFS.existsSync("/usr/lib/wsl/lib");
  const gpu = {
    GALLIUM_DRIVER: "d3d12",
    MESA_LOADER_DRIVER_OVERRIDE: "d3d12",
    LD_LIBRARY_PATH: "/usr/lib/wsl/lib",
  };
  const { CHROME_BIN, ...env } = process.env as Record<string, string>;
  return chromium.launch({
    ...(CHROME_BIN ? { executablePath: CHROME_BIN } : {}),
    args: ["--ignore-gpu-blocklist", ...(wsl ? ["--use-angle=gl-egl"] : [])],
    env: wsl ? { ...env, ...gpu } : env,
  });
}

const [folder, extraModel] = process.argv.slice(2);
if (!folder) throw new Error("Name a folder for the results.");
NodeFS.mkdirSync(folder, { recursive: true });
const pageFolder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cad-measure-page-"));
await build({
  configFile: false,
  root: import.meta.dirname,
  logLevel: "error",
  worker: { format: "es" },
  build: { target: "esnext", outDir: pageFolder, emptyOutDir: true },
});
const server = await startServer(pageFolder, extraModel);
const browser = await openBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on("pageerror", (error) => console.error("page error:", error.message));
  await page.goto(server.origin);
  const gpu = await page.evaluate(() => measure.gpu());
  const raw = {
    small: await runCases(page, "small", 12),
    robot: await runCases(page, "robot", 6),
  };
  const report = {
    machine: { cpu: NodeOS.cpus()[0]?.model, cores: NodeOS.cpus().length },
    browser: browser.version(),
    gpu,
    models: server.models,
    summary: Object.fromEntries(
      Object.entries(raw).map(([size, cases]) => [
        size,
        Object.fromEntries(Object.entries(cases).map(([name, runs]) => [name, summarize(runs)])),
      ]),
    ),
    stillVersusLive: {
      small: await compareStill(page, "small-1", folder),
      robot: await compareStill(page, "robot-1", folder),
    },
  };
  NodeFS.writeFileSync(
    NodePath.join(folder, "switching.json"),
    `${JSON.stringify({ ...report, raw }, null, 2)}\n`,
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
  server.child.kill();
  NodeFS.rmSync(pageFolder, { recursive: true });
}
