// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- runs a disposable desktop and a simulated Onshape
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { CadModelHeader } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { boxAt } from "../../../apps/server/src/cad/assembly/draftBodies.ts";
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
import { previewCheck } from "./preview.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "restart-send": { type: "boolean", default: false },
    "restart-draft": { type: "boolean", default: false },
    out: { type: "string" },
    "quick-return": { type: "string" },
    preview: { type: "string" },
  },
});
// Run each delay independently so the cases can record in parallel in CI.
const quick = values["quick-return"];
const restart = values["restart-send"] ? "send" : values["restart-draft"] ? "missing" : undefined;
const kind = values.preview;
if (
  kind !== undefined &&
  (restart || quick !== undefined || (kind !== "same" && kind !== "different" && kind !== "nested"))
)
  throw new Error("Choose --preview=same, --preview=different or --preview=nested alone");
if ((restart && quick !== undefined) || (values["restart-send"] && values["restart-draft"]))
  throw new Error("Choose one restart or quick return case");
if (quick !== undefined && quick !== "2" && quick !== "15" && quick !== "40")
  throw new Error("Use --quick-return=2, --quick-return=15 or --quick-return=40");
const out = NodePath.resolve(values.out ?? ".cadsense-weaver/robot-flow");
NodeFS.mkdirSync(out, { recursive: true });
const folder = makeTemporaryFolder();
const home = prepareHome(folder);
// This isolated home records a successful comparison only once the worker has
// checked the locally rebuilt plate against the released branch geometry.
const checks = NodePath.join(home.data, "userdata/cad/preview-checks.json");
const preview =
  kind === undefined
    ? undefined
    : previewCheck(
        kind,
        () =>
          NodeFS.existsSync(checks) &&
          JSON.parse(NodeFS.readFileSync(checks, "utf8")).same.length > 0,
      );
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(CadModelHeader));
// The cross tube can move even if the renderer still has the old plate meshes.
// Read the actual drawn file and check each plate against the underside of the tube.
function liftTogether(modelId: string) {
  const bytes = NodeFS.readFileSync(
    NodePath.join(home.data, "userdata/cad-models", modelId + ".cadm"),
  );
  const { parts, meshes } = decodeHeader(bytes.toString("utf8", 8, 8 + bytes.readUInt32LE(4)));
  const box = (id: string) => {
    const part = parts.find((one) => one.partId === id);
    if (!part) throw new Error("Missing lift occurrence " + id);
    return boxAt(part.transform, meshes[part.mesh]!.bounds);
  };
  if (preview) {
    const brace = box(preview.kind === "nested" ? "G2 P4" : "G2P4");
    const plates = preview.plates.map(box);
    return plates.every(
      (p) =>
        Math.abs(p.min[2]! - brace.max[2]!) < 0.001 &&
        Math.abs(p.max[2]! - plates[0]!.max[2]!) < 0.001,
    );
  }
  const tube = box("G2 P4");
  return ["G2 P5", "G2 P6"].every((id) => Math.abs(box(id).max[2]! - tube.min[2]!) < 0.001);
}
let problems: Set<string>;
const seen = new Set<string>();
let refreshes = 0;
let merges = 0;
const workspaceAt: [number?, number?] = [];
const geometryMs = restart ? 5000 : 25_000;
let initial: string | undefined;
let requests = 0;
let lists = 0;
let shapes = 0;
const counts = new Map<string, number>();
const repeated = new Set<string>();
let startedAt = Date.now();
const trace = (event: object) =>
  NodeFS.appendFileSync(
    NodePath.join(out, "requests.jsonl"),
    JSON.stringify({ ms: Date.now() - startedAt, ...event }) + "\n",
  );
const site = await start({
  folder,
  port: 0,
  bolts: preview ? 5 : 373,
  ...(preview && { preview: preview.kind }),
  robotFlow: ({ method, path, version, main, isLift, level, done }) => {
    const id = ++requests;
    // A second workspace for the same edit must not restart the drawing deadline.
    if (method === "POST" && path.endsWith("/workspaces") && merges < 2)
      workspaceAt[merges] ??= Date.now();
    const list = isLift && method === "GET" && path.endsWith("/features");
    const shape = isLift && path.endsWith("/gltf");
    initial ??= main;
    // Every merge here identifies both checked parents and no one else changes Main.
    if (merges && version === main && (list || shape))
      repeated.add(`Main fetched the checked lift again: ${path}`);
    // After restart, let Send and the Main definition finish ahead of the fresh geometry.
    const shapeDelay = restart === "send" && shapes > 0 ? 25_000 : geometryMs;
    const confirmation =
      path.startsWith("/assemblies/") && method === "GET" && version === main && merges > refreshes;
    const first = list && version !== undefined && !seen.has(version);
    if (first) seen.add(version);
    const operation = method + " " + path.replace(/[0-9a-f]{24}/g, ":id");
    counts.set(operation, (counts.get(operation) ?? 0) + 1);
    const normalDelay = first
      ? version === initial
        ? 5000
        : restart
          ? 500
          : 45_000
      : shape
        ? level === null
          ? shapeDelay
          : 225
        : confirmation
          ? restart === "send"
            ? 100
            : 5_000
          : path.endsWith("/merge")
            ? 1_000
            : path.endsWith("/gltf")
              ? 1_500
              : 100 + ((id * 127) % 650);
    const held = preview && shape && version !== initial && level === null;
    const delay = preview ? 80 : normalDelay;
    trace({ id, method, path, delay: held ? "held" : delay, version, main, level });
    done((status) => {
      if (first && version !== initial && status === 200) lists++;
      if (shape && version !== initial && status === 200) {
        shapes++;
        preview?.delivered();
      }
      if (path.endsWith("/merge") && status < 300) merges++;
      if (confirmation && status === 200) refreshes++;
      trace({ id, status, refreshes });
    });
    if (held) return preview.hold();
    return delay;
  },
});
try {
  const { robot } = site;
  const open = () =>
    launch({
      home,
      onshapePort: site.site.port,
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
        ...(preview && { preview: { ...preview, editHeight: robot.editHeight } }),
        restartDraft: restart,
        recordedFrame: video.recordedFrame,
        restart: async (options) => {
          const { loseDrawing, retire } = options ?? {};
          await app.quit();
          if (retire) {
            // Reproduce the outcome of the signed-in cleanup pass before opening signed out.
            // The branch is gone, but its display-only picture still belongs to this thread.
            const previews = NodePath.join(home.data, "userdata/cad-previews");
            const branches = robot.fake.branches();
            if (branches.length !== 1) throw new Error("Expected one unsent preview workspace");
            robot.fake.removeWorkspace(branches[0]!.id);
            NodeFS.renameSync(
              NodePath.join(previews, retire.documentId + ".json"),
              NodePath.join(previews, encodeURIComponent(retire.threadId) + ".picture.json"),
            );
          }
          if (loseDrawing)
            NodeFS.unlinkSync(
              NodePath.join(home.data, "userdata/cad-models", loseDrawing + ".cadm"),
            );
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
        sendAfterMs: quick === undefined ? undefined : Number(quick) * 1000,
        // Allow for opening the workspace, writing the size, solving placements and drawing.
        shapeBudgetMs: geometryMs + 13_000,
        prompt: "Raise the lift to 1500 mm",
        before: lift.before,
        after: lift.after,
        // The plates start at 100 mm. A separate 30 mm tube rides on their ends.
        topAt: (height) => (100 + height + (preview ? 0 : 30)) / 1000,
        liftTogether,
        out,
        startedAt,
        read: () => ({
          value: robot.height(),
          main: robot.fake.main().microversion,
          merges: robot.fake.calls.filter(isMerge).length,
          previews: robot.fake.calls.filter(isCreateBranch).length,
          workspaceAt,
          refreshes,
          branches: robot.fake.branches().length,
        }),
      });
    } finally {
      preview?.release();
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
const expected = restart || preview ? 1 : 2;
if (lists < expected || shapes < expected)
  throw new Error("The run did not exercise the delayed feature and geometry reads");
try {
  if (!preview && restart !== "missing")
    await checkFrames(out, quick !== undefined, restart === "send");
} catch (error) {
  problems.add(String(error));
}
for (const problem of repeated) problems.add(problem);
if (problems.size) throw new Error([...problems].join(", "));
