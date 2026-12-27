// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- runs a disposable desktop and a simulated Onshape
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isCreateBranch, isMerge } from "../../../apps/server/src/cad/batch/FakeOnshape.testkit.ts";
import {
  addProject,
  launch,
  makeTemporaryFolder,
  openAgentsPage,
  prepareHome,
  startThread,
} from "../cad-panel/app.ts";
import { start, ROBOT_LINK } from "../cad-panel/onshape.ts";
import { lift } from "./fixture.ts";
import { checkFrames } from "./frames.ts";
import { playRobot } from "./flow.ts";
import { record } from "./record.ts";

const { values } = NodeUtil.parseArgs({ options: { out: { type: "string" } } });
const out = NodePath.resolve(values.out ?? ".cadsense-weaver/robot-flow");
NodeFS.mkdirSync(out, { recursive: true });
const folder = makeTemporaryFolder();
const home = prepareHome(folder);
const port = await new Promise<number>((resolve, reject) => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as NodeNet.AddressInfo;
    server.close(() => resolve(port));
  });
  server.once("error", reject);
});
let problems: Set<string>;
const seen = new Set<string>();
let refreshes = 0;
let merges = 0;
let initial: string | undefined;
let requests = 0;
let lists = 0;
let shapes = 0;
const counts = new Map<string, number>();
let startedAt = Date.now();
const trace = (event: object) =>
  NodeFS.appendFileSync(
    NodePath.join(out, "requests.jsonl"),
    JSON.stringify({ ms: Date.now() - startedAt, ...event }) + "\n",
  );
const site = await start({
  folder,
  port,
  bolts: 373,
  robotFlow: ({ method, path, version, main, isLift, done }) => {
    const id = ++requests;
    const list = isLift && method === "GET" && path.endsWith("/features");
    const shape = isLift && path.endsWith("/gltf");
    initial ??= main;
    const confirmation =
      path.startsWith("/assemblies/") && method === "GET" && version === main && merges > refreshes;
    const first = list && version !== undefined && !seen.has(version);
    if (first) seen.add(version);
    const operation = method + " " + path.replace(/[0-9a-f]{24}/g, ":id");
    counts.set(operation, (counts.get(operation) ?? 0) + 1);
    const delay = first
      ? version === initial
        ? 5000
        : 45_000
      : shape
        ? 20_000
        : confirmation
          ? 5_000
          : path.endsWith("/merge")
            ? 1_000
            : path.endsWith("/gltf")
              ? 1_500
              : 100 + ((id * 127) % 650);
    trace({ id, method, path, delay, version, main });
    done((status) => {
      if (first && version !== initial && status === 200) lists++;
      if (shape && version !== initial && status === 200) shapes++;
      if (path.endsWith("/merge") && status < 300) merges++;
      if (confirmation && status === 200) refreshes++;
      trace({ id, status, refreshes });
    });
    return delay;
  },
});
try {
  const { robot } = site;
  const open = () =>
    launch({
      home,
      onshapePort: port,
      gpu: false,
      log: NodePath.join(out, "app.log"),
    });
  let app = await open();
  try {
    const { page } = app;
    page.setDefaultTimeout(30_000);
    await page.getByRole("textbox", { name: "Onshape link" }).waitFor({ timeout: 60_000 });
    await openAgentsPage(page);
    site.sitDown("ada");
    await page.getByRole("button", { name: "Sign in to Onshape" }).first().click();
    await page.getByText("Signed in as ada").waitFor();
    const project = await addProject(page, "Practice robot", home.project);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    const link = await startThread(page, project.id, "Lift height");
    await page.evaluate((link) => void (location.hash = link), link);
    await page.getByTestId("composer-editor").and(page.getByLabel("Lift height")).waitFor();
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("button", { name: /^CAD/ }).click();
    const video = await record(out);
    startedAt = video.startedAt;
    try {
      problems = await playRobot({
        page,
        recordedFrame: video.recordedFrame,
        restart: async () => {
          await app.quit();
          app = await open();
          return app.page;
        },
        other: { name: "station0", expression: "12 mm" },
        question: "What lift height did I send?",
        answer: "The lift height is 1500 mm.",
        link: ROBOT_LINK,
        part: lift.part,
        tops: [
          [-0.21, -0.05],
          [0.21, -0.05],
        ],
        size: lift.size,
        restore: "900 mm",
        prompt: "Raise the lift to 1500 mm",
        before: lift.before,
        after: lift.after,
        out,
        startedAt,
        read: () => ({
          value: robot.height(),
          main: robot.fake.main().microversion,
          merges: robot.fake.calls.filter(isMerge).length,
          previews: robot.fake.calls.filter(isCreateBranch).length,
          refreshes,
        }),
      });
    } finally {
      await video.stop();
      trace({ requests, lists, shapes, counts: Object.fromEntries(counts) });
      const edit = NodePath.join(home.project, "edit.jsonl");
      if (NodeFS.existsSync(edit)) {
        for (const row of NodeFS.readFileSync(edit, "utf8").trim().split("\n")) {
          const { event, at } = JSON.parse(row) as { event: string; at: number };
          NodeFS.appendFileSync(
            NodePath.join(out, "events.jsonl"),
            JSON.stringify({ ms: at - startedAt, event }) + "\n",
          );
        }
      }
    }
  } finally {
    await app.kill();
  }
} finally {
  await site.site.close();
}
if (lists < 2 || shapes < 2)
  throw new Error("The run did not exercise the delayed feature and geometry reads");
try {
  await checkFrames(out);
} catch (error) {
  problems.add(String(error));
}
if (problems.size) throw new Error([...problems].join(", "));
