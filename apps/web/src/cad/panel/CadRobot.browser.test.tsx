import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  type CadApplyInput,
  type CadAssembly,
  type CadDrive,
  type CadAssemblyPiece,
  type CadAssemblyStatus,
  type CadMateFeature,
  CadBatchId,
  type CadBatch,
  type CadBatchState,
  CadContextRecord,
  CadPlacedId,
  type CadPlacedPart,
  type CadPlacing,
  CadRequestError,
  OnshapeBlockedError,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  OnshapeUserId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  OnshapeWrongAccountError,
  CadMilestoneId,
  MessageId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { formatCadSelection } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { create } from "zustand";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { toastManager } from "~/components/ui/toast";
import { ComposerHandleContext } from "~/composerHandleContext";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { useRightPanelStore } from "~/rightPanelStore";
import { openOnshapeSignIn } from "~/state/onshape";
import { getRouter } from "~/router";
import {
  batchOf,
  CHANGES,
  draftOf,
  feature,
  installFakeCad,
  LOADED,
  milestoneOf,
  rebuiltHere,
  SYNCED,
} from "../../../test/fakeCad";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  noteUserMessage,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { answerRpc } from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import {
  CAMERA_MOVED_BY_USER,
  type CadFocus,
  type CadPick,
  type CadPickMode,
  type CadPlaces,
  type CadViewer,
  CadViewerError,
  type Vec3,
} from "../viewer/cadViewerTypes";
import { isStepInPanel } from "../panelKeys";
import { __forgetKeptViews } from "./robotOrPart";
import { AskAgent } from "./CadBatchCard";
import { startSlots } from "../start/startSlots";
import { cadPanelSlots, type CadRobotSlotProps } from "./slots";

// The failures (R5.1 to R5.11) are in the lane's list for the panel.

const decodeCadContext = Schema.decodeUnknownSync(CadContextRecord);
const id = (digit: string) => digit.repeat(24);
const thread = threadWithHistory("thread-robot", 1);
/** Of its own, because the app keeps what the server told another one about bought parts. */
const buyer = threadWithHistory("thread-buyer", 1);
/** The same for what this computer built. */
const saver = threadWithHistory("thread-saver", 1);
/** The same for what a message changed. */
const asker = threadWithHistory("thread-asker", 1);
/** The same for the list of its pieces. */
const waiter = threadWithHistory("thread-waiter", 1);
/** The same for its last send. */
const batchless = threadWithHistory("thread-batchless", 1);
const DOCUMENT = OnshapeDocumentId.make(id("d"));

const source = (digit: string, isLinked = false) => ({
  documentId: isLinked ? OnshapeDocumentId.make(id("e")) : DOCUMENT,
  elementId: OnshapeElementId.make(id(digit)),
  microversionId: OnshapeMicroversionId.make(id("1")),
  versionId: isLinked ? OnshapeVersionId.make(id("3")) : null,
  configuration: "default",
});
const [PLATE, BOLT, MOTOR] = [0, 1, 2];
const SOURCES = [source("4"), source("5"), source("6", true)];
const piece = (
  path: string,
  name: string,
  from: number | null,
  state: CadAssemblyPiece["state"] = "shown",
): CadAssemblyPiece => ({
  path: path.split(" "),
  name,
  kind: from === null ? "group" : "part",
  state,
  isHidden: state === "hidden",
  transform: null,
  // The server gives no shape to a piece that is gone or switched off.
  shape:
    from === null || state === "lost" || state === "suppressed"
      ? null
      : { source: from, partId: "JHD" },
});
const PIECES: CadAssembly["pieces"] = [
  piece("arm", "Arm <1>", null),
  piece("arm p1", "Arm plate <1>", PLATE),
  piece("arm p2", "Arm plate <2>", PLATE),
  piece("arm gear", "Gearbox <1>", null),
  piece("arm gear motor", "Motor <1>", MOTOR),
  ...[1, 2, 3, 4].map((at) => piece(`arm b${at}`, `Bolt <${at}>`, BOLT)),
  piece("bumper", "Bumper <1>", PLATE),
  piece("gone", "Old spacer <1>", PLATE, "lost"),
  piece("off", "Test weight <1>", PLATE, "suppressed"),
  piece("away", "Cover <1>", BOLT, "hidden"),
];
type Mate = Extract<CadMateFeature, { readonly _tag: "mate" }>;
const mateOf = (
  name: string,
  kind: Mate["kind"],
  sides: readonly [string, string],
  state: Mate["state"] = "ok",
): Mate => ({
  _tag: "mate",
  owner: [],
  id: name,
  name,
  kind,
  isOff: false,
  state,
  ends: [
    { path: sides[0].split(" "), frame: null },
    { path: sides[1].split(" "), frame: null },
  ],
});
const assemblyOf = (pieces: CadAssembly["pieces"]): CadAssembly => ({
  formatVersion: 1,
  name: "Practice robot",
  ref: {
    documentId: DOCUMENT,
    workspaceId: OnshapeWorkspaceId.make(id("9")),
    elementId: OnshapeElementId.make(id("a")),
    microversionId: OnshapeMicroversionId.make(id("1")),
  },
  sources: SOURCES,
  pieces,
});
/** The app reads a list again only for a new revision, so no two tests may share one. */
let lastRevision = 100;
const robot = (fields: Partial<CadAssemblyStatus> = {}, pieces: CadAssembly["pieces"] = PIECES) => {
  const revision = fields.revision ?? (lastRevision += 1);
  const assembly = assemblyOf(pieces);
  const status: CadAssemblyStatus = {
    url: "https://cad.onshape.com/documents/robot",
    name: assembly.name,
    ref: assembly.ref,
    revision,
    syncedAt: "2026-03-17T19:12:28.000Z",
    isLoading: false,
    shapes: ["ready", "ready", "ready"],
    robot: { modelId: `robot ${revision}`, revision, missing: [], isWhole: true, placed: [] },
    isDrawingBroken: false,
    stoppedBy: null,
    ...fields,
  };
  return { status, pieces: { revision, assembly } };
};

/** The file that the browser is still loading, while the one before it stays on screen. */
const useLate = create<{ readonly late: string | null; readonly previous?: string | null }>(() => ({
  late: null,
}));

/** Why the browser could not show the robot, for as long as that is so. */
const useBroken = create<{ readonly error: Error | null }>(() => ({ error: null }));

/** Another window than this one while a test shows the thread as popped out. */
let shownIn: Window = window;

/** All that the panel asks of the viewer, and a way to click on the model. */
const makeViewer = () => {
  const settled = new Set<() => void>();
  const asked = {
    lit: [] as ReadonlyArray<string>,
    mode: "geometry" as CadPickMode,
    models: [] as string[],
    focus: null as CadFocus | null,
    paintFocus: (done: () => void) => done(),
    places: null as CadPlaces | null,
    /** How often the whole model was framed. */
    fits: 0,
    /** How far each file reaches from the origin, in meters. Else 1 each way. */
    sizes: {} as Record<string, Vec3>,
  };
  let onSelect: ((pick: CadPick | null) => void) | null = null;
  const ONE: Vec3 = [1, 1, 1];
  let model = { min: [0, 0, 0] as Vec3, max: ONE, hasUnknownBodies: false };
  const viewer = {
    canvas: document.createElement("canvas"),
    setView: (view) => {
      if (view === "fit") asked.fits += 1;
    },
    select: (ids) => (asked.lit = ids),
    setFocus: (focus, painted) => {
      asked.focus = focus;
      if (painted) asked.paintFocus(painted);
    },
    setPlaces: (places) => (asked.places = places),
    setPickMode: (mode) => (asked.mode = mode),
    onSelect: (listener) => {
      onSelect = listener;
      return () => (onSelect = null);
    },
    // Looks along Y from the front: a meter is a thousand pixels, and Y points at the user.
    cornersOfPart: async () => [],
    project: ([x, , z]) => ({ x: 380 + x * 1_000, y: 350 - z * 1_000 }),
    model: () => {
      const max = asked.sizes[asked.models.at(-1)!] ?? ONE;
      // React asks again and again, and stops only for the same one.
      if (model.max !== max) model = { min: [0, 0, 0], max, hasUnknownBodies: false };
      return model;
    },
    onCameraSettled: (listener) => {
      settled.add(listener);
      return () => void settled.delete(listener);
    },
    onViewChange: () => () => {},
    setMeasuring: () => {},
    onMeasure: () => () => {},
    camera: () => ({ target: [0, 0, 0], azimuth: -Math.PI / 2, elevation: 0, distance: 3 }),
    setSection: () => {},
  } as Partial<CadViewer> as CadViewer;
  const click = async (partId: string | null) => {
    // The panel listens once it has the robot.
    await vi.waitFor(() => expect(onSelect).not.toBeNull());
    // It lights up what was clicked by itself, and says so afterwards.
    asked.lit = partId === null ? [] : [partId];
    await act(() =>
      onSelect?.(
        partId === null
          ? null
          : { kind: "part", id: partId, partId, point: [0, 0, 0], normal: null, featureIds: [] },
      ),
    );
  };
  const turn = () =>
    viewer.canvas.dispatchEvent(new Event(CAMERA_MOVED_BY_USER, { bubbles: true }));
  const settle = () => {
    for (const listener of settled) listener();
  };
  return { viewer, asked, click, turn, settle };
};

async function openRobot(
  world: Parameters<typeof installFakeCad>[0],
  width = 760,
  at = thread,
  keepsChoices = false,
) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, at.id);
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([at]));
  const cad = stack.use(installFakeCad(world));
  const { viewer, asked, click, turn, settle } = makeViewer();
  const shipped = { ...cadPanelSlots };
  stack.defer(() => void Object.assign(cadPanelSlots, shipped));
  const offered = startSlots.isOffered;
  startSlots.isOffered = true;
  stack.defer(() => void (startSlots.isOffered = offered));
  Object.assign(cadPanelSlots, {
    readEditBody: async () => null,
    Robot: ({ revision, facts, children }: CadRobotSlotProps) => {
      if (asked.models.at(-1) !== revision) asked.models.push(revision);
      const isLate = useLate(({ late }) => late === revision);
      const previous = useLate(({ previous }) => previous);
      const { error } = useBroken();
      const isLive = revision !== "none" && !isLate && error === null;
      const phase = isLive ? "live" : isLate ? "loading" : error ? "failed" : "empty";
      const failure = error && { error, retry: () => useBroken.setState({ error: null }) };
      return (
        <>
          <div
            className="absolute inset-0 [translate:var(--cad-slide,0px)]"
            ref={(host) => {
              host?.append(viewer.canvas);
            }}
          />
          <OwnerWindowContext value={shownIn}>
            {children(
              phase,
              isLive ? viewer : null,
              isLive ? facts : isLate ? (previous ?? null) : null,
              failure,
              isLate ? viewer.select : undefined,
            )}
          </OwnerWindowContext>
        </>
      );
    },
    signIn: () => {},
  });
  // As after a restart, with what was saved unless the test starts fresh.
  __forgetKeptViews();
  if (!keepsChoices)
    for (const choice of ["cad-shows-robot", "cad-parts-list", "cad-view", "cad-followed"])
      localStorage.removeItem(`t3code:${choice}:${scopedThreadKey(ref)}`);
  useComposerDraftStore.getState().clearComposerContent(ref);
  useLate.setState({ late: null, previous: null });
  useBroken.setState({ error: null });
  localStorage.setItem(
    `t3code:preview-panel-width:${scopedThreadKey(ref)}`,
    JSON.stringify({ width }),
  );
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 700);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${ref.threadId}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await act(() => useRightPanelStore.getState().open(ref, "cad"));
  return Object.assign(stack, { cad, asked, click, turn, settle, viewer });
}

installFakeSocket();

const sent = (app: Awaited<ReturnType<typeof openRobot>>, method: string) =>
  app.cad.calls.filter((call) => call.method === method);
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
const robotSource = page.getByRole("img", { name: "Onshape Main. Mates are not checked" });
const badge = (count: number) =>
  button(
    `${count} new ${count === 1 ? "part" : "parts"}, only on this computer. Fit isn't checked.`,
  );
const list = page.getByRole("region", { name: "Parts" });
const openParts = async () => {
  await button(/^(?:Parts|\d+ (?:new )?parts?\b)/)
    .first()
    .click();
  await expect.element(list).toBeVisible();
};
const backToParts = () => button("Back to Parts").click();
const linkedPart = "From another document, at a fixed version. It can only be changed there.";
const rows = () =>
  list
    .getByRole("listitem")
    .elements()
    .map((row) => row.textContent);
const shot = (name: string) => page.screenshot({ path: `__screenshots__/cad-panel/${name}.png` });

it("R5.1 R5.2 R5.6 lists what the assembly is made of, and says what is not on screen", async () => {
  await using _app = await openRobot({ assembly: robot() });
  await openParts();
  // Groups are closed at first, and a name has its number only where it is needed.
  expect(rows()).toEqual([
    "Arm7",
    "Bumper",
    "Old spacerIts part is gone from the Part Studio. Take it out of the assembly in Onshape, or bring the part back.",
    "Test weightSwitched off in Onshape",
    "CoverHidden in Onshape",
  ]);
  await button("Open Arm").click();
  await button("Open Gearbox").click();
  expect(rows().slice(0, 6)).toEqual([
    "Arm7",
    "Arm plate <1>",
    "Arm plate <2>",
    "Gearbox1",
    "MotorFrom another document",
    "Bolt4",
  ]);
  await expect.element(robotSource).toBeVisible();
  await shot("robot-list");
});

it("R5.1 finds the row of a clicked piece, and lights up what a row stands for", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  expect(app.asked.mode).toBe("part");
  await app.click("arm p2");
  await backToParts();
  const row = list.getByRole("button", { name: "Arm plate <2>" });
  await expect.element(row).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(list.getByRole("button", { name: "Arm plate <1>" }))
    .toHaveAttribute("aria-pressed", "false");
  expect(app.asked.lit).toEqual(["arm p2"]);
  await row.click();
  const plate = button("Arm plate <2>. In Arm.");
  await expect.element(plate).toHaveTextContent("Arm plate <2>");
  await expect.element(page.getByText("Yours.")).not.toBeInTheDocument();
  await plate.hover();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("Arm plate <2>. In Arm.");
  await page.getByTestId("composer-editor").hover();
  await shot("robot-picked");

  await app.click("arm gear motor");
  await expect.element(button("Motor. In Gearbox.")).toBeVisible();
  await button(linkedPart).click();
  // Touch browsers send a mouse leave right after a tap.
  await page.getByTestId("composer-editor").hover();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent(linkedPart);
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  // All of the bolts, or all that is in a group.
  await backToParts();
  await list.getByRole("button", { name: "Bolt 4" }).click();
  expect(app.asked.lit).toEqual(["arm b1", "arm b2", "arm b3", "arm b4"]);
  await expect.element(page.getByText("4 × Bolt")).toBeVisible();
  await expect.element(button("4 × Bolt. In Arm.")).toBeVisible();
  await backToParts();
  await list.getByRole("button", { name: "Gearbox 1" }).click();
  expect(app.asked.lit).toEqual(["arm gear motor"]);
  // One of the bolts is their row.
  await app.click("arm b3");
  await backToParts();
  await expect
    .element(list.getByRole("button", { name: "Bolt 4" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(app.asked.lit).toEqual(["arm b3"]);
  await app.click(null);
  expect(app.asked.lit).toEqual([]);
  await expect.element(list.getByRole("button", { pressed: true })).not.toBeInTheDocument();
});

it("R5.6 R5.11 finds a part by its name, with the keyboard too", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  await list.getByRole("searchbox").fill("mot");
  await vi.waitFor(() =>
    expect(rows()).toEqual(["Arm7", "Gearbox1", "MotorFrom another document"]),
  );
  await userEvent.keyboard("{Tab}{Tab}{Tab}{Tab}{Tab}{Enter}");
  expect(app.asked.lit).toEqual(["arm gear motor"]);
  // The name of a group shows the group, and all that is in it once it is open.
  await backToParts();
  await list.getByRole("searchbox").fill("gearb");
  await vi.waitFor(() => expect(rows().slice(0, 2)).toEqual(["Arm7", "Gearbox1"]));
  await list.getByRole("searchbox").fill("nothing like this");
  await expect.element(list.getByText("No part has this name.")).toBeVisible();
});

it("R5.3 R5.7 says how far the loading is, and keeps what is lit up in every new file", async () => {
  const first = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"] });
  await using app = await openRobot({ assembly: first });
  const loading = page.getByRole("progressbar", { name: "Loading parts" });
  await expect.element(loading).toHaveAttribute("aria-valuenow", "1");
  await expect.element(page.getByText("1 of 3 kinds")).toBeVisible();
  await expect.element(robotSource).not.toBeInTheDocument();
  await app.click("arm b1");
  await expect.element(button("Back to Parts")).toBeVisible();
  await expect.element(page.getByText("Loading", { exact: true })).not.toBeInTheDocument();
  await app.click("arm p1");
  await backToParts();
  await expect.element(list.getByRole("button", { name: "Bolt Loading 4" })).toBeVisible();
  await shot("robot-loading");
  const { status, pieces } = first;
  const next = { ...status.robot!, modelId: "robot with bolts" };
  await act(() =>
    app.cad.set({
      assembly: {
        pieces,
        status: { ...status, shapes: ["ready", "ready", "waiting"], robot: next },
      },
    }),
  );
  await expect.element(loading).toHaveAttribute("aria-valuenow", "2");
  expect(app.asked.models.at(-1)).toBe("robot with bolts");
  expect(app.asked.lit).toEqual(["arm p1"]);
  await act(() =>
    app.cad.set({
      assembly: {
        pieces,
        status: { ...status, isLoading: false, shapes: ["ready", "ready", "ready"], robot: next },
      },
    }),
  );
  await expect.element(loading).not.toBeInTheDocument();
  await expect.element(robotSource).toBeVisible();
});

// Ways this can go wrong: parts can be picked, or listed as if they were there, before the robot is; it
// says nothing of how far it is or offers no way out; the wait comes back over a robot that is on screen
// during a sync; or it stays after the last part because the browser is still loading the file.
it("P1.1 shows nothing of a robot before all of it is here, and can be cancelled", async () => {
  const { status, pieces } = robot({
    isLoading: true,
    shapes: ["ready", "waiting", "waiting"],
    robot: null,
  });
  await using app = await openRobot({ assembly: { status, pieces } });
  const waiting = page.getByRole("heading", { name: "Opening Practice robot" });
  await expect.element(waiting).toBeVisible();
  await expect.element(page.getByText("1 of 3 kinds")).toBeVisible();
  await expect.element(list).not.toBeInTheDocument();
  await expect.element(page.getByRole("toolbar", { name: "Model tools" })).not.toBeInTheDocument();
  await expect.element(button(/Sync/)).not.toBeInTheDocument();
  await shot("robot-first-load");
  await button("Cancel").click();
  const { revision } = status;
  expect(app.cad.calls).toEqual([
    { method: "cancelAssembly", input: { threadId: thread.id, revision } },
  ]);

  // All of it is here, and only the browser still has to load the file.
  const shapes = ["ready", "ready", "ready"] as const;
  const made = robot({ revision }).status.robot;
  await act(() => useLate.setState({ late: made!.modelId }));
  const whole = { ...status, shapes, isLoading: false, robot: made };
  await act(() => app.cad.set({ assembly: { pieces, status: whole } }));
  await expect.element(waiting).toBeVisible();
  await expect.element(page.getByText("3 of 3 kinds")).toBeVisible();
  await expect.element(button("Cancel")).not.toBeInTheDocument();
  await expect.element(list).not.toBeInTheDocument();
  await act(() => useLate.setState({ late: null }));
  await openParts();
  await expect.element(waiting).not.toBeInTheDocument();

  // A sync leaves it in use, also while the browser loads the next one.
  const next = robot();
  await act(() => app.cad.set({ assembly: { pieces, status: { ...whole, isLoading: true } } }));
  await expect.element(page.getByRole("progressbar", { name: "Loading parts" })).toBeVisible();
  await act(() => useLate.setState({ late: next.status.robot!.modelId }));
  await act(() => app.cad.set({ assembly: next }));
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  await expect.element(list).toBeVisible();
  await expect.element(waiting).not.toBeInTheDocument();
});

// A picture can obscure Cancel, disappear before the viewer is ready, or stay for the next assembly.
it("P1.14 the tab picture stays through browser loading and leaves with the wait", async () => {
  const opening = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"], robot: null });
  const first = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"], robot: null });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 300;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#6384a3";
  context.roundRect(20, 95, 260, 110, 18);
  for (const x of [55, 245]) {
    context.moveTo(x + 13, 150);
    context.arc(x, 150, 13, 0, 2 * Math.PI);
  }
  context.fill("evenodd");
  const thumbnail = canvas.toDataURL();
  await using app = await openRobot({ assembly: opening }, 360);
  await expect.element(button("Cancel")).toBeVisible();
  await document.fonts.ready;
  const cancel = button("Cancel").element();
  const before = cancel.getBoundingClientRect().toJSON();
  await act(() => app.cad.set({ assembly: { ...first, thumbnail } }));
  const image = page.getByRole("img", { name: "Practice robot" });
  await expect.element(image).toBeVisible();
  await expect.element(image).toHaveAttribute("src", thumbnail);
  expect(button("Cancel").element()).toBe(cancel);
  expect(cancel.getBoundingClientRect().toJSON()).toEqual(before);
  const progress = page.getByRole("progressbar", { name: "Loading parts" });
  expect(image.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    progress.element().getBoundingClientRect().top,
  );
  await expect.element(button("Cancel")).toBeVisible();
  await expect.element(list).not.toBeInTheDocument();
  await shot("robot-first-thumbnail");
  const next = robot({ revision: first.status.revision });
  await act(() => useLate.setState({ late: next.status.robot!.modelId }));
  await act(() => app.cad.set({ assembly: next }));
  await expect.element(button("Cancel")).not.toBeInTheDocument();
  await expect.element(image).toBeVisible();
  await expect.element(progress).toBeVisible();
  await act(() => useLate.setState({ late: null }));
  await openParts();
  await expect.element(image).not.toBeInTheDocument();

  const another = robot({ isLoading: true, robot: null });
  const invalid = "data:image/png;base64,AA==";
  await act(() => app.cad.set({ assembly: { ...another, thumbnail: invalid } }));
  await expect.element(button("Cancel")).toBeVisible();
  const broken = page.getByAltText("Practice robot");
  await expect.element(broken).toHaveAttribute("src", invalid);
  await expect.element(broken).not.toBeVisible();
});

// The compositor can finish before React removes the picture. It must stay invisible in that gap.
it("keeps the opening picture hidden from the end of the fade until removal", async () => {
  const first = robot({ isLoading: true, robot: null });
  await using app = await openRobot({ assembly: first });
  const opening = page.getByRole("heading", { name: "Opening Practice robot" });
  await expect.element(opening).toBeVisible();
  const heading = opening.element();
  const animate = Element.prototype.animate;
  const fade = Promise.withResolvers<{ overlay: Element; animation: Animation }>();
  using _fade = vi.spyOn(Element.prototype, "animate").mockImplementation(function (
    this: Element,
    ...args
  ) {
    const animation = animate.call(this, ...args);
    if (this.contains(heading)) {
      animation.pause();
      fade.resolve({ overlay: this, animation });
    }
    return animation;
  });
  await act(() => app.cad.set({ assembly: robot({ revision: first.status.revision }) }));
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const { overlay, animation } = await fade.promise;
    animation.finish();
    expect(getComputedStyle(overlay).opacity).toBe("0");
  }
  await expect.element(opening).not.toBeInTheDocument();
});

it("P1.16 a replacement during the fade never brings back the opening screen", async () => {
  const first = robot({ isLoading: true, robot: null });
  await using app = await openRobot({ assembly: first });
  const opening = page.getByRole("heading", { name: "Opening Practice robot" });
  await expect.element(opening).toBeVisible();
  const ready = robot({ revision: first.status.revision });
  await act(() => app.cad.set({ assembly: ready }));
  const next = robot();
  await act(() =>
    useLate.setState({ late: next.status.robot!.modelId, previous: ready.status.robot!.modelId }),
  );
  await act(() => app.cad.set({ assembly: next }));
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  await expect.element(opening).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("progressbar", { name: "Loading parts" }))
    .not.toBeInTheDocument();
});

it("P1.1 a robot that was here before opens without that wait", async () => {
  const known = robot();
  useLate.setState({ late: null });
  await using app = await openRobot({});
  await act(() => useLate.setState({ late: known.status.robot!.modelId }));
  await act(() => app.cad.set({ assembly: known }));
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  await expect.element(page.getByRole("progressbar", { name: "Loading parts" })).toBeVisible();
  await openParts();
  await expect.element(page.getByText(/^Opening/)).not.toBeInTheDocument();
});

it("P1.1 a robot that was read before its list was here waits too", async () => {
  const { status, pieces } = robot({ isLoading: true, robot: null });
  const made = robot({ revision: status.revision }).status;
  // The list the test gives is older than the status, so the panel waits for it.
  const older = { ...pieces, revision: status.revision - 1 };
  await using app = await openRobot({ assembly: { status, pieces: older } }, 760, waiter);
  await expect.element(page.getByRole("heading", { name: "Loading" })).toBeVisible();
  await act(() => useLate.setState({ late: made.robot!.modelId }));
  await act(() => app.cad.set({ assembly: { status: made, pieces } }));
  await expect.element(page.getByRole("heading", { name: "Opening Practice robot" })).toBeVisible();
  await expect.element(list).not.toBeInTheDocument();
  await act(() => useLate.setState({ late: null }));
  await openParts();
});

it("P1.1 the wait fits a narrow panel, and leaves the way to the open part", async () => {
  const first = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"], robot: null });
  await using _app = await openRobot({ assembly: first, draft: partOf("7", 321, []) }, 360);
  const cancel = button("Cancel");
  await expect.element(cancel).toBeVisible();
  const panel = cancel.element().closest("section")!.getBoundingClientRect();
  for (const one of [cancel, page.getByRole("progressbar", { name: "Loading parts" })]) {
    const { left, right } = one.element().getBoundingClientRect();
    expect(left).toBeGreaterThanOrEqual(panel.left);
    expect(right).toBeLessThanOrEqual(panel.right);
  }
  await expect.element(button(/^Back to/)).toBeVisible();
  await shot("robot-first-load-narrow");
});

it("R5.2 R5.3 says why the loading ended, and goes on with a click", async () => {
  const stoppedBy = new OnshapeBlockedError({ reason: "limited", retryAfterSeconds: 60 });
  const shapes = ["ready", "failed", "waiting"] as const;
  await using app = await openRobot({ assembly: robot({ shapes, stoppedBy }) });
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(
      /^1 of 3 kinds .* loaded\. .*limit.* 1 kind of part could not be loaded\./i,
    );
  await openParts();
  await button("Open Arm").click();
  await expect
    .element(list.getByRole("button", { name: /^Bolt Its shape could not/ }))
    .toBeVisible();
  await shot("robot-stopped");
  await button("Load the rest").click();
  expect(app.cad.calls).toEqual([{ method: "syncAssembly", input: { threadId: thread.id } }]);
});

it("R5.19 says how many parts Onshape gave no shape for, and asks again with a click", async () => {
  const whole = robot({ shapes: ["ready", "empty", "ready"] });
  await using app = await openRobot({ assembly: whole });
  const count = PIECES.filter(
    ({ shape, state }) => shape?.source === BOLT && state === "shown",
  ).length;
  const says = (parts: number) =>
    new RegExp(`${parts} parts? (is|are) not shown: Onshape gave no shape`);
  await expect.element(page.getByRole("alert")).toMatchTextContent(says(count));
  await shot("robot-without-shapes");
  // They can be deep in closed groups.
  await button("Show in the list").click();
  const bolts = list.getByRole("button", { name: /^Bolt/, pressed: true });
  await expect.element(bolts.first()).toBeVisible();
  expect(app.asked.lit).toHaveLength(count);
  expect(app.cad.calls).toEqual([]);
  await button("Try again").click();
  expect(app.cad.calls).toEqual([{ method: "syncAssembly", input: { threadId: thread.id } }]);
  // A file that lacks one part counts too, but asking again would bring nothing new.
  const { status, pieces } = robot();
  const lacking = { ...status, robot: { ...status.robot!, missing: ["bumper"] } };
  await act(() => app.cad.set({ assembly: { pieces, status: lacking } }));
  await expect.element(page.getByRole("alert")).toMatchTextContent(says(1));
  await expect.element(button("Try again")).not.toBeInTheDocument();
  await act(() => app.cad.set({ assembly: robot() }));
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("shows the robot again without Onshape, and puts its parts together again with a sync", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  await act(() => useBroken.setState({ error: new CadViewerError({ reason: "out-of-memory" }) }));
  const note = page.getByRole("alert");
  await expect
    .element(note)
    .toHaveTextContent(
      "The model could not be shown. The graphics card does not have enough free memory for it.",
    );
  await shot("robot-not-shown");
  await button("Try again").click();
  await expect.element(note).not.toBeInTheDocument();
  expect(app.cad.calls).toEqual([]);

  // While more of it is being read there is nothing to ask Onshape for, so it is only shown again.
  const shapes = ["ready", "ready", "waiting"] as const;
  await act(() => app.cad.set({ assembly: robot({ shapes, isLoading: true }) }));
  await act(() => useBroken.setState({ error: new CadViewerError({ reason: "lost" }) }));
  await expect.element(button("Load the rest")).not.toBeInTheDocument();
  await button("Try again").click();
  await expect.element(note).not.toBeInTheDocument();
  expect(app.cad.calls).toEqual([]);

  await act(() => app.cad.set({ assembly: robot({ robot: null, isDrawingBroken: true }) }));
  await expect
    .element(note)
    .toHaveTextContent("The parts could not be put together on this computer.");
  await button("Try again").click();
  expect(app.cad.calls).toEqual([{ method: "syncAssembly", input: { threadId: thread.id } }]);
});

it("R5.24 says that the robot is older than the open part, also with new parts on it", async () => {
  const { status, pieces } = robot();
  const older = { pieces, status: { ...status, isOlderThanPart: true } };
  await using app = await openRobot({ assembly: older });
  const note = page.getByText("The assembly is older than the open part.");
  await expect.element(note).toBeVisible();
  await expect.element(robotSource).toBeVisible();
  await shot("robot-older-than-part");
  await button("Sync the assembly").click();
  expect(app.cad.calls).toEqual([{ method: "syncAssembly", input: { threadId: thread.id } }]);
  await act(() => app.cad.set({ session: { _tag: "signed-out" } }));
  await expect.element(button("Sync the assembly")).not.toBeInTheDocument();
  await expect.element(button("Sign in to Onshape").first()).toBeVisible();
  await act(() =>
    app.cad.set({ assembly: { pieces, status: { ...older.status, isLoading: true } } }),
  );
  await expect.element(note).not.toBeInTheDocument();
  await act(() => app.cad.set({ assembly: { pieces, status } }));
  await expect.element(robotSource).toBeVisible();
  await expect.element(note).not.toBeInTheDocument();
});

it("22 keeps the way to the sign-in window inside a narrow panel, also in longer words", async () => {
  const { status, pieces } = robot();
  const older = { pieces, status: { ...status, isOlderThanPart: true } };
  let close = (_isSignedIn: boolean) => {};
  const open = () => new Promise<boolean>((resolve) => (close = resolve));
  await using _app = await openRobot({ assembly: older, session: { _tag: "signed-out" } }, 320);
  let opened = Promise.resolve<unknown>(null);
  {
    // Only for the call, because the app asks the desktop for much more.
    using _bridge = stubGlobal("desktopBridge", { openOnshapeSignIn: open });
    await act(() => void (opened = openOnshapeSignIn()));
  }
  const show = button("Show window").last();
  await expect.element(show).toBeVisible();
  // In French, the longest. The tests have no other language.
  const row = show.element().parentElement!;
  const [note, waiting] = [row.querySelector("p")!, row.querySelector("span")!];
  note.textContent = "L'assemblage est plus ancien que la pièce ouverte.";
  waiting.textContent = "En attente de votre connexion sur la page d'Onshape…";
  show.element().textContent = "Afficher la fenêtre";
  const panel = page.getByRole("region", { name: /^CAD/ }).element().getBoundingClientRect();
  const end = page.getByText("Afficher la fenêtre").element().getBoundingClientRect().right;
  expect(end).toBeLessThan(row.getBoundingClientRect().right);
  expect(end).toBeLessThan(panel.right);
  await shot("robot-older-waiting-narrow");
  await act(() => close(false));
  await opened;
});

it("F3 F22 asks for no sync that Weaver does by itself, and only then", async () => {
  const { status, pieces } = robot();
  const older = { pieces, status: { ...status, isOlderThanPart: true } };
  const { documentId, workspaceId, microversionId } = older.pieces.assembly.ref;
  const merged = { _tag: "merged", mergedInto: SYNCED, microversionId, unchecked: false } as const;
  const { plan } = batchOf(merged);
  const sentTo = (source: Partial<typeof plan.source>, finishing?: "updating") =>
    batchOf(merged, {
      plan: { ...plan, source: { ...plan.source, ...source } },
      ...(finishing && { finishing }),
    });
  const here = { documentId, workspaceId };
  await using app = await openRobot({ assembly: older, batch: sentTo(here, "updating") });
  const note = page.getByText("The assembly is older than the open part.");
  const sync = page.getByRole("button", { name: /^(Synced .*\. )?Sync$/ }).first();
  await expect.element(sync).toBeDisabled();
  await expect.element(note).not.toBeInTheDocument();
  // It has stopped, and the assembly is still the old one.
  await act(() => app.cad.set({ batch: sentTo(here) }));
  await expect.element(note).toBeVisible();
  await expect.element(sync).toBeEnabled();
  // A part of another document has nothing to do with this assembly.
  const elsewhere = { documentId: OnshapeDocumentId.make(id("f")), workspaceId };
  await act(() => app.cad.set({ batch: sentTo(elsewhere, "updating") }));
  await expect.element(sync).toBeEnabled();
  await expect.element(note).toBeVisible();
});

/** The bumper is fixed, a plate turns on it, and the other plate and the motor hang on that one. */
const MATES: NonNullable<CadAssembly["mates"]> = {
  features: [
    mateOf("Arm pivot", "revolute", ["arm p1", "bumper"]),
    mateOf("Fastened 1", "fastened", ["arm p2", "arm p1"]),
    mateOf("Fastened 2", "fastened", ["arm gear motor", "arm p2"]),
    mateOf("Motor slide", "slider", ["arm gear motor", "bumper"], "broken"),
  ],
  patterns: [
    {
      owner: ["arm"],
      id: "bolts",
      name: "Bolts",
      isOff: false,
      state: "ok",
      from: [
        {
          seed: ["arm", "b1"],
          copies: [
            ["arm", "b2"],
            ["arm", "b3"],
            ["arm", "b4"],
          ],
        },
      ],
    },
  ],
  fixed: [["bumper"]],
  notKnown: { owners: [], fixed: [], unread: 0 },
};
const withMates = (mates = MATES) => {
  const { status, pieces } = robot(
    {},
    PIECES.map((one) => ({ ...one, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] })),
  );
  return { status, pieces: { ...pieces, assembly: { ...pieces.assembly, mates } } };
};

it("says on a part's card what holds it, and lights up what a line is about", async () => {
  await using app = await openRobot({ assembly: withMates() });
  await expect.element(robotSource).toBeVisible();
  await app.click("arm p1");
  await expect.element(button("Open part")).toBeVisible();
  await shot("robot-mates-card");
  const turns = button("Turns on Bumper. Arm pivot");
  await expect.element(turns).toMatchTextContent(/^Turns on Bumper$/);
  const held = button(
    "Held with 2 parts. Fastened or grouped in Onshape, directly or through other parts.",
  );
  await expect.element(held).not.toBeInTheDocument();
  await turns.click();
  await expect.element(turns).toHaveAttribute("aria-expanded", "true");
  await held.hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm p1", "arm p2", "arm gear motor"]));
  await expect.element(page.getByRole("tooltip")).toMatchTextContent(/directly or through other/);
  await shot("robot-mates");
  await turns.hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm p1", "bumper"]));
  // The part is still the one that is picked, and nothing stays lit without the mouse on it.
  await page.getByTestId("composer-editor").hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm p1"]));
  await expect.element(page.getByText("Its place is set in Onshape.")).not.toBeInTheDocument();

  await app.click("bumper");
  await button(/^Motor slide is broken\./).click();
  await expect.element(button("Fixed. Fixed in place in Onshape.")).toBeVisible();
  await app.click("arm gear motor");
  await expect.element(button(/^Motor slide is broken\. Broken in Onshape: /)).toBeVisible();
  await app.click("arm b2");
  await expect.element(button(/^Not known what holds it\./)).not.toBeInTheDocument();
});

it("lights up what a broken mate names, and nothing any more once a sync took it away", async () => {
  const world = withMates();
  await using app = await openRobot({ assembly: world });
  await app.click("arm gear motor");
  await button(/^Motor slide is broken\./).hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor", "bumper"]));
  // The mouse stays where it is.
  const mended = { ...MATES, features: MATES.features.slice(0, 3) };
  await act(() => app.cad.set({ assembly: withMates(mended) }));
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor"]));

  await button(/^Turns on/).click();
  await button(/^Held with 2 parts\./).hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor", "arm p1", "arm p2"]));
  const loose = { ...MATES, features: [MATES.features[0]!, MATES.features[2]!] };
  await act(() => app.cad.set({ assembly: withMates(loose) }));
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor", "arm p2"]));

  // Nor does one light up again by itself that went away and came back.
  await act(() => app.cad.set({ assembly: world }));
  await button(/^Motor slide is broken\./).hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor", "bumper"]));
  await act(() => app.cad.set({ assembly: withMates(mended) }));
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor"]));
  await page.getByTestId("composer-editor").hover();
  await act(() => app.cad.set({ assembly: withMates() }));
  await expect.element(button(/^Motor slide is broken\./)).toBeVisible();
  expect(app.asked.lit).toEqual(["arm gear motor"]);
});

it("fits the mates of a part on a narrow panel", async () => {
  await using app = await openRobot({ assembly: withMates() }, 360);
  await app.click("arm gear motor");
  const broken = button(/^Motor slide is broken\./);
  await expect.element(broken).toBeVisible();
  const frame = document.querySelector("[data-cad-frame]")!.getBoundingClientRect();
  const box = broken.element().getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(frame.left);
  expect(box.right).toBeLessThanOrEqual(frame.right);
  await shot("robot-mates-narrow");
});

it("leaves out unread mates and unknown placement", async () => {
  await using app = await openRobot({ assembly: robot() });
  await app.click("bumper");
  await expect.element(button("Mates not read. Sync to try reading them.")).not.toBeInTheDocument();
  await expect.element(page.getByText("Its place is set in Onshape.")).not.toBeInTheDocument();
  await expect.element(button("Mates that need a look")).not.toBeInTheDocument();
});

it("marks what needs a look beside the count, and lights it up with a click", async () => {
  await using app = await openRobot({ assembly: withMates() });
  const mark = button("Mates that need a look");
  await expect.element(mark).toBeVisible();
  await mark.click();
  const findings = page.getByRole("list", { name: "Mates that need a look" });
  await expect.element(findings.getByRole("button")).toHaveLength(3);
  await expect.element(findings).toMatchTextContent(/No mate: Cover.*Not known: 4 × Bolt/);
  // It fades in, which takes longer than a second where the page stops drawing.
  await expect
    .poll(() =>
      findings
        .element()
        .closest("[data-slot=popover-popup]")
        ?.getAnimations({ subtree: true })
        .every(({ playState }) => playState === "finished"),
    )
    .toBe(true);
  await shot("robot-mates-mark");
  await findings.getByRole("button", { name: "Broken: Motor slide" }).click();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm gear motor", "bumper"]));
  // Without anything to look at there is no mark, also when a pattern leaves something open.
  const sound = {
    ...MATES,
    features: MATES.features.slice(0, 3),
    fixed: [["bumper"], ["away"], ["arm", "b1"]],
  };
  await act(() => app.cad.set({ assembly: withMates(sound) }));
  await expect.element(mark).not.toBeInTheDocument();
});

it("16 skips generic placement notes but explains what to do about a missing part", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot(world);
  const place = page.getByText("Its place is set in Onshape.");
  await app.click("bumper");
  await expect.element(place).not.toBeInTheDocument();
  await shot("robot-place-in-onshape");
  // This one can be moved here.
  await app.click("placed-1");
  await expect.element(card("Tower brace <1>")).toBeVisible();
  await expect.element(place).not.toBeInTheDocument();
  await openParts();
  await list.getByRole("button", { name: /^Old spacer/ }).click();
  const link = page.getByRole("link", { name: "Open in Onshape" });
  const { documentId, workspaceId, elementId } = world.assembly.status.ref;
  await expect
    .element(link)
    .toHaveAttribute(
      "href",
      `https://cad.onshape.com/documents/${documentId}/w/${workspaceId}/e/${elementId}`,
    );
  await expect.element(place).not.toBeInTheDocument();
  await shot("robot-part-gone");
});

it("R5.25 says that the robot is from before the last sync, also with new parts on it", async () => {
  const world = withNew(BRACES);
  const { status, pieces } = world.assembly;
  await using app = await openRobot(world);
  await expect.element(badge(2)).toBeVisible();
  await expect.element(page.getByText("From before the last sync")).not.toBeInTheDocument();
  // The list of parts is of the new sync, and Onshape stopped before all of its shapes were here.
  const revision = status.revision + 1;
  const assembly = {
    pieces: { ...pieces, revision },
    status: { ...status, revision, shapes: ["ready", "waiting", "ready"] as const },
  };
  await act(() => app.cad.set({ assembly }));
  await expect.element(page.getByText("From before the last sync")).toBeVisible();
  await expect.element(badge(2)).toBeVisible();
  // The new parts are not from there.
  expect(page.getByText("Onshape Main").elements()).toEqual([]);
  await shot("robot-new-before-sync");
  await act(() => useBroken.setState({ error: new CadViewerError({ reason: "lost" }) }));
  await expect.element(page.getByText("Onshape Main")).not.toBeInTheDocument();
  await expect.element(badge(2)).toBeVisible();
});

it("R5.26 keeps measurement off without a second status until the shape is confirmed", async () => {
  const world = robot();
  await using app = await openRobot({ assembly: world });
  const [measure, section] = ["Measure", "Section"].map((name) =>
    page.getByRole("button", { name, exact: true }),
  );
  const note = page.getByText("Not confirmed by Onshape yet");
  await measure!.click();
  await expect.element(measure!).toHaveAttribute("aria-pressed", "true");
  await expect.element(note).not.toBeInTheDocument();
  // Another sync shows the next one at once, while Onshape is still asked, and may end without an answer.
  const drawn = {
    ...world.status.robot!,
    isWhole: false,
    isUnconfirmed: true,
    missing: ["bumper"],
  };
  for (const isLoading of [true, false]) {
    const status = {
      ...world.status,
      shapes: ["ready", "waiting", "ready"] as const,
      isLoading,
      robot: drawn,
    };
    await act(() => app.cad.set({ assembly: { ...world, status } }));
    await expect.element(note).not.toBeInTheDocument();
    await expect.element(measure!).toBeDisabled();
    await expect.element(measure!).toHaveAttribute("aria-pressed", "false");
    await expect.element(section!).toBeDisabled();
    // An older shape can be what lacks it.
    expect(page.getByText(/gave no shape/).elements()).toEqual([]);
  }
  await act(() => app.cad.set({ assembly: world }));
  await expect.element(note).not.toBeInTheDocument();
  await expect.element(measure!).toBeEnabled();
  await expect.element(section!).toBeEnabled();
});

it("R5.4 R5.5 a list from before a sync gets no states of the new one, nor keeps what is gone", async () => {
  const before = robot();
  await using app = await openRobot({ assembly: before });
  await app.click("bumper");
  expect(app.asked.lit).toEqual(["bumper"]);
  const after = robot(
    { shapes: ["ready", "failed", "ready"], robot: before.status.robot },
    PIECES.filter(({ path }) => path[0] !== "bumper"),
  );
  // The robot is still the one from before.
  await act(() => app.cad.set({ assembly: { ...after, pieces: before.pieces } }));
  await expect.element(page.getByText("From before the last sync")).toBeVisible();
  await backToParts();
  expect(list.getByText(/could not be loaded/).elements()).toEqual([]);
  await act(() => app.cad.set({ assembly: robot(after.status, after.pieces.assembly.pieces) }));
  await vi.waitFor(() => expect(rows().some((row) => row?.startsWith("Bumper"))).toBe(false));
  expect(app.asked.lit).toEqual([]);
});

it("P1.4 a link that takes long to open can be cancelled, and is still there to correct", async () => {
  await using app = await openRobot({});
  const link = page.getByRole("textbox", { name: "Onshape link" });
  app.cad.loseAnswers(true);
  await link.fill("https://cad.onshape.com/robot");
  await button("Open").click();
  await expect.element(page.getByText("Opening the link")).toBeVisible();
  await button("Cancel").click();
  await expect.element(button("Open")).toBeEnabled();
  await expect.element(link).toHaveValue("https://cad.onshape.com/robot");
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(button("Cancel")).not.toBeInTheDocument();
});

it("R5.8 one field opens the link of an assembly or of a Part Studio", async () => {
  await using app = await openRobot({});
  const link = page.getByRole("textbox", { name: "Onshape link" });
  await link.fill("https://cad.onshape.com/robot");
  await button("Open").click();
  const input = { threadId: thread.id };
  await vi.waitFor(() =>
    expect(app.cad.calls).toEqual([
      {
        method: "openAssembly",
        input: { ...input, url: "https://cad.onshape.com/robot", onlyIfEmpty: true },
      },
    ]),
  );
  await link.fill("https://cad.onshape.com/part");
  await button("Open").click();
  await vi.waitFor(() =>
    expect(app.cad.calls.slice(1)).toEqual([
      {
        method: "import",
        input: { ...input, url: "https://cad.onshape.com/part", onlyIfEmpty: true },
      },
    ]),
  );
  app.cad.refuse(new CadRequestError({ reason: "not-a-part-studio" }));
  await link.fill("https://cad.onshape.com/drawing");
  await button("Open").click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(
      "Could not open the link. This link does not open an Onshape Part Studio or assembly.",
    );
});

it("says why a link does not open, and keeps it to try again", async () => {
  await using app = await openRobot({});
  const link = page.getByRole("textbox", { name: "Onshape link" });
  for (const [path, reason] of [
    ["private", "Your Onshape account can't open this link."],
    ["v/4/robot", "This link is of a saved version."],
    ["whole", "This link is of a whole document."],
  ] as const) {
    const url = `https://cad.onshape.com/${path}`;
    await link.fill(url);
    await button("Open").click();
    await expect.element(page.getByRole("alert")).toMatchTextContent(reason);
    await expect.element(link).toHaveValue(url);
  }
  // Nothing was opened in place of what they lead to.
  expect(app.cad.calls).toEqual([]);
  // Whoever signed in meanwhile has not opened anything with the other account.
  const [expected, actual] = ["a", "b"].map((digit) => OnshapeUserId.make(digit.repeat(24)));
  app.cad.refuse(new OnshapeWrongAccountError({ expected: expected!, actual: actual! }));
  await link.fill("https://cad.onshape.com/part");
  await button("Open").click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent("Your Onshape account changed while the link was opening. Try again.");
  app.cad.refuse(null);
  app.cad.calls.length = 0;
  // The browser would not send this one as an address.
  await link.fill("cad.onshape.com/robot");
  await button("Open").click();
  await vi.waitFor(() =>
    expect(app.cad.calls).toMatchObject([
      { method: "openAssembly", input: { url: "cad.onshape.com/robot" } },
    ]),
  );
});

it("measures faces and edges, and leaves the viewer as a Part Studio needs it", async () => {
  const app = await openRobot({ assembly: robot() });
  await app.click("bumper");
  await button("Measure").click();
  expect(app.asked).toMatchObject({ mode: "geometry", lit: [] });
  await button("Measure").click();
  expect(app.asked).toMatchObject({ mode: "part", lit: ["bumper"] });
  await shot("robot-narrow");
  await app.disposeAsync();
  // The shared model store releases the selection when the assembly leaves.
  expect(app.asked.mode).toBe("geometry");
});

it("R5.12 frames a growing robot anew until the user turns it", async () => {
  const { status, pieces } = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"] });
  const grown = (modelId: string, isWhole: boolean) => ({
    assembly: { pieces, status: { ...status, robot: { ...status.robot!, modelId, isWhole } } },
  });
  await using app = await openRobot(grown("first", false));
  await openParts();
  expect(app.asked.fits).toBe(0);
  await act(() => app.cad.set(grown("second", false)));
  await vi.waitFor(() => expect(app.asked.fits).toBe(1));
  app.turn();
  await act(() => app.cad.set(grown("third", true)));
  await vi.waitFor(() => expect(app.asked.models.at(-1)).toBe("third"));
  expect(app.asked.fits).toBe(1);
});

it("R5.12 leaves the view alone when a whole robot is replaced after a sync", async () => {
  const before = robot();
  await using app = await openRobot({ assembly: before });
  await openParts();
  const after = robot();
  await act(() => app.cad.set({ assembly: after }));
  await vi.waitFor(() => expect(app.asked.models.at(-1)).toBe(after.status.robot!.modelId));
  expect(app.asked.fits).toBe(0);
});

/** The same robot, drawn from this file with these shapes. */
const drawnAs = (
  { status, pieces }: ReturnType<typeof robot>,
  modelId: string | null,
  shapes: CadAssemblyStatus["shapes"],
) => ({
  pieces,
  status: { ...status, shapes, robot: modelId ? { ...status.robot!, modelId } : null },
});

const [EMPTY, FULL] = [
  ["empty", "empty", "ready"],
  ["ready", "ready", "ready"],
] as const;
/** Leaves the panel and comes back to this robot. */
const leaveFor = async (
  app: Awaited<ReturnType<typeof openRobot>>,
  assembly: ReturnType<typeof robot>,
) => {
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await act(() => useRightPanelStore.getState().close(ref));
  await expect.element(list).not.toBeInTheDocument();
  await act(() => app.cad.set({ assembly }));
  await act(() => useRightPanelStore.getState().open(ref, "cad"));
  await openParts();
  await vi.waitFor(() => expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId));
};

it("does not frame a taller draft again when Main confirms its size", async () => {
  const assembly = robot();
  await using app = await openRobot({ assembly, rebuild: { rebuilding: null, result: null } });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  Object.assign(app.asked.sizes, { raised: [1, 1, 3], confirmed: [1, 1, 3] });
  const draft = partOf("4", 302);
  const drawing = {
    baseModelId: assembly.status.robot!.modelId,
    draftRevision: draft.revision,
    modelId: "raised",
    exact: true,
    partModelId: "part",
    replacements: [{ id: "arm p1", partId: "JHD" }],
  };
  await act(() =>
    app.cad.set({ draft, rebuild: { rebuilding: null, result: rebuiltHere(302), drawing } }),
  );
  await expect.poll(() => app.asked.models.at(-1)).toBe("raised");
  await act(() =>
    app.cad.set({ draft: partOf("4", 303, []), assembly: drawnAs(assembly, "confirmed", FULL) }),
  );
  await expect.poll(() => app.asked.models.at(-1)).toBe("confirmed");
  expect(app.asked.fits).toBe(0);
});

it("R5.20 frames the robot when a sync makes it much larger, unless the user turned it", async () => {
  const whole = robot();
  await using app = await openRobot({ assembly: drawnAs(whole, "motor", EMPTY) });
  Object.assign(app.asked.sizes, {
    // Not much longer than before, but twice as high.
    most: [1, 1, 2],
    all: [1.2, 1.1, 2.1],
    again: [1, 1, 2],
    small: [0.1, 0.1, 0.1],
    large: [1, 1, 2],
  });
  await openParts();
  const shows = async (modelId: string, fits: number) => {
    const before = app.asked.fits;
    await act(() => useLate.setState({ late: modelId }));
    await act(() => app.cad.set({ assembly: drawnAs(whole, modelId, FULL) }));
    await vi.waitFor(() => expect(app.asked.models.at(-1)).toBe(modelId));
    // Not the file that is still on screen.
    expect(app.asked.fits).toBe(before);
    await act(() => useLate.setState({ late: null }));
    await vi.waitFor(() => expect(app.asked.fits).toBe(fits));
    await act(() => app.settle());
  };
  await shows("most", 1);
  // A little more is no reason to move the view.
  await shows("all", 1);
  await act(() => app.cad.set({ assembly: drawnAs(whole, null, ["empty", "empty", "empty"]) }));
  await shows("again", 2);
  await shows("small", 2);
  app.turn();
  await shows("large", 2);
});

it("R5.21 frames a robot that grew while the panel was closed, and not one that is the same", async () => {
  const whole = robot();
  const small = drawnAs(whole, "motor", EMPTY);
  await using app = await openRobot({ assembly: small });
  Object.assign(app.asked.sizes, { all: [5, 5, 5], next: [5, 5, 5] });
  await openParts();
  await leaveFor(app, small);
  expect(app.asked.fits).toBe(0);
  const all = drawnAs(whole, "all", FULL);
  await leaveFor(app, all);
  await vi.waitFor(() => expect(app.asked.fits).toBe(1));
  // They left before the camera was there, also when another file of the same size came meanwhile.
  await leaveFor(app, all);
  await vi.waitFor(() => expect(app.asked.fits).toBe(2));
  const next = drawnAs(whole, "next", FULL);
  await leaveFor(app, next);
  await vi.waitFor(() => expect(app.asked.fits).toBe(3));
  await act(() => app.settle());
  await leaveFor(app, next);
  expect(app.asked.fits).toBe(3);
});

it("R5.22 keeps a view that the user chose, also after they went away and came back", async () => {
  const whole = robot();
  const small = drawnAs(whole, "motor", EMPTY);
  await using app = await openRobot({ assembly: small });
  Object.assign(app.asked.sizes, { all: [5, 5, 5], next: [5, 5, 5] });
  await openParts();
  app.turn();
  await leaveFor(app, small);
  await act(() => app.cad.set({ assembly: drawnAs(whole, "all", FULL) }));
  await vi.waitFor(() => expect(app.asked.models.at(-1)).toBe("all"));
  expect(app.asked.fits).toBe(0);
});

/** A draft of the Part Studio in this tab of the robot's document, with changes or without. */
const partOf = (digit: string, revision: number, operations = CHANGES) => {
  const draft = draftOf(operations, revision);
  const { documentId, workspaceId, microversionId } = assemblyOf([]).ref;
  const elementId = OnshapeElementId.make(id(digit));
  const source = { documentId, workspaceId, elementId, microversionId };
  return { ...draft, manifest: { ...draft.manifest!, name: "Bracket", source } };
};
const PLATE_LINK = `https://cad.onshape.com/documents/${id("d")}/w/${id("9")}/e/${id("4")}`;
const dialog = page.getByRole("alertdialog");

it("R6.3 R6.4 R6.5 R6.7 opens a part of the robot, and leads back", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  await app.click("arm gear motor");
  await expect.element(button("Motor. In Gearbox.")).toBeVisible();
  await expect.element(button(linkedPart)).toBeVisible();
  await expect.element(button("Open part")).not.toBeInTheDocument();
  await app.click("arm p2");
  await shot("robot-open-part");
  await button("Open part").click();
  const input = { threadId: thread.id };
  await vi.waitFor(() =>
    expect(app.cad.calls).toEqual([{ method: "import", input: { ...input, url: PLATE_LINK } }]),
  );
  await act(() => app.cad.set({ draft: partOf("4", 301, []) }));
  await expect.element(button("Back to Practice robot")).toBeVisible();
  // Both arm plates and the bumper come from there.
  const pieces = page.getByRole("img", { name: "3 pieces in it" });
  await expect.element(pieces).toBeVisible();
  await expect.element(pieces).toHaveTextContent("3");
  await expect.element(pieces).toHaveAttribute("tabindex", "0");
  // L3: as large as the number of features beside it, which can be clicked.
  const sizeOf = (one: { element(): Element }) => getComputedStyle(one.element()).fontSize;
  expect(sizeOf(pieces)).toBe(sizeOf(button(/^\d+ features?$/).getByText(/^\d+$/)));
  await expect.element(list).not.toBeInTheDocument();
  await shot("robot-part-opened");
  await button("Back to Practice robot").click();
  await openParts();

  // It is open already, so nothing is read or lost, whatever has changed in it.
  await act(() => app.cad.set({ draft: partOf("4", 302) }));
  await app.click("bumper");
  await button("Open part").click();
  await expect.element(button("Back to Practice robot")).toBeVisible();
  expect(app.cad.calls).toHaveLength(1);
  await button("Back to Practice robot").click();
  await button("Back to Bracket").click();
  await expect.element(button("Back to Practice robot")).toBeVisible();
});

it("fits the part controls beside the way back to the robot on touch screens", async ({
  onTestFinished,
}) => {
  await using _app = await openRobot({ assembly: robot(), draft: partOf("4", 302) }, 360);
  await button("Back to Bracket").click();
  const touch = (enabled: boolean) =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  await touch(true);
  onTestFinished(async () => {
    await touch(false);
  });
  const back = button("Back to Practice robot");
  const changes = button("3 changes");
  const send = button(/^Send to Onshape/);
  const another = button("Open another CAD");
  for (const control of [back, another, changes, send]) {
    await expect.element(control).toBeInViewport({ ratio: 1 });
    await vi.waitFor(() =>
      expect(control.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44),
    );
  }
  await expect
    .element(page.getByRole("img", { name: "3 pieces in it" }))
    .toBeInViewport({ ratio: 1 });
  const topOf = (control: typeof send) => control.element().getBoundingClientRect().top;
  expect(topOf(another)).toBe(topOf(send));
  await shot("robot-part-touch");
  await changes.click();
  await expect.element(page.getByRole("list", { name: "Changes" })).toBeVisible();
  await back.click();
  await expect.element(button("Back to Bracket")).toBeVisible();
});

it("R6.1 R6.2 R6.6 asks before it drops changes, for the draft that was on screen", async () => {
  const elsewhere = (revision: number, operations = CHANGES) => {
    const part = partOf("7", revision, operations);
    const source = { ...part.manifest.source, documentId: OnshapeDocumentId.make(id("f")) };
    return { ...part, manifest: { ...part.manifest, source } };
  };
  await using app = await openRobot({ assembly: robot(), draft: elsewhere(311) });
  await openParts();
  await app.click("arm p2");
  await button("Open part").click();
  await expect.element(dialog.getByText("Open Arm plate <2> and drop your changes?")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(app.cad.calls).toEqual([]);

  // Nothing is changed any more, and only the server knows of versions that undo leads to.
  await act(() => app.cad.set({ draft: elsewhere(310, []) }));
  app.cad.refuse(new CadRequestError({ reason: "draft-has-edits" }));
  await button("Open part").click();
  await expect.element(dialog).toBeVisible();
  await expect.element(page.getByText(/Could not open/)).not.toBeInTheDocument();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(app.cad.calls).toHaveLength(1);

  await act(() => app.cad.set({ draft: elsewhere(311) }));
  await button("Open part").click();
  await expect.element(dialog).toBeVisible();
  // An agent goes on meanwhile. The user agreed to lose what they saw.
  await act(() => app.cad.set({ draft: elsewhere(312) }));
  app.cad.refuse(new CadRequestError({ reason: "draft-changed" }));
  await dialog.getByRole("button", { name: "Drop changes and open" }).click();
  const input = { threadId: thread.id, url: PLATE_LINK, discardRevision: 311 };
  await vi.waitFor(() => expect(app.cad.calls.at(-1)).toEqual({ method: "import", input }));
  await expect.element(page.getByText(/Could not open the part\./)).toBeVisible();
  await openParts();
});

// Changing a part in the assembly. The failures (E1 to E12) are in the lane's list for it.

const BOLT_LINK = PLATE_LINK.replace(id("4"), id("5"));
const sizesCard = page.getByRole("region", { name: "Features and variables" });
const imports = (app: Awaited<ReturnType<typeof openRobot>>) =>
  sent(app, "import").map(({ input }) => input);
const readOver = (url: string, draft: number | null) => {
  const { documentId, workspaceId, elementId } = assemblyOf([]).ref;
  const placing = { on: { documentId, workspaceId, elementId }, revision: 7 };
  return { threadId: thread.id, url, onlyOver: { draft, placing } };
};

it("slides only a covered pick out from under the card, without resizing or fitting", async () => {
  await using app = await openRobot({ assembly: robot() });
  const late = Promise.withResolvers<readonly Vec3[]>();
  app.viewer.cornersOfPart = async (id) =>
    id === "arm p1"
      ? late.promise
      : id === "arm p2"
        ? [
            [0.25, 0, 0.32],
            [0.27, 0, 0.3],
          ]
        : [[-0.2, 0, 0.32]];
  await expect.element(robotSource).toBeVisible();
  const drawing = () => app.viewer.canvas.parentElement!.getBoundingClientRect();
  const original = drawing();
  await page.getByRole("region", { name: /^CAD/ }).element().focus();
  await app.click("arm p1");
  await app.click("bumper");
  late.resolve([[0.25, 0, 0.32]]);
  await expect.element(button("Back to Parts")).toBeVisible();
  expect(drawing()).toEqual(original);
  await app.click("arm p2");
  const edge = document.querySelector("[data-assembly-panel]")!.getBoundingClientRect().left;
  await vi.waitFor(() => expect(drawing().left + 650).toBeCloseTo(edge - 8, 0));
  expect(drawing().width).toBe(original.width);
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(drawing()).toEqual(original));
  expect(app.asked.fits).toBe(0);
});

const awaitingPreview = (draftRevision: number) => ({
  rebuilding: null,
  result: rebuiltHere(draftRevision, "outline", { modelId: null }),
  preview: { _tag: "building", draftRevision } as const,
});

it("shows only the selected body’s sizes, with changes first and a searchable full list", async () => {
  const elementId = OnshapeElementId.make(id("b"));
  const variables = [
    ["other", "Other plate"],
    ["height", "Tower top flange height"],
    ["length", "Arm length"],
    ["span", "Overall span"],
  ].map(([name, description]) => ({
    name: name!,
    description: description!,
    type: "LENGTH",
    expression: name === "span" ? "#height * 2" : "80 mm",
    value: "0.08 meter",
  }));
  const features = [
    feature("tower", "extrude", "Tower", { depth: "#span" }),
    feature("other", "extrude", "Plate", { depth: "#other" }),
  ];
  const draft = {
    ...partOf("4", 4450, []),
    baseFeatures: features,
    workingFeatures: features,
    variableTables: [{ variableStudioReference: { referenceElementId: elementId }, variables }],
    variableStudios: [{ elementId, name: "Robot", variables }],
    variableChanges: [{ elementId, name: "length", expression: "90 mm" }],
  };
  await using app = await openRobot({
    ...withNew([]),
    draft,
    rebuild: awaitingPreview(draft.revision),
  });
  Object.assign(cadPanelSlots, {
    readEditBody: async () => ({
      faceIds: ["top"],
      edgeIds: [],
      faceFeatureIds: [["tower"]],
    }),
  });
  await expect.element(page.getByText(/Arm length 80 mm → 90 mm/)).toBeVisible();
  await expect.element(robotSource).not.toBeInTheDocument();
  await expect.element(list).not.toBeInTheDocument();
  const width = () => app.viewer.canvas.parentElement!.getBoundingClientRect().width;
  const full = width();
  await openParts();
  expect(width()).toBe(full);
  await button("Open Arm").click();
  await button("Arm plate <2>").click();
  await expect.element(list).not.toBeInTheDocument();
  await expect.element(sizesCard.getByText("Used by this part")).toBeVisible();
  expect(
    sizesCard
      .getByRole("listitem")
      .elements()
      .map((row) => row.textContent),
  ).toMatchObject([
    expect.stringMatching(/Arm length.*#length/),
    expect.stringMatching(/Tower top flange height.*#height/),
    expect.stringMatching(/Overall span.*#span/),
  ]);
  expect(width()).toBe(full);
  await shot("assembly-sizes");
  await page.getByTestId("composer-editor").hover();
  for (const name of ["Features", "Versions"]) {
    const tab = sizesCard.getByRole("button", { name });
    await tab.hover();
    await expect.element(tab).toHaveAccessibleDescription(name);
    await expect.element(page.getByText(name, { exact: true })).toBeVisible();
  }
  const height = sizesCard.getByLabelText("#height Value");
  await height.fill("97 mm");
  await act(() =>
    app.cad.set({
      draft: {
        ...draft,
        revision: draft.revision + 1,
        workingFeatures: [...features],
        variableChanges: [{ elementId, name: "length", expression: "91 mm" }],
      },
    }),
  );
  await expect.element(sizesCard.getByLabelText("#length Value")).toHaveValue("91 mm");
  await expect.element(height).toHaveValue("97 mm");
  await userEvent.keyboard("{Escape}");
  await button(/^All sizes/).click();
  const search = sizesCard.getByRole("searchbox");
  await search.fill("PLATE");
  await expect.element(sizesCard.getByText("#other")).toBeVisible();
  await expect.element(sizesCard.getByText("#span")).not.toBeInTheDocument();
  await search.fill("#height");
  await expect.element(sizesCard.getByText("Tower top flange height")).toBeVisible();
  await backToParts();
  await expect.element(sizesCard).not.toBeInTheDocument();
  await expect
    .element(list.getByRole("button", { name: "Arm plate <2>" }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(list).not.toBeInTheDocument();
  expect(app.asked.lit).toEqual([]);
  expect(width()).toBe(full);
});

it("shows only the selected part's first six reads from sixty sizes and counts its pivots", async () => {
  const elementId = OnshapeElementId.make(id("b"));
  const long = "D: Outside diameter of the floor roller at its widest point";
  const formula = "#wallID + 2 * #floorUnderlap";
  const variables = [
    ["wallID", "G: Wall diameter"],
    ["floorUnderlap", "D: Floor underlap"],
    ["floorOD", long],
    ["wheelMountingClearanceAtFullTravel", "G: Wheel clearance"],
    ...Array.from({ length: 56 }, (_, i) => [`pitch${i}`, `D: Roller spacing ${i}`]),
  ].map(([name, description]) => ({
    name: name!,
    description: description!,
    type: "LENGTH",
    expression: name === "floorOD" ? formula : "10 mm",
    value: "0.01 meter",
  }));
  const features = [
    feature("wheel", "extrude", "Wheel", {
      depth: "#floorOD + #wheelMountingClearanceAtFullTravel + #pitch0 + #pitch1 + #pitch2",
    }),
    feature("frame", "extrude", "Frame", { depth: "#pitch3" }),
  ];
  const draft = {
    ...partOf("4", 4452, []),
    baseFeatures: features,
    workingFeatures: features,
    variableTables: [{ variableStudioReference: { referenceElementId: elementId }, variables }],
    variableStudios: [{ elementId, name: "Rollers", variables, usedBy: ["Plate", "Cover"] }],
    variableChanges: [{ elementId, name: "pitch55", expression: "16 mm" }],
  };
  const wheels = Array.from({ length: 11 }, (_, index) =>
    piece(`wheel${index}`, `Entry wheel assembly long name <${index + 1}>`, BOLT),
  );
  const { pieces, status } = robot({}, [...PIECES, ...wheels]);
  const mates = {
    ...MATES,
    features: [
      ...wheels.map((_, index) =>
        mateOf(`Pivot ${index}`, "revolute", ["arm p1", `wheel${index}`]),
      ),
      mateOf("Slide", "slider", ["arm p1", "bumper"]),
    ],
  };
  const assembly = { status, pieces: { ...pieces, assembly: { ...pieces.assembly, mates } } };
  await using app = await openRobot({ ...withNew([]), assembly, draft }, 360);
  Object.assign(cadPanelSlots, {
    readEditBody: async () => ({ faceIds: ["top"], edgeIds: [], faceFeatureIds: [["wheel"]] }),
  });
  await app.click("arm p1");
  await expect.element(sizesCard.getByText("Used by this part")).toBeVisible();
  const names = () =>
    sizesCard
      .getByRole("listitem")
      .elements()
      .map((row) => row.querySelector("input")?.getAttribute("aria-label"));
  expect(names()).toEqual(
    [
      "pitch55",
      "wallID",
      "floorUnderlap",
      "floorOD",
      "wheelMountingClearanceAtFullTravel",
      "pitch0",
      "pitch1",
    ].map((name) => `#${name} Value`),
  );
  const fits = () => {
    const card = document.querySelector("[data-assembly-panel]")!;
    expect(card.scrollWidth).toBe(card.clientWidth);
    for (const row of sizesCard.getByRole("listitem").elements()) {
      expect(row.scrollWidth).toBe(row.clientWidth);
      expect(row.getBoundingClientRect().height).toBeLessThan(48);
    }
  };
  fits();
  await expect.element(sizesCard.getByLabelText("#floorOD Value")).toHaveValue(formula);
  const summary = button(/^Turns on 11 parts/);
  await expect.element(summary).toMatchTextContent(/^Turns on 11 parts$/);
  await shot("assembly-sixty");
  const label = button(`${long} #floorOD`);
  const detail = page.getByRole("tooltip").getByText(`${long} #floorOD`);
  await label.hover();
  await expect.element(detail).toBeVisible();
  await shot("assembly-sixty-description");
  await label.click();
  await page.getByTestId("composer-editor").hover();
  await expect.element(detail).toBeVisible();
  await label.click();
  await expect.element(detail).not.toBeInTheDocument();
  await userEvent.keyboard("{Tab}{Shift>}{Tab}{/Shift}");
  await expect.element(label).toHaveFocus();
  await expect.element(detail).toBeVisible();
  await summary.click();
  await expect.element(button(/^Turns on Entry wheel assembly long name <11>/)).toBeInTheDocument();
  await expect.element(detail).not.toBeInTheDocument();
  await expect.element(button(/^Slides on Bumper/)).toBeInTheDocument();
  await shot("assembly-sixty-mates");
  await button(/^Turns on Entry wheel assembly long name <1>\./).click();
  await button(/^All sizes/).click();
  expect(names()).toHaveLength(60);
  fits();
  const sharing = page.getByText("Also available in Plate and Cover");
  await expect.element(sharing).not.toBeInTheDocument();
  await shot("assembly-sixty-all");
  await button("Rollers").click();
  await expect.element(sharing).toBeVisible();
  await button("Rollers").click();
  await app.click(null);
  Object.assign(cadPanelSlots, { readEditBody: async () => null });
  await app.click("arm p1");
  await expect.element(button(/^All sizes/)).toBeVisible();
  expect(names()).toEqual(["#pitch55 Value"]);
  await shot("assembly-sixty-unknown");
  await act(() =>
    app.cad.set({
      draft: {
        ...draft,
        revision: draft.revision + 1,
        variableChanges: [{ elementId, name: "pitch55", expression: formula }],
      },
    }),
  );
  await expect.element(sizesCard.getByLabelText("#pitch55 Value")).toHaveValue(formula);
  const previous = sizesCard.element().querySelector("s")!;
  expect(previous.textContent).toContain("10 mm");
  expect(previous.scrollWidth).toBe(previous.clientWidth);
  fits();
  await shot("assembly-sixty-replaced");
});

it("E1 E4 E7 E11 a click on a part brings its sizes, to change beside the assembly", async () => {
  await using app = await openRobot(withNew([]));
  await app.click("arm p1");
  await vi.waitFor(() => expect(imports(app)).toEqual([readOver(PLATE_LINK, null)]));
  await act(() => app.cad.set({ draft: partOf("4", 401, []) }));
  await expect.element(sizesCard).toBeVisible();
  // Still the assembly, with the same part lit up.
  await expect.element(list).not.toBeInTheDocument();
  await expect.element(button("Back to Bracket")).toBeVisible();
  expect(app.asked.lit).toEqual(["arm p1"]);
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const radius = sizesCard.getByRole("textbox", { name: /^Bore lead-in/ });
  await userEvent.fill(radius, "0.03 in");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.cad.draft()?.operations).toHaveLength(1));
  await expect.element(page.getByRole("img", { name: "1 change" })).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  await shot("robot-part-sizes");

  await sizesCard.getByRole("button", { name: /^Undo/ }).click();
  await vi.waitFor(() => expect(app.cad.draft()?.operations).toEqual([]));
  expect(app.cad.placingEdits()).toBe(0);
  await button("Close").click();
  await expect.element(sizesCard).not.toBeInTheDocument();
  // Another copy of the same part is the same part.
  await app.click("bumper");
  await expect.element(sizesCard).toBeVisible();
  await app.click(null);
  await expect.element(sizesCard).not.toBeInTheDocument();
  await expect.element(list).not.toBeInTheDocument();
  expect(imports(app)).toHaveLength(1);
});

it("E3 reads only the part that stays picked, and again over what came meanwhile", async () => {
  await using app = await openRobot(withNew([]));
  await app.click("arm p1");
  await app.click("arm gear motor");
  await app.click("arm b1");
  await vi.waitFor(() => expect(imports(app)).toEqual([readOver(BOLT_LINK, null)]));
  // An agent has started something else. This part is still wanted, and takes the place of that.
  await act(() => app.cad.set({ draft: partOf("7", 411, []) }));
  await vi.waitFor(() => expect(imports(app).at(-1)).toEqual(readOver(BOLT_LINK, 411)));
  await act(() => app.cad.set({ draft: partOf("5", 412, []) }));
  await expect.element(sizesCard).toBeVisible();
  expect(imports(app)).toHaveLength(2);
});

it("E4 opens the part when asked right after the click, and does not read it again", async () => {
  await using app = await openRobot(withNew([]));
  using _timers = fakeTimers();
  await app.click("arm p1");
  await expect.element(button("Open part")).toBeEnabled();
  // Not by the mouse, which waits until nothing moves any more.
  await act(() => (button("Open part").element() as HTMLElement).click());
  const opened = [{ threadId: thread.id, url: PLATE_LINK }];
  await vi.waitFor(() => expect(imports(app)).toEqual(opened));
  await expect.element(button("Open part")).toBeEnabled();
  // It is open, and this window has not heard of it yet. The read for the click would be due now.
  await act(() => vi.advanceTimersByTime(1_000));
  await act(() => app.cad.set({ draft: partOf("4", 415, []) }));
  await expect.element(button("Back to Practice robot")).toBeVisible();
  expect(imports(app)).toEqual(opened);
});

it("E11 says beside what holds a part that its sizes are read, and moves nothing", async () => {
  await using app = await openRobot({ ...withNew([]), assembly: withMates() }, 360);
  const answer = Promise.withResolvers<void>();
  app.cad.holdImports(answer.promise);
  await app.click("arm p1");
  await expect.element(button(/^Turns on Bumper/)).toBeVisible();
  const openPart = button("Open part");
  const before = openPart.element().getBoundingClientRect();
  const reading = page.getByText("Reading its sizes");
  await expect.element(reading).toBeVisible();
  expect(openPart.element().getBoundingClientRect()).toEqual(before);
  await shot("robot-mates-reading");
  await act(() => app.cad.set({ draft: partOf("4", 416, []) }));
  answer.resolve();
  await expect.element(sizesCard).toBeVisible();
  await expect.element(reading).not.toBeInTheDocument();
  expect(openPart.element().getBoundingClientRect()).toEqual(before);
});

it("E2 E12 picks another tab with unsent changes and sends both at the revision shown", async () => {
  const first = partOf("7", 421);
  await using app = await openRobot({ ...withNew([]), draft: first });
  await app.click("arm p1");
  await vi.waitFor(() => expect(imports(app)).toEqual([readOver(PLATE_LINK, 421)]));
  const second = {
    ...partOf("4", 422, []),
    documentHistory: { undo: true, redo: false, undoPart: false },
    otherParts: [{ source: first.manifest.source, name: "Arm", count: 3 }],
  };
  await act(() => app.cad.set({ draft: second }));
  await expect.element(sizesCard).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).toHaveAccessibleDescription("3 changes, Arm");
  await shot("assembly-changes-on-another-tab");
  // Alt targets only the selected tab. There is nothing to undo here.
  await sizesCard.getByRole("button", { name: /^Undo/ }).click({ modifiers: ["Alt"] });
  await button(/^Send to Onshape/).click();
  await vi.waitFor(() =>
    expect(sent(app, "apply").at(-1)?.input).toMatchObject({
      revision: 422,
      mergesWhenClean: true,
    }),
  );
});

it("E2 keeps the previous tab if the server cannot preserve its history", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("7", 422, []) });
  app.cad.refuse(new CadRequestError({ reason: "draft-has-edits" }));
  await app.click("arm p1");
  await expect.element(page.getByText(/^Bracket still has steps to undo\./)).toBeVisible();
  expect(imports(app)).toHaveLength(1);
});

it("E2 E9 keeps sizes editable while a send is under way", async () => {
  const draft = partOf("4", 431);
  const batch = batchOf(
    { _tag: "merging" },
    { plan: { source: draft.manifest!.source, draftRevision: 431, operations: CHANGES } },
  );
  await using app = await openRobot({ ...withNew([]), draft, batch });
  await app.click("arm p1");
  await expect.element(sizesCard).toBeVisible();
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  await expect.element(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ })).toBeVisible();
  await act(() => app.cad.set({ draft: partOf("4", 432, []) }));
  await app.click("arm b1");
  await expect.element(page.getByText("4 × Bolt").or(button("Bolt <1>. In Arm."))).toBeVisible();
  // Its turn comes once that is over, and only then.
  const { microversionId } = draft.manifest!.source;
  const state = { _tag: "merged", mergedInto: null, microversionId, unchecked: false } as const;
  await act(() => app.cad.set({ batch: { ...batch, state } }));
  // Not before the part has what was merged.
  await act(() => app.cad.set({ draft: partOf("4", 433, []) }));
  await expect.element(page.getByRole("region", { name: "Merged" })).toBeVisible();
  const synced = (revision: number) => {
    const now = partOf("4", revision, []);
    const after = { ...now.manifest!.source, microversionId: OnshapeMicroversionId.make(id("8")) };
    return { ...now, manifest: { ...now.manifest!, source: after } };
  };
  await act(() => app.cad.set({ draft: synced(434) }));
  await vi.waitFor(() => expect(imports(app)).toEqual([readOver(BOLT_LINK, 434)]));

  // The same once a merge that broke something is cleared away, and not while its branch is there.
  const broken = { ...state, _tag: "merged-broken", problems: [] } as const;
  await app.click(null);
  await act(() => app.cad.set({ batch: { ...batch, state: broken }, draft: synced(435) }));
  await app.click("arm b1");
  await expect.element(page.getByText("4 × Bolt").or(button("Bolt <1>. In Arm."))).toBeVisible();
  const cleared = { ...batch, state: broken, branchWorkspaceId: null };
  await act(() => app.cad.set({ batch: cleared, draft: synced(436) }));
  await vi.waitFor(() => expect(imports(app).at(-1)).toEqual(readOver(BOLT_LINK, 436)));
  expect(imports(app)).toHaveLength(2);
});

it("E5 says why the sizes could not be read, and reads them again on a click", async () => {
  await using app = await openRobot(withNew([]));
  app.cad.refuse(new OnshapeUnavailableError({ maybeSent: false }));
  await app.click("arm p1");
  await expect.element(page.getByText(/^Its sizes could not be read\./)).toBeVisible();
  expect(imports(app)).toHaveLength(1);
  app.cad.refuse(null);
  await button("Try again").click();
  await vi.waitFor(() => expect(imports(app)).toHaveLength(2));
});

it("E8 sends a size that was still being typed", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("4", 441) });
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.04 in");
  await button(/^Send to Onshape/).click();
  await vi.waitFor(() => expect(sent(app, "apply").at(-1)?.input).toMatchObject({ revision: 442 }));
  expect(JSON.stringify(app.cad.draft()?.workingFeatures)).toContain("0.04 in");
});

it("E2 E3 does not take a part back from another window, but does on a click", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("4", 461, []) });
  await app.click("arm p1");
  await expect.element(sizesCard).toBeVisible();
  // Somebody has clicked another part in another window.
  await act(() => app.cad.set({ draft: partOf("5", 462, []) }));
  await expect.element(page.getByText(/^Another part was opened in its place\./)).toBeVisible();
  await act(() => app.cad.set({ draft: partOf("5", 463, []) }));
  expect(imports(app)).toEqual([]);
  await app.click("arm p1");
  await vi.waitFor(() => expect(imports(app)).toEqual([readOver(PLATE_LINK, 463)]));
});

it("E3 gives up a read that nobody wants any more, and not one that has arrived", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("7", 471, []) });
  const answer = Promise.withResolvers<void>();
  app.cad.holdImports(answer.promise);
  await app.click("arm p1");
  await expect.element(page.getByText("Reading its sizes")).toBeVisible();
  await vi.waitFor(() => expect(imports(app)).toHaveLength(1));
  await button("Back to Bracket").click();
  await vi.waitFor(() => expect(app.cad.importsLeft).toEqual([PLATE_LINK]));
  await button("Back to Practice robot").click();
  await app.click("arm b1");
  await vi.waitFor(() => expect(imports(app)).toHaveLength(2));
  // Its features are here before the answer.
  await act(() => app.cad.set({ draft: partOf("5", 472, []) }));
  await expect.element(sizesCard).toBeVisible();
  answer.resolve();
  // That one was answered, or nothing could be read after it.
  await app.click("arm p1");
  await vi.waitFor(() => expect(imports(app)).toHaveLength(3));
  expect(app.cad.importsLeft).toEqual([PLATE_LINK]);
});

it.each([360, 540])("E11 returns to the list from the sizes, %i px", async (width) => {
  const draft = partOf("4", 476, []);
  await using app = await openRobot({ ...withNew([]), draft }, width);
  await app.click("arm p1");
  await expect.element(sizesCard).toBeInViewport({ ratio: 1 });
  await expect.element(list).not.toBeInTheDocument();
  await shot(`robot-part-sizes-${width}`);
  // Another part, straight from the list. A part without features says so.
  await backToParts();
  await list.getByRole("button", { name: "Bumper" }).click();
  const empty = { ...draft, revision: 477, baseFeatures: [], workingFeatures: [] };
  await act(() => app.cad.set({ draft: empty }));
  await expect.element(sizesCard.getByText("This part has no features to change.")).toBeVisible();
});

it("E7 undo and Escape go to what is on screen, the sizes or the placed parts", async () => {
  await using app = await openRobot({ ...withNew(BRACES), draft: partOf("4", 481) });
  await app.click("placed-1");
  await button("Take back").click();
  await vi.waitFor(() => expect(app.cad.placingEdits()).toBe(1));
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const radius = sizesCard.getByRole("textbox", { name: /^Bore lead-in/ });
  await userEvent.fill(radius, "0.05 in");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(482));
  await sizesCard.getByRole("button", { name: "Sizes" }).click();
  await userEvent.keyboard("{Control>}z{/Control}");
  await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(483));
  expect(app.cad.placingEdits()).toBe(1);
  // First the row that is open, then the part.
  await sizesCard.getByRole("button", { name: "Features" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(radius).not.toBeInTheDocument();
  await expect.element(sizesCard).toBeVisible();
  await button("Close").click();
  await page.getByRole("region", { name: /^CAD/ }).element().focus();
  await userEvent.keyboard("{Control>}z{/Control}");
  await vi.waitFor(() => expect(app.cad.placingEdits()).toBe(2));
  expect(app.cad.draft()?.revision).toBe(483);
});

it.each([
  { says: "Send and merge", asks: { reason: "others-changed", names: ["Their fillet"] } as const },
  // Also when the newer draft takes so long that the field no longer waits for it.
  { says: "Merge 3 changes", asks: undefined },
])("E8 $says stops for a size that was still being typed", async ({ says, asks }) => {
  const draft = partOf("4", 491);
  const { source } = draft.manifest!;
  const batch = batchOf(
    { _tag: "ready-to-merge", problems: [] },
    {
      plan: { source, draftRevision: 491, operations: CHANGES },
      ...(asks && { asks }),
    },
  );
  await using app = await openRobot({ ...withNew([]), draft, batch });
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  // The newer draft is on its way when the click comes.
  const arrives = Promise.withResolvers<void>();
  app.cad.holdDrafts(arrives.promise);
  await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.06 in");
  await button(says).click();
  expect(app.cad.draft()?.revision).toBe(492);
  if (asks) arrives.resolve();
  await expect.element(page.getByText("Your newer changes stay in the draft.")).toBeVisible();
  arrives.resolve();
  expect(sent(app, "merge")).toEqual([]);
});

it.each(["chat", "model", "another size", "Escape in chat"])(
  "keeps Send at the click through %s while a field saves",
  async (next) => {
    await using app = await openRobot({ ...withNew([]), draft: partOf("4", 491) });
    await app.click("arm p1");
    await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
    const reply = Promise.withResolvers<void>();
    app.cad.answerSaves(reply.promise);
    await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.06 in");
    {
      using _timers = fakeTimers();
      await button(/^Send to Onshape/).click();
      await act(() => vi.advanceTimersByTimeAsync(50));
    }
    if (next === "model") {
      await page
        .getByRole("region", { name: /^CAD/ })
        .element()
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await app.click(null);
    } else if (next === "another size") {
      await sizesCard.getByRole("button", { name: /^Plate 0/ }).click();
      await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Plate Depth/ }), "0.32 in");
      await userEvent.keyboard("{Enter}");
    } else {
      await page.getByTestId("composer-editor").click();
      await userEvent.keyboard(next === "chat" ? "next edit" : "{Escape}");
    }
    expect(sent(app, "apply")).toEqual([]);
    reply.resolve();
    await vi.waitFor(() =>
      expect(sent(app, "apply")).toMatchObject([
        { input: { revision: 492, mergesWhenClean: true } },
      ]),
    );
    if (next === "another size")
      await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(493));
    await expect.element(page.getByText(/nothing was sent/)).not.toBeInTheDocument();
  },
);

it("E8 keeps the next Send disabled while its click saves the size", async () => {
  const draft = partOf("4", 491);
  const batch = batchOf(
    { _tag: "checking" },
    {
      agreed: {},
      plan: { source: draft.manifest.source, draftRevision: 490, operations: CHANGES },
    },
  );
  await using app = await openRobot({ ...withNew([]), draft, batch });
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const reply = Promise.withResolvers<void>();
  app.cad.answerSaves(reply.promise);
  await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.06 in");
  const queue = button("Send to Onshape and merge");
  await queue.click();
  await expect.element(queue).toBeDisabled();
  reply.resolve();
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([
      { input: { queueAfter: batch.batchId, revision: 492 } },
    ]),
  );
  await expect.element(page.getByText(/nothing was sent/)).not.toBeInTheDocument();
});

it("E8 sends what an undo leaves, and nothing when the undo is refused", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("4", 501, []) });
  const arrives = Promise.withResolvers<void>();
  app.cad.holdVersions(arrives.promise);
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const radius = sizesCard.getByRole("textbox", { name: /^Bore lead-in/ });
  for (const [size, revision] of [
    ["0.05 in", 502],
    ["0.06 in", 503],
  ] as const) {
    await userEvent.fill(radius, size);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(revision));
  }
  const undo = sizesCard.getByRole("button", { name: /^Undo/ });
  await undo.click();
  await button(/^Send to Onshape/).click();
  await expect.element(button(/^Send to Onshape/)).toBeDisabled();
  expect(sent(app, "apply")).toEqual([]);
  arrives.resolve();
  await vi.waitFor(() => expect(sent(app, "apply")).toHaveLength(1));
  expect(sent(app, "apply")[0]?.input).toMatchObject({ revision: 504 });
  expect(JSON.stringify(app.cad.draft()?.workingFeatures)).toContain("0.05 in");

  app.cad.refuseSaves(true);
  const answer = Promise.withResolvers<void>();
  app.cad.answerSaves(answer.promise);
  await undo.click();
  await button(/^Send to Onshape/).click();
  answer.resolve();
  await expect.element(page.getByText(/^An edit was not saved/)).toBeVisible();
  expect(sent(app, "apply")).toHaveLength(1);
});

it("E8 does not go on with a send that an undo has just outdated", async () => {
  const draft = partOf("4", 510);
  await using app = await openRobot({ ...withNew([]), draft });
  const arrives = Promise.withResolvers<void>();
  app.cad.holdVersions(arrives.promise);
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.05 in");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(511));
  const { source } = draft.manifest!;
  const batch = batchOf(
    { _tag: "interrupted", during: "applying" },
    { plan: { source, draftRevision: 511, operations: CHANGES } },
  );
  await act(() => app.cad.set({ batch }));
  await sizesCard.getByRole("button", { name: /^Undo/ }).click();
  await button("Check and continue").click();
  arrives.resolve();
  await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(512));
  await expect.element(button("Check and continue")).not.toBeInTheDocument();
  expect(sent(app, "apply")).toEqual([]);
});

it("E8 does not send an undo that came too late and that nobody sees yet", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("4", 520) });
  const arrives = Promise.withResolvers<void>();
  app.cad.holdVersions(arrives.promise);
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.05 in");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(521));
  await sizesCard.getByRole("button", { name: /^Undo/ }).click();
  const send = button(/^Send to Onshape/);
  {
    using _timers = fakeTimers();
    await act(() => (send.element() as HTMLElement).click());
    await act(() => vi.advanceTimersByTimeAsync(16_000));
  }
  await expect.element(page.getByText(/^An edit was not saved/)).toBeVisible();
  await act(() => app.cad.set({ isSilent: true }));
  arrives.resolve();
  await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(522));
  await send.click();
  await vi.waitFor(() => expect(sent(app, "apply")).toHaveLength(1));
  expect(sent(app, "apply")[0]?.input).toMatchObject({ revision: 521 });
});

it("E5 says when nobody knows of a last send, for which no other part is opened", async () => {
  const world = { ...withNew([]), batchUnreadableIn: batchless.id };
  await using app = await openRobot(world, 760, batchless);
  await app.click("arm p1");
  await expect.element(page.getByRole("alert").getByText(/on this computer/)).toBeVisible();
  expect(imports(app)).toEqual([]);
  await act(() => app.cad.set({ batchUnreadableIn: null }));
  await button("Try again").click();
  await vi.waitFor(() => expect(imports(app)).toHaveLength(1));
});

it("E9 keeps sizes editable while a merge is asked for, whichever view is open", async () => {
  const draft = partOf("4", 495);
  const { source } = draft.manifest!;
  const batch = batchOf(
    { _tag: "ready-to-merge", problems: [] },
    { plan: { source, draftRevision: 495, operations: CHANGES } },
  );
  await using app = await openRobot({ ...withNew([]), draft, batch });
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const radius = page.getByRole("textbox", { name: /^Bore lead-in/ });
  await expect.element(radius).toBeVisible();
  const answer = Promise.withResolvers<void>();
  app.cad.holdMerges(answer.promise);
  await button("Merge 3 changes").click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(radius).toBeVisible();
  // The batch does not say so yet.
  await act(() => app.cad.set({ batch }));
  await button("Back to Bracket").click();
  await button("5 features").click();
  const row = sizesCard.getByRole("button", { name: /^Bore lead-in/ });
  await row.click();
  await expect.element(radius).toBeVisible();
  app.cad.refuse(new CadRequestError({ reason: "batch-changed" }));
  answer.resolve();
  await expect.element(radius).toBeVisible();
});

it("E9 still edits sizes when the send is ready again on another branch, without an answer", async () => {
  const draft = partOf("4", 499);
  const { source } = draft.manifest!;
  const batch = batchOf(
    { _tag: "ready-to-merge", problems: [] },
    { plan: { source, draftRevision: 499, operations: CHANGES } },
  );
  await using app = await openRobot({ ...withNew([]), draft, batch });
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const radius = page.getByRole("textbox", { name: /^Bore lead-in/ });
  await expect.element(radius).toBeVisible();
  const answer = Promise.withResolvers<void>();
  app.cad.holdMerges(answer.promise);
  await button("Merge 3 changes").click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(radius).toBeVisible();
  // Main had moved. The news between the two was for another chat.
  const checkedBranch = OnshapeMicroversionId.make(id("f"));
  await act(() => app.cad.set({ batch: { ...batch, checkedBranch } }));
  await expect.element(radius).toBeVisible();
  answer.resolve();
  // The fake server reads the current batch after the hold. Keep it until that read.
  await vi.waitFor(() => expect(sent(app, "merge")).toHaveLength(1));
});

it("E5 says once when the draft of a part cannot be read, and reads it on a click", async () => {
  await using app = await openRobot({ ...withNew([]), draft: partOf("4", 497) });
  await app.click("arm p1");
  await expect.element(sizesCard).toBeVisible();
  {
    using _broken = answerRpc(CAD_WS_METHODS.readDraft, () =>
      Effect.fail(new CadRequestError({ reason: "storage-failed" })),
    );
    await act(() => app.cad.set({ draft: partOf("4", 498, []) }));
    await expect.element(page.getByRole("alert").getByText(/on this computer/)).toBeVisible();
  }
  await button("Try again").click();
  await expect.element(sizesCard).toBeVisible();
});

it.each(["60 mm", "65 mm"])(
  "keeps a shared field open while the sent size becomes Main (%s)",
  async (now) => {
    const elementId = OnshapeElementId.make(id("b"));
    const copy = (revision: number, expression: string) => {
      const sizes = {
        elementId,
        name: "Sizes",
        variables: [{ name: "span", type: "LENGTH", expression, value: "0.04 meter" }],
      };
      return {
        ...partOf("4", revision, []),
        variableStudios: [sizes],
        variableTables: [{ variableStudioReference: { referenceElementId: elementId }, ...sizes }],
      };
    };
    const draft = {
      ...copy(451, "40 mm"),
      variableChanges: [{ elementId, name: "span", expression: "60 mm" }],
    };
    await using app = await openRobot({ ...withNew([]), draft });
    await app.click("arm p1");
    const field = sizesCard.getByLabelText("#span Value");
    await expect.element(field).toHaveValue("60 mm");
    await userEvent.fill(field, "40 mm");
    await act(() => app.cad.set({ draft: copy(452, now) }));
    await expect.poll(() => app.cad.draft()?.revision).toBe(452);
    await expect.element(field).toHaveValue("40 mm");
    await userEvent.keyboard("{Enter}");
    if (now === "65 mm") {
      await expect
        .element(sizesCard.getByRole("alert"))
        .toMatchTextContent(/This changed to 65 mm/);
      await expect.element(field).toHaveValue("40 mm");
      expect(app.cad.draft()?.variableChanges).toEqual([]);
      await userEvent.keyboard("{Escape}");
      await expect.element(field).not.toBeInTheDocument();
    } else {
      await expect
        .poll(() => app.cad.draft()?.variableChanges)
        .toEqual([{ elementId, name: "span", expression: "40 mm" }]);
    }
  },
);

it("E1 changes a value that other parts use too, and says so", async () => {
  const elementId = OnshapeElementId.make(id("b"));
  const sizes = {
    elementId,
    name: "Sizes",
    variables: [{ name: "span", type: "LENGTH", expression: "80 mm", value: "0.08 meter" }],
  };
  const table = { variableStudioReference: { referenceElementId: elementId }, ...sizes };
  const draft = { ...partOf("4", 451, []), variableStudios: [sizes], variableTables: [table] };
  await using app = await openRobot({ ...withNew([]), draft });
  await app.click("arm p1");
  await button(/^All sizes/).click();
  await sizesCard
    .getByRole("region", { name: "Sizes" })
    .getByRole("button", { name: "Sizes" })
    .click();
  await expect
    .element(page.getByRole("tooltip").getByText("Other Part Studios may use it too."))
    .toBeVisible();
  // A slow sibling scan can finish without the draft revision changing.
  await act(() =>
    app.cad.set({ draft: { ...draft, variableStudios: [{ ...sizes, usedBy: ["Cover"] }] } }),
  );
  await expect
    .element(page.getByRole("tooltip").getByText("Also available in Cover"))
    .toBeVisible();
  await userEvent.fill(sizesCard.getByLabelText("#span Value"), "100 mm");
  await userEvent.keyboard("{Enter}");
  const change = { elementId, name: "span", expression: "100 mm" };
  await vi.waitFor(() => expect(app.cad.draft()?.variableChanges).toEqual([change]));
  await expect.element(page.getByRole("img", { name: "1 change" })).toBeVisible();
  await shot("robot-shared-size");
});

it("R5.14 finds the row of a picked piece in a group that is lit up, or behind a search", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  await list.getByRole("button", { name: "Arm 7" }).click();
  await app.click("arm p1");
  const row = (name: string) => list.getByRole("button", { name, exact: true });
  await backToParts();
  await expect.element(row("Arm plate <1>")).toHaveAttribute("aria-pressed", "true");
  await list.getByRole("searchbox").fill("motor");
  await expect.element(row("Arm plate <1>")).not.toBeInTheDocument();
  await app.click("arm p2");
  await backToParts();
  await expect.element(row("Arm plate <2>")).toHaveAttribute("aria-pressed", "true");
  await expect.element(list.getByRole("searchbox")).toHaveValue("");

  // The same part once more, whose row is hidden again.
  await list.getByRole("searchbox").fill("motor");
  await app.click("arm p2");
  await backToParts();
  await expect.element(row("Arm plate <2>")).toBeVisible();
  await list.getByRole("button", { name: "Close Arm" }).click();
  await expect.element(row("Arm plate <2>")).not.toBeInTheDocument();
  await app.click("arm p2");
  await backToParts();
  await expect.element(row("Arm plate <2>")).toBeVisible();
});

it("R5.18 finds one copy by its number among those alike", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  await list.getByRole("searchbox").fill("bolt <3>");
  await list.getByRole("button", { name: "Bolt <3>" }).click();
  expect(app.asked.lit).toEqual(["arm b3"]);
  await backToParts();
  await list.getByRole("searchbox").fill("bolt");
  await expect.element(list.getByRole("button", { name: "Bolt 4" })).toBeVisible();
});

it("R5.15 says that the newest robot is still on its way to the screen", async () => {
  await using app = await openRobot({ assembly: robot() });
  await expect.element(robotSource).toBeVisible();
  const after = robot();
  await act(() => useLate.setState({ late: after.status.robot!.modelId }));
  await act(() => app.cad.set({ assembly: after }));
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  await expect.element(page.getByText("Onshape Main")).not.toBeInTheDocument();
  await act(() => useLate.setState({ late: null }));
  await expect.element(page.getByText("Onshape Main")).toBeVisible();
});

it("R5.16 a view that was turned while the next file loads stays", async () => {
  const { status, pieces } = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"] });
  const grown = (modelId: string) => ({
    assembly: {
      pieces,
      status: { ...status, robot: { ...status.robot!, modelId, isWhole: false } },
    },
  });
  await using app = await openRobot(grown("one"));
  await openParts();
  await act(() => useLate.setState({ late: "two" }));
  await act(() => app.cad.set(grown("two")));
  app.turn();
  await act(() => useLate.setState({ late: null }));
  await vi.waitFor(() => expect(app.asked.mode).toBe("part"));
  expect(app.asked.fits).toBe(0);
});

it("R5.18 counts only what is loaded, and offers Onshape after a block", async () => {
  const stoppedBy = new OnshapeBlockedError({ reason: "blocked" });
  const shapes = ["failed", "failed", "failed"] as const;
  await using app = await openRobot({ assembly: robot({ shapes, robot: null, stoppedBy }) });
  const alert = page.getByRole("alert");
  await expect.element(alert).toMatchTextContent(/3 kinds of parts could not be loaded\./);
  await expect.element(alert).not.toMatchTextContent(/Nothing in this assembly/);
  await expect.element(button("Open Onshape")).toBeVisible();
  app.cad.refuse(stoppedBy);
  await button("Try again").click();
  await expect.element(page.getByText(/Could not sync\./)).toBeVisible();
  await expect.element(button("Open Onshape")).toBeVisible();
});

it("R5.19 finds the row of a new part that was clicked before the list had it", async () => {
  const before = robot();
  await using app = await openRobot({ assembly: before });
  await openParts();
  const after = robot({}, [
    ...PIECES.slice(0, 5),
    piece("arm gear hub", "Hub <1>", PLATE),
    ...PIECES.slice(5),
  ]);
  await act(() => app.cad.set({ assembly: { ...after, pieces: before.pieces } }));
  await app.click("arm gear hub");
  const hub = list.getByRole("button", { name: "Hub", exact: true });
  await expect.element(hub).not.toBeInTheDocument();
  await act(() => app.cad.set({ assembly: robot(after.status, after.pieces.assembly.pieces) }));
  await backToParts();
  await expect.element(hub).toHaveAttribute("aria-pressed", "true");
  expect(app.asked.lit).toEqual(["arm gear hub"]);
});

it("R6.9 a failed opening stays on screen when the robot has loaded meanwhile", async () => {
  const { status, pieces } = robot({ isLoading: true, shapes: ["ready", "waiting", "waiting"] });
  await using app = await openRobot({ assembly: { status, pieces } });
  await openParts();
  await app.click("bumper");
  app.cad.refuse(new OnshapeBlockedError({ reason: "blocked" }));
  await button("Open part").click();
  await expect.element(page.getByText(/Could not open the part\./)).toBeVisible();
  const shapes = ["ready", "ready", "ready"] as const;
  await act(() =>
    app.cad.set({ assembly: { pieces, status: { ...status, shapes, isLoading: false } } }),
  );
  await expect.element(robotSource).toBeVisible();
  await expect.element(page.getByText(/Could not open the part\./)).toBeVisible();
});

it("R6.10 asks about versions that undo leads to, also when nothing is picked by then", async () => {
  await using app = await openRobot({ assembly: robot(), draft: partOf("7", 321, []) });
  await openParts();
  await app.click("bumper");
  app.cad.refuse(new CadRequestError({ reason: "draft-has-edits" }));
  await button("Open part").click();
  await app.click(null);
  await expect.element(dialog.getByText("Open Bumper and drop your changes?")).toBeVisible();
  await expect.element(button("Open part")).not.toBeInTheDocument();
});

it("R6.13 says why, when an agent has started a part that nobody has seen yet", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  await app.click("bumper");
  app.cad.refuse(new CadRequestError({ reason: "draft-has-edits" }));
  await button("Open part").click();
  await expect.element(page.getByText(/Could not open the part\./)).toBeVisible();
  await expect.element(dialog).not.toBeInTheDocument();
});

it("R6.11 leads to the open part when the robot's list cannot be read", async () => {
  const { status } = robot();
  // One of its own, as the app keeps a list that it could read once.
  const other = threadWithHistory("thread-unreadable", 1);
  await using _app = await openRobot(
    { assembly: { status, pieces: null }, draft: partOf("7", 331) },
    760,
    other,
  );
  await expect.element(page.getByText("The CAD panel could not open")).toBeVisible();
  await button("Back to Bracket").click();
  await expect.element(button("Back to Practice robot")).toBeVisible();
});

it("R6.12 leads from one to the other where nothing more can be saved", async () => {
  await using app = await openRobot({ assembly: robot(), draft: partOf("7", 341) });
  const save = Storage.prototype.setItem;
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key.startsWith("t3code:cad-view:")) throw new DOMException("Full", "QuotaExceededError");
    save.call(this, key, value);
  });
  app.defer(() => full.mockRestore());
  await button("Back to Bracket").click();
  await button("Back to Practice robot").click();
  await openParts();
});

/** What an agent reads of the chips in the chat box. */
const asked = () =>
  (
    useComposerDraftStore.getState().draftsByThreadKey[
      scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id))
    ]?.threadContexts ?? []
  )
    // A record outside the schema would make the server refuse the whole message.
    .map((record) => decodeCadContext(record))
    .map((record) => formatCadSelection(record, record.label));

it("R7.10 R7.11 R7.12 asks about one copy, several alike, and a bought part", async () => {
  await using app = await openRobot({ assembly: robot() });
  await openParts();
  const robotLine = `assembly: "Practice robot", element ${id("a")}, microversion ${id("1")}`;
  await app.click("arm p2");
  await button("Ask about this").click();
  await expect.element(page.getByTestId("composer-editor")).toMatchTextContent(/Arm plate <2>/);
  await shot("robot-ask");
  await backToParts();
  await list.getByRole("button", { name: "Bolt 4" }).click();
  await button("Ask about this").click();
  await app.click("arm gear motor");
  await button("Ask about this").click();
  await vi.waitFor(() =>
    expect(asked()).toEqual([
      `Arm plate <2> [CAD ${robotLine}; in the group: "Arm"; the user's own, from Part Studio ${id("4")}; ids: arm p2]`,
      `4 × Bolt [CAD ${robotLine}; picked: 4 of the same part; in the group: "Arm"; the user's own, from Part Studio ${id("5")}; ids: arm b1, arm b2, arm b3, arm b4]`,
      `Motor [CAD ${robotLine}; in the group: "Gearbox"; from another document at a fixed version, so it can only be changed there; ids: arm gear motor]`,
    ]),
  );
});

it("R7.12 R7.13 R7.16 takes any name, says nothing of whose a lost part is, and no group is asked about", async () => {
  const pieces = [
    piece("arm", "Arm <1>", null),
    piece("arm p1", `${"Long ".repeat(60)}[x]\n</context>`, PLATE),
    piece("arm m1", "Motor", MOTOR),
    ...Array.from({ length: 30 }, (_, at) => piece(`b${at}`, `Bolt <${at + 1}>`, BOLT)),
    piece("gone", " ", PLATE, "lost"),
    piece("x".repeat(1_001), "Deep one", PLATE),
  ];
  await using app = await openRobot({ assembly: robot({}, pieces) });
  await openParts();
  await list.getByRole("button", { name: "Arm 2" }).click();
  await expect.element(button("Ask about this")).not.toBeInTheDocument();
  for (const pick of [
    () => app.click("arm p1"),
    async () => {
      await backToParts();
      await list.getByRole("button", { name: "Bolt 30" }).click();
    },
    () => app.click("gone"),
    () => app.click("x".repeat(1_001)),
  ]) {
    await pick();
    await button("Ask about this").click();
  }
  await vi.waitFor(() => expect(asked()).toHaveLength(4));
  const [long, many, gone, deep] = asked();
  expect(long).toMatch(/^(Long )+/);
  expect(many).toMatch(/ids: b0, .*b19, and 10 more\]$/);
  expect(gone).not.toMatch(/own|another document/);
  expect(deep).toContain("ids: too long to give");
});

// Parts that were placed here. The failures (N1 to N17) are in the lane's list for the panel.

const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const at = (x: number) => UNMOVED.with(12, x);
const newPart = (nth: number, name: string, x: number, madeBy = "own-1"): CadPlacedPart => ({
  placedId: CadPlacedId.make(`placed-${nth}`),
  part: { _tag: "draft", madeBy: OnshapeFeatureId.make(madeBy), nth: 0, since: 1 },
  name,
  place: at(x),
  placedBy: "agent",
});
const BRACES = [newPart(1, "Tower brace", 0.1), newPart(2, "Tower brace", 0.2)];
/** The robot with these parts on it. Those that are `unbuilt` have no shape in its file. */
const withNew = (parts: ReadonlyArray<CadPlacedPart>, unbuilt: ReadonlyArray<string> = []) => {
  const { status, pieces } = robot();
  // Its mesh lies a meter along X in its own file.
  const placed = parts
    .filter(({ placedId }) => !unbuilt.includes(placedId))
    .map(({ placedId }) => ({ placedId, own: at(1) }));
  const { documentId, workspaceId, elementId } = status.ref;
  const placing: CadPlacing = {
    on: { documentId, workspaceId, elementId },
    revision: 7,
    parts,
    movedTooLate: [],
    canUndo: false,
    canRedo: false,
  };
  return {
    assembly: { pieces, status: { ...status, robot: { ...status.robot!, placed } } },
    placing,
  };
};
const card = (name: string) =>
  page
    .getByRole("status")
    .filter({ hasText: name })
    .filter({ has: button(/New, not in Onshape\./) });

it("N1 N2 N8 N9 new parts stand out, and the robot comes back with one click and stays", async () => {
  const world = withNew(BRACES);
  {
    await using app = await openRobot(world);
    await expect.element(badge(2)).toBeVisible();
    await expect.element(badge(2)).toHaveTextContent("+2");
    await badge(2).hover();
    await expect
      .element(badge(2))
      .toHaveAccessibleDescription("2 new parts, only on this computer. Fit isn't checked.");
    const rail = page.getByRole("toolbar", { name: "Model tools" });
    await expect
      .element(rail.getByRole("button", { name: "Show the assembly" }))
      .not.toHaveAttribute("data-pressed");
    expect(app.asked.focus).toEqual({ clear: ["placed-1", "placed-2"] });
    expect(app.asked.places?.get("placed-2")?.[12]).toBeCloseTo(1.2);
    // On top of the list, and counted with the others.
    await openParts();
    expect(rows().slice(0, 1)).toEqual(["Tower brace <1>Tower brace <2>"]);
    await expect
      .element(list.getByRole("button", { name: "Tower brace <1>" }))
      .toHaveAccessibleDescription("New, not in Onshape.");
    await expect.element(list.getByRole("searchbox", { name: "Search 12 parts" })).toBeVisible();
    await shot("robot-new-parts");

    await app.click("placed-2");
    await expect.element(list).not.toBeInTheDocument();
    await expect.element(card("Tower brace <2>")).toBeVisible();
    const detail = "Tower brace <2>. New, not in Onshape. Placed by the agent.";
    await expect.element(button(detail)).toHaveTextContent("Tower brace <2>");
    await expect.element(page.getByText(/Placed by the agent\./)).not.toBeInTheDocument();
    await button(detail).hover();
    await expect.element(page.getByRole("tooltip")).toHaveTextContent(detail);
    await page.getByTestId("composer-editor").hover();
    await expect.element(button("Open part")).not.toBeInTheDocument();
    await shot("robot-new-picked");

    await button("Show the assembly").click();
    expect(app.asked.focus).toBeNull();
    await expect
      .element(rail.getByRole("button", { name: "Fade the assembly" }))
      .toHaveAttribute("data-pressed");
    await shot("robot-new-whole");
  }
  {
    // It stays so for these parts, also when the panel opens again.
    await using app = await openRobot(world, 760, thread, true);
    await expect.element(button("Fade the assembly")).toBeVisible();
    expect(app.asked.focus).toBeNull();
    const { placing } = world;
    await act(() =>
      app.cad.set({ ...withNew([]), placing: { ...placing, revision: 8, parts: [] } }),
    );
    await expect.element(robotSource).toBeVisible();
    expect(app.asked.places).toBeNull();
    // The next ones stand out again.
    await act(() => app.cad.set({ ...withNew(BRACES), placing: { ...placing, revision: 9 } }));
    await expect.element(button("Show the assembly")).toBeVisible();
    expect(app.asked.focus).toEqual({ clear: ["placed-1", "placed-2"] });
    await button("Show the assembly").click();
    await expect.element(button("Fade the assembly")).toBeVisible();
  }
  {
    // Also when the last ones went while nobody looked.
    await using app = await openRobot(withNew([]), 760, thread, true);
    await expect.element(robotSource).toBeVisible();
    await act(() =>
      app.cad.set({ ...withNew(BRACES), placing: { ...world.placing, revision: 8 } }),
    );
    await expect.element(button("Show the assembly")).toBeVisible();
  }
});

it("N6 N7 takes back the picked piece only, and brings it back", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  await button("Take back").click();
  await expect.element(card("Tower brace")).not.toBeInTheDocument();
  await expect.element(badge(1)).toBeVisible();
  expect(app.asked.focus).toEqual({ clear: ["placed-2"] });
  const tools = page.getByRole("toolbar", { name: "Model tools" }).element();
  await openParts();
  expect(tools.getBoundingClientRect().right).toBeLessThan(
    list.element().getBoundingClientRect().left,
  );
  expect(button("Views").element().getBoundingClientRect().bottom).toBeLessThan(
    button("Undo placing").element().getBoundingClientRect().top,
  );
  await button("Undo placing").click();
  await expect.element(badge(2)).toBeVisible();
  await expect.element(button("Undo placing")).toBeDisabled();
  expect(page.getByText(/was moved here after you sent it/).elements()).toEqual([]);
  await button("Redo placing").click();
  await expect.element(badge(1)).toBeVisible();
});

it("N4 N5 an edit on an old list is refused and says so, and quick ones follow each other", async () => {
  const parts = [...BRACES, newPart(3, "Hook", 0.3, "own-2")];
  await using app = await openRobot(withNew(parts));
  await app.click("placed-1");
  const first = button("Take back");
  await expect.element(first).toBeVisible();
  // Two clicks before any answer: the second one is about a part that is gone by then.
  await act(async () => {
    (first.element() as HTMLElement).click();
    (first.element() as HTMLElement).click();
  });
  await expect.element(badge(2)).toBeVisible();
  expect(page.getByText(/changed a moment ago/).elements()).toEqual([]);

  // An agent was faster, and the panel has not heard of it.
  app.cad.refuseNextPlacing();
  await app.click("placed-3");
  await button("Take back").click();
  await expect
    .element(page.getByText("The new parts changed a moment ago. Look at them and try again."))
    .toBeVisible();
  await button("Take back").click();
  await expect.element(badge(1)).toBeVisible();
  await expect.element(page.getByText(/changed a moment ago/)).not.toBeInTheDocument();
});

it("N3 N10 without a shape for any of them the robot does not fade, and the list says why", async () => {
  await using app = await openRobot(withNew(BRACES, ["placed-1", "placed-2"]));
  await expect.element(badge(2)).toBeVisible();
  expect(app.asked.focus).toBeNull();
  await expect.element(button("Show the assembly")).not.toBeInTheDocument();
  await openParts();
  await list.getByRole("button", { name: /^Tower brace <1>/ }).click();
  await shot("robot-new-unbuilt");
  await expect.element(card("Tower brace <1>").getByText(/^Not drawn now\./)).toBeVisible();
});

it("says that the model is behind while the robot from before a sync still shows what was taken back", async () => {
  const world = withNew(BRACES);
  const { status, pieces } = world.assembly;
  const revision = status.revision + 1;
  await using app = await openRobot({
    placing: world.placing,
    assembly: {
      pieces: { ...pieces, revision },
      status: { ...status, revision, shapes: ["waiting", "ready", "ready"] },
    },
  });
  await expect.element(badge(2)).toBeVisible();
  const behind = page.getByText(
    "The last changes to the new parts are drawn once the assembly has loaded.",
  );
  expect(behind.elements()).toEqual([]);
  await app.click("placed-1");
  await button("Take back").click();
  await expect.element(behind).toBeVisible();
  await app.click("placed-2");
  await button("Take back").click();
  await expect.element(button(/new parts?, only on this computer/)).not.toBeInTheDocument();
  await expect.element(behind).toBeVisible();
  expect(page.getByText("Onshape Main").elements()).toEqual([]);
  // Also of the same sync, such as after one that was cut off, and until the new file is there.
  await act(() => app.cad.set({ assembly: world.assembly }));
  await expect.element(behind).toBeVisible();
  await act(() => app.cad.set({ assembly: withNew([]).assembly }));
  await expect.element(behind).not.toBeInTheDocument();
  await expect.element(page.getByText("Onshape Main")).toBeVisible();
});

it("brings a part back also when nothing else has a shape", async () => {
  const { assembly, placing } = withNew([newPart(1, "Tower brace", 0.1)]);
  await using app = await openRobot({ assembly, placing });
  await app.click("placed-1");
  await button("Take back").click();
  const { status } = assembly;
  await act(() => app.cad.set({ assembly: { ...assembly, status: { ...status, robot: null } } }));
  await expect.element(button("Undo placing")).toBeVisible();
  await button("Undo placing").click();
  await expect.element(badge(1)).toBeVisible();
});

it("says that the new parts cannot be read, keeps those it knows, and tries again", async () => {
  await using app = await openRobot(withNew(BRACES));
  await expect.element(badge(2)).toBeVisible();
  await act(() => app.cad.set({ isPlacingUnreadable: true }));
  const retry = button("Try again");
  await expect.element(retry).toBeVisible();
  await expect.element(badge(2)).toBeVisible();
  await act(() => app.cad.set({ isPlacingUnreadable: false }));
  await retry.click();
  await expect.element(retry).not.toBeInTheDocument();
});

it("N1 closes the robot controls when the part is shown instead", async () => {
  await using app = await openRobot({ ...withNew(BRACES), draft: draftOf(CHANGES, 4) });
  await expect.element(badge(2)).toBeVisible();
  expect(app.asked.focus).not.toBeNull();
  await button(/^Back to /).click();
  await expect.element(badge(2)).not.toBeInTheDocument();
  await expect.element(button("Back to Practice robot")).toBeVisible();
});

it("15 the list makes way for a part that was placed under it", async () => {
  await using app = await openRobot({ ...withNew([]), bought: [LOADED] }, 760, buyer);
  await openParts();
  await list.getByRole("button", { name: /^Gear 20T/ }).click();
  const { left, top } = list.element().getBoundingClientRect();
  const { x, y } = app.viewer.canvas.getBoundingClientRect();
  vi.spyOn(app.viewer, "project").mockReturnValue({ x: left - x + 40, y: top - y + 60 });
  await button("Place it myself").click();
  await expect.element(card("Gear 20T")).toBeVisible();
  await expect.element(list).not.toBeInTheDocument();
});

it("N8 the list stays for a link that nobody has loaded yet", async () => {
  await using app = await openRobot({ ...withNew([]), bought: [LOADED] }, 760, buyer);
  await openParts();
  await list.getByRole("button", { name: /^Gear 20T/ }).click();
  await button("Add a bought part").click();
  const field = page.getByRole("textbox", { name: "Link of a bought part" });
  await field.fill("https://cad.onshape.com/documents/9");
  const { left, top } = list.element().getBoundingClientRect();
  const { x, y } = app.viewer.canvas.getBoundingClientRect();
  vi.spyOn(app.viewer, "project").mockReturnValue({ x: left - x + 40, y: top - y + 60 });
  await button("Place it myself").click();
  await expect.element(card("Gear 20T")).toBeVisible();
  await expect.element(field).toHaveValue("https://cad.onshape.com/documents/9");
});

it("N6 N10 the parts without a shape are all in the list, whatever hid them", async () => {
  const lacking = PIECES.filter(({ kind, state }) => kind === "part" && state === "shown");
  const ids = lacking.map(({ path }) => path.join(" "));
  const { status, pieces } = robot();
  const assembly = { pieces, status: { ...status, robot: { ...status.robot!, missing: ids } } };
  const world = sendable(BRACES);
  await using app = await openRobot({ ...world, assembly });
  const show = button("Show in the list");
  await expect.element(show).toBeVisible();
  // A search opens a group only for as long as it is there. The motor is the only one in its group.
  await openParts();
  await page.getByRole("searchbox").fill("motor");
  await button("Measure").click();
  await show.click();
  await expect.element(page.getByRole("searchbox")).toHaveValue("");
  await vi.waitFor(() => expect(new Set(app.asked.lit)).toEqual(new Set(ids)));
  await expect.element(list.getByRole("button", { name: /^Motor/ })).toBeVisible();
  await expect.element(list.getByRole("button", { name: /^Bolt/ }).first()).toBeVisible();
});

it("N10 shares the panel with a send and wraps a long note", async () => {
  const world = sendable(BRACES);
  const { status, pieces } = world.assembly;
  const assembly = {
    pieces,
    status: { ...status, robot: { ...status.robot!, missing: ["bumper"] } },
  };
  const movedTooLate = [newPart(1, "Tower brace", 0.4)];
  const placing = { ...world.placing, movedTooLate };
  await using app = await openRobot({ ...world, assembly, placing }, 360);
  await expect.element(button("Show in the list")).toBeVisible();
  const note = page.getByText(/was moved here after you sent it/);
  await expect.element(note).toBeVisible();
  expect(note.element().getBoundingClientRect().width).toBeGreaterThan(200);
  await shot("robot-notes-narrow");
  await act(() => app.cad.set({ batch: sentBatch(world) }));
  // The list shares the panel with Send, so the note's action can stay available.
  await button("Show in the list").click();
  await expect.element(list).toBeVisible();
  await expect.element(button(/^Merge/)).toBeVisible();
});

it("says that a move came too late for its merge, until the user has read it", async () => {
  const world = withNew([]);
  const late = [newPart(1, "Tower brace", 0.4)];
  await using app = await openRobot({
    ...world,
    placing: { ...world.placing, movedTooLate: late },
  });
  await expect
    .element(page.getByText(/^Tower brace was moved here after you sent it\./))
    .toBeVisible();
  await shot("robot-new-too-late");
  await expect.element(page.getByRole("link", { name: "Open in Onshape" })).toBeVisible();
  await shot("robot-moved-late");
  await button("Got it").click();
  await expect.element(page.getByText(/was moved here after you sent it/)).not.toBeInTheDocument();
  expect(app.asked.focus).toBeNull();
});

it("asks the agent about a new part by the id that it can move", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-2");
  await button("Ask about this").click();
  const [line] = asked();
  expect(line).toContain("so cad_place can move it or take it back");
  expect(line).toContain("ids: placed-2");
});

const slider = (name: string) => page.getByRole("slider", { name: `Move ${name}`, exact: true });
const placeOf = (app: { readonly asked: { readonly places: CadPlaces | null } }, partId: string) =>
  app.asked.places
    ?.get(partId)
    ?.slice(12, 15)
    .map((side) => Math.round(side * 1_000));
/** Drags with the mouse in some steps, and hands over before it ends. */
const drag = async (
  arrow: Element,
  by: { readonly x: number; readonly y: number },
  before?: () => unknown,
  { steps = 2, end = "pointerup" } = {},
) => {
  const at = { pointerId: 1, button: 0, bubbles: true };
  const send = (type: string, share: number, buttons = 1) =>
    act(() =>
      arrow.dispatchEvent(
        new PointerEvent(type, {
          ...at,
          buttons,
          clientX: 100 + by.x * share,
          clientY: 100 + by.y * share,
        }),
      ),
    );
  arrow.setPointerCapture = () => {};
  await send("pointerdown", 0);
  for (let step = 1; step <= steps; step++) await send("pointermove", step / steps);
  await before?.();
  await send(end, 1, 0);
};
const moved = (name: string) =>
  page.getByRole("textbox", { name: `Moved ${name}, in millimeters`, exact: true });

it("N4 N11 drags a picked part along an arrow, and types the exact number", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  // Its middle is a meter along X from its origin, which is at 100 mm.
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]));
  const up = slider("Up");
  await expect.element(up).toBeVisible();
  // The one that points at the user cannot be dragged along.
  await expect.element(slider("Back")).toHaveAttribute("aria-disabled", "true");
  const edits = () => app.cad.placingEdits();
  await drag(up.element(), { x: 7, y: -60.4 }, () => {
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
    // Nothing is saved while it is dragged.
    expect(edits()).toBe(0);
  });
  expect(edits()).toBe(1);
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
  const field = page.getByRole("textbox", { name: "Moved Up, in millimeters" });
  await expect.element(field).toHaveValue("60");
  await shot("robot-new-moved");

  await field.fill("62,5");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.asked.places?.get("placed-1")?.[14]).toBeCloseTo(0.0625));
  // Nothing to save, and nothing lost.
  await field.fill("6 in");
  await expect.element(field).toHaveAttribute("aria-invalid", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(field).toHaveValue("62.5");
  await page.getByRole("radio", { name: "Right" }).click();
  await field.or(page.getByRole("textbox", { name: "Moved Right, in millimeters" })).fill("-10");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(placeOf(app, "placed-1")?.[0]).toBe(1_090));
  // The other one stayed.
  expect(placeOf(app, "placed-2")).toEqual([1_200, 0, 0]);
  await button("Undo placing").click();
  await vi.waitFor(() => expect(placeOf(app, "placed-1")?.[0]).toBe(1_100));
});

/** What the thread list hears for each undo and redo key, before it would take that for itself. */
const askAsThreadList = () => {
  const isOurs: Array<boolean> = [];
  const ask = (event: KeyboardEvent) => {
    if (/^[zy]$/i.test(event.key)) isOurs.push(isStepInPanel(event));
  };
  window.addEventListener("keydown", ask, true);
  onTestFinished(() => window.removeEventListener("keydown", ask, true));
  return isOurs;
};

it("undoes a drag by key at once, one drag at a time, and redoes it", async () => {
  await using app = await openRobot(withNew(BRACES));
  const isOurs = askAsThreadList();
  const failure = page.getByText("The new parts changed a moment ago. Look at them and try again.");
  const isAt = (z: number) =>
    vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, z]));
  await app.click("placed-1");
  const up = slider("Up").element();
  await drag(up, { x: 0, y: -60 }, undefined, { steps: 20 });
  await isAt(60);
  // Before the server has answered, so that the buttons know nothing of the second move yet.
  const answer = Promise.withResolvers<void>();
  app.cad.answerPlacing(answer.promise);
  await drag(up, { x: 0, y: -60 }, undefined, { steps: 20 });
  await userEvent.keyboard("{Control>}z{/Control}");
  answer.resolve();
  await isAt(60);
  await userEvent.keyboard("{Control>}z{/Control}");
  await isAt(0);
  // There is nothing left, which is no failure, and no reason for anybody else to take the key.
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.element(button("Undo placing")).toBeDisabled();
  await isAt(0);
  await expect.element(failure).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}y{/Control}");
  await isAt(60);
  await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  await isAt(120);
  expect(isOurs).toEqual([true, true, true, true, true]);
  // The key where a Russian layout types another letter.
  const inRussian = { key: "я", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true };
  await act(() => up.dispatchEvent(new KeyboardEvent("keydown", inRussian)));
  await isAt(60);
  // Two drags, and each step back and forth. The one without anything to undo asked for nothing.
  expect(app.cad.placingEdits()).toBe(7);
});

it("cancels a drag that still runs by the undo key, and leaves what was before it", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  const up = slider("Up").element();
  await drag(up, { x: 0, y: -60 });
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]));
  await drag(up, { x: 0, y: -60 }, async () => {
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 120]);
    // Still held from the undo before, it is not a wish about this drag.
    const held = { key: "z", code: "KeyZ", ctrlKey: true, repeat: true, bubbles: true };
    await act(() => up.dispatchEvent(new KeyboardEvent("keydown", held)));
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 120]);
    // Tab does not take the focus from the arrow meanwhile.
    await userEvent.keyboard("{Tab}{Control>}z{/Control}");
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
  });
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
  expect(app.cad.placingEdits()).toBe(1);
});

it("does not undo the move before one that is refused", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  const up = slider("Up").element();
  const answer = Promise.withResolvers<void>();
  app.cad.answerPlacing(answer.promise);
  await drag(up, { x: 0, y: -60 });
  await vi.waitFor(() => expect(app.cad.placingEdits()).toBe(1));
  // The next one waits for that answer, and the user is quicker than its refusal.
  app.cad.refuseNextPlacing();
  await drag(up, { x: 0, y: -60 });
  await userEvent.keyboard("{Control>}z{/Control}");
  answer.resolve();
  const refusal = page.getByText("The new parts changed a moment ago. Look at them and try again.");
  await expect.element(refusal).toBeVisible();
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]));
  // Now the user has seen it.
  await userEvent.keyboard("{Control>}z{/Control}");
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]));
});

it("keeps the undo key from the thread list in its fields and menus, where it moves nothing", async () => {
  await using app = await openRobot(withNew(BRACES));
  const isOurs = askAsThreadList();
  await app.click("placed-1");
  await drag(slider("Up").element(), { x: 0, y: -60 });
  await expect.element(button("Undo placing")).toBeEnabled();
  await openParts();
  await list.getByRole("searchbox", { name: "Search 12 parts" }).click();
  await userEvent.keyboard("{Control>}z{/Control}");
  await button("Views").click();
  // It can be on screen a moment before it has the keyboard.
  const menu = page.getByRole("menu");
  await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("{ArrowDown}{Control>}z{/Control}");
  expect(isOurs).toEqual([true, true]);
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
  await userEvent.keyboard("{Escape}");
  // Somewhere else, it is not the panel's.
  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(isOurs).toEqual([true, true, false]);
  // Nor after the user has left the panel by keyboard, and then nothing has the focus.
  await drag(slider("Up").element(), { x: 0, y: -60 });
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 120]));
  const chat = page.getByTestId("composer-editor").element() as HTMLElement;
  await act(() => {
    chat.focus();
    chat.blur();
  });
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(isOurs).toEqual([true, true, false, false]);
  expect(app.cad.placingEdits()).toBe(2);
  // It is, when what had the focus was in the panel.
  const right = slider("Right").element() as HTMLElement;
  await act(() => {
    right.focus();
    right.blur();
  });
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(isOurs).toEqual([true, true, false, false, true]);
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]));
});

it("leaves the undo key to a number while it is typed, and to the chat", async () => {
  await using app = await openRobot(withNew(BRACES));
  const chat = document.body.appendChild(document.createElement("textarea"));
  onTestFinished(() => chat.remove());
  await app.click("placed-1");
  await moved("Up").fill("40");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 40]));
  await userEvent.keyboard("5{Control>}z{/Control}");
  chat.focus();
  await userEvent.keyboard("a{Control>}z{/Control}");
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 40]);
  // Saved, the number has nothing of its own to undo.
  await moved("Up").click();
  await userEvent.keyboard("{Escape}{Control>}z{/Control}");
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]));
});

it("lets go of a part on Escape, then of the tools, and then gives Escape away", async () => {
  await using app = await openRobot({ ...withNew(BRACES), bought: [LOADED] }, 760, buyer);
  const used: Array<boolean> = [];
  const listen = (event: KeyboardEvent) => used.push(event.defaultPrevented);
  window.addEventListener("keydown", listen);
  onTestFinished(() => window.removeEventListener("keydown", listen));
  // The model here is not real, so its clicks do not say that the user is in the panel.
  await openParts();
  await list.getByRole("heading", { name: "Parts" }).click();
  await app.click("bumper");
  await expect.element(button("Open part")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Open part")).not.toBeInTheDocument();
  expect(app.asked.lit).toEqual([]);

  // A new one, with a number half typed.
  await app.click("placed-1");
  await moved("Up").fill("4");
  await userEvent.keyboard("{Escape}");
  await expect.element(moved("Up")).toHaveValue("0");
  await userEvent.keyboard("{Escape}");
  await expect.element(moved("Up")).not.toBeInTheDocument();
  expect(app.asked.lit).toEqual([]);
  expect(app.cad.placingEdits()).toBe(0);

  // Escape in an empty search clears the placement as well as the list.
  await openParts();
  await list.getByRole("button", { name: "Tower brace <1>" }).click();
  await list.getByRole("searchbox").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(list).not.toBeInTheDocument();
  await expect.element(moved("Up")).not.toBeInTheDocument();
  expect(app.asked.lit).toEqual([]);

  // A bought one that is on no robot yet.
  await openParts();
  await list.getByRole("button", { name: /^Gear 20T/ }).click();
  await expect.element(button("Place it myself")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Place it myself")).not.toBeInTheDocument();

  used.length = 0;
  await button("Section").click();
  await button("Measure").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Measure")).toHaveAttribute("aria-pressed", "false");
  await expect.element(button("Section")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Section")).toHaveAttribute("aria-pressed", "false");
  await userEvent.keyboard("{Escape}");
  await expect.element(list).not.toBeInTheDocument();
  expect(used).toEqual([true, true, false]);
});

it("fits the robot by F, whatever is picked or open, and leaves the letter to a search", async () => {
  await using app = await openRobot(withNew(BRACES));
  await openParts();
  const search = list.getByPlaceholder(/^Search/);
  const before = app.asked.fits;
  await search.click();
  await userEvent.keyboard("buf");
  await expect.element(search).toHaveValue("buf");
  await search.fill("bum");
  expect(app.asked.fits).toBe(before);
  await button("Section").click();
  await app.click("bumper");
  await backToParts();
  await list.getByRole("heading", { name: "Parts" }).click();
  await userEvent.keyboard("f");
  expect(app.asked.fits).toBe(before + 1);
  await expect.element(search).toHaveValue("bum");
});

it("lets go of a part on Escape before a narrow window closes the panel", async () => {
  await using app = await openRobot(withNew(BRACES));
  await page.viewport(900, 700);
  const sheet = page.getByRole("dialog");
  await expect.element(sheet).toBeVisible();
  await openParts();
  const search = list.getByPlaceholder(/^Search/);
  await search.click();
  await userEvent.keyboard("frame{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(sheet).toBeVisible();
  await list.getByRole("heading", { name: "Parts" }).click();
  await app.click("bumper");
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Open part")).not.toBeInTheDocument();
  await expect.element(sheet).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(sheet).not.toBeInTheDocument();
});

it("turns about the middle of the part, and with the keyboard moves by a millimeter", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  await button("Turn 90°").click();
  const place = () => app.asked.places!.get("placed-1")!;
  await vi.waitFor(() => expect(place().slice(0, 3)).toEqual([0, 1, 0]));
  // The middle stays where it was, and so does the number.
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  await expect
    .element(page.getByRole("textbox", { name: "Moved Up, in millimeters" }))
    .toHaveValue("0");
  (slider("Right").element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}{ArrowRight}{PageDown}");
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_092, 0, 0]));
  await button("Done").click();
  await expect.element(slider("Up")).not.toBeInTheDocument();
});

it("N5 a move that an agent was faster with goes back to where the agent put it, and says so", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot(world);
  await app.click("placed-1");
  const changed = page.getByText("The new parts changed a moment ago. Look at them and try again.");
  // The panel has heard of it before the user lets go.
  await drag(slider("Up").element(), { x: 0, y: -60 }, async () => {
    const parts = [newPart(1, "Tower brace", 0.5), BRACES[1]!];
    await act(() => app.cad.set({ placing: { ...world.placing, revision: 8, parts } }));
  });
  await expect.element(changed).toBeVisible();
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_500, 0, 0]));
  expect(app.cad.placingEdits()).toBe(0);

  // Before the user has typed the whole number.
  await moved("Up").fill("4");
  await expect.element(changed).toBeVisible();
  const parts = [newPart(1, "Tower brace", 0.7), BRACES[1]!];
  await act(() => app.cad.set({ placing: { ...world.placing, revision: 9, parts } }));
  await moved("Up").fill("40");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_700, 0, 0]));
  expect(app.cad.placingEdits()).toBe(0);

  // What happens to another part is no reason.
  const others = [parts[0]!, newPart(2, "Tower brace", 0.3)];
  await drag(slider("Up").element(), { x: 0, y: -60 }, async () => {
    await act(() => app.cad.set({ placing: { ...world.placing, revision: 10, parts: others } }));
  });
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_700, 0, 60]));
  await expect.element(changed).not.toBeInTheDocument();
});

it("leaves the part where it was when a drag does not end by letting go", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  for (const end of ["pointercancel", "lostpointercapture"]) {
    const held = () => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
    await drag(slider("Up").element(), { x: 0, y: -60 }, held, { end });
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  }
  // Another part is picked meanwhile, as with a second finger.
  await drag(slider("Up").element(), { x: 0, y: -60 }, () => app.click("placed-2"));
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  expect(placeOf(app, "placed-2")).toEqual([1_200, 0, 0]);
  // The next file of the robot is on its way to the screen, so there are no arrows.
  await app.click("placed-1");
  await drag(slider("Up").element(), { x: 0, y: -60 }, async () => {
    await act(() => useLate.setState({ late: app.asked.models.at(-1)! }));
    await act(() => useLate.setState({ late: null }));
  });
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]));
  expect(app.cad.placingEdits()).toBe(0);
});

it("keeps a drag that began before the last move was saved, and counts what was typed before it", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  const answer = Promise.withResolvers<void>();
  app.cad.answerPlacing(answer.promise);
  const up = slider("Up").element() as HTMLElement;
  up.focus();
  await userEvent.keyboard("{PageUp}");
  await drag(up, { x: 0, y: -60 }, async () => {
    answer.resolve();
    await vi.waitFor(() => expect(app.cad.placingEdits()).toBe(1));
    await expect.element(button("Undo placing")).toBeEnabled();
  });
  await vi.waitFor(() => expect(app.cad.placingEdits()).toBe(2));
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 70]);

  await moved("Up").fill("20");
  await drag(up, { x: 0, y: -60 });
  await expect.element(moved("Up")).toHaveValue("80");
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 80]);
  // Each says how far it has gone along its own direction.
  await drag(slider("Right").element(), { x: 5, y: 0 });
  await expect.element(slider("Right")).toHaveAttribute("aria-valuetext", "5 mm");
  await expect.element(slider("Up")).toHaveAttribute("aria-valuetext", "80 mm");
});

it("keeps to the finger that holds the part, wherever the view goes meanwhile", async () => {
  await using app = await openRobot(withNew(BRACES));
  const wheel = vi.fn<() => void>();
  app.viewer.canvas.addEventListener("wheel", wheel);
  await app.click("placed-1");
  const up = slider("Up").element();
  const shown = app.viewer.project;
  await drag(up, { x: 0, y: -60 }, async () => {
    await act(() => {
      up.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }));
      for (const type of ["pointermove", "pointercancel", "lostpointercapture"])
        up.dispatchEvent(new PointerEvent(type, { pointerId: 2, bubbles: true }));
    });
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
    // The view moves by 40 pixels, as with a key, so the same spot is that much farther up.
    app.viewer.project = (point) => {
      const { x, y } = shown(point)!;
      return { x, y: y + 40 };
    };
  });
  expect(wheel).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 100]));
});

it("puts the part back when the view turns away from the arrow, or another finger comes down", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  const shown = app.viewer.project;
  await drag(slider("Right").element(), { x: 60, y: 0 }, () => {
    expect(placeOf(app, "placed-1")).toEqual([1_160, 0, 0]);
    // Nearly along X, so that the pixels of the drag would be a meter and a half.
    app.viewer.project = ([x, y, z]) => shown([x * 0.04 + y, 0, z]);
  });
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]));
  app.viewer.project = shown;
  await drag(slider("Up").element(), { x: 0, y: -60 }, async () => {
    await act(() =>
      app.viewer.canvas.dispatchEvent(
        new PointerEvent("pointerdown", { pointerId: 2, bubbles: true }),
      ),
    );
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  });
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  expect(app.cad.placingEdits()).toBe(0);
});

it("hears a second finger also in the window of a popped out thread", async () => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  shownIn = frame.contentWindow!;
  using _ = {
    [Symbol.dispose]: () => {
      shownIn = window;
      frame.remove();
    },
  };
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  await drag(slider("Up").element(), { x: 0, y: -60 }, async () => {
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 60]);
    await act(() => shownIn.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2 })));
    expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  });
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
  expect(app.cad.placingEdits()).toBe(0);
});

it("puts back a part that was held exactly where the one picked next is", async () => {
  await using app = await openRobot(withNew(BRACES));
  await app.click("placed-1");
  await drag(slider("Right").element(), { x: 100, y: 0 }, async () => {
    expect(placeOf(app, "placed-1")).toEqual([1_200, 0, 0]);
    await app.click("placed-2");
  });
  expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]);
});

it("puts a dragged part under the pointer however it gets there, also far from the eye", async () => {
  await using app = await openRobot(withNew(BRACES));
  // The eye is two meters in front, and looks up a little: what goes up also goes away.
  app.viewer.project = ([x, y, z]) => {
    const scale = 2_000 / (2 + y + z);
    return { x: 380 + x * scale, y: 350 - z * scale };
  };
  await app.click("placed-1");
  const [from, to] = [0, 0.3].map((z) => app.viewer.project([1.1, 0, z])!);
  const by = { x: to!.x - from!.x, y: to!.y - from!.y };
  for (const steps of [1, 30]) {
    await drag(slider("Up").element(), by, undefined, { steps });
    await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 300]));
    await button("Undo placing").click();
    await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 0]));
  }
  // So near that a hundredth of the robot is behind the eye.
  app.viewer.project = ([x, y, z]) => {
    const depth = 0.01 - z;
    return depth <= 0 ? null : { x: 380 + (x + y) * 1_000, y: 350 - (z * 10) / depth };
  };
  await drag(slider("Up").element(), { x: 0, y: -10 });
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1_100, 0, 5]));
});

it("keeps the bought part controls in view above hundreds of rows", async () => {
  const pieces = Array.from({ length: 300 }, (_, n) => piece(`panel${n}`, `Panel ${n}`, PLATE));
  await using _app = await openRobot({ assembly: robot({}, pieces), bought: [] }, 360, buyer);
  await openParts();
  const add = button("Add a bought part");
  await expect.element(add).toBeVisible();
  await list.screenshot({ path: "__screenshots__/cad-panel/bought-long.png" });
  await expect.element(add).toBeInViewport({ ratio: 1 });
  await add.click();
  const field = page.getByRole("textbox", { name: "Link of a bought part" });
  await expect.element(field).toBeInViewport({ ratio: 1 });
  await expect.element(button("Load")).toBeInViewport({ ratio: 1 });
  await add.click();
  await expect.element(field).not.toBeInTheDocument();
});

it("L4 L10 L16 loads a bought part from a link, asks which one, and puts it over the robot", async () => {
  await using app = await openRobot({ ...withNew([]), bought: [] }, 760, buyer);
  const field = page.getByRole("textbox", { name: "Link of a bought part" });
  await openParts();
  await list.screenshot({ path: "__screenshots__/cad-panel/bought-list.png" });
  await expect.element(field).not.toBeInTheDocument();
  await button("Add a bought part").click();
  await expect.element(field).toBeVisible();
  await expect.element(button("Load")).toBeDisabled();
  const url = "https://cad.onshape.com/documents/several";
  await field.fill(url);
  await expect.element(button("Add a bought part")).toBeDisabled();
  await expect.element(field).toHaveValue(url);
  await shot("robot-bought-field");
  await button("Load").click();
  await expect
    .element(page.getByText("There are several parts in version V4. Which one?"))
    .toBeVisible();
  await shot("robot-bought-choice");
  await button("Gear 40T").click();
  await vi.waitFor(() =>
    expect(sent(app, "loadBoughtPart")).toMatchObject([
      { input: { url } },
      { input: { url: `${url}/v4`, partId: "J1" } },
    ]),
  );
  // It waits in the list, and is picked at once.
  await expect.element(page.getByText("not placed")).toBeVisible();
  await expect.element(field).toHaveValue("");
  await expect.element(page.getByText(/^From another document, version V4\./)).toBeVisible();
  await shot("robot-bought-picked");
  await button("Place it myself").click();
  await expect.element(badge(1)).toBeVisible();
  await expect.element(page.getByText("not placed")).not.toBeInTheDocument();
  await expect.element(card("Gear 40T")).toBeVisible();
  // The copy and what it is a copy of are not in one group.
  await openParts();
  const [placed, , loaded] = rows();
  expect(placed).toMatch(/^Gear 40T/);
  await expect.element(button("Gear 40T. New, not in Onshape.")).toBeVisible();
  expect(loaded).toMatch(/^Bought partsGear 40T/);
  // It can be used again, and leaving the list takes no copy off the robot.
  await list.getByRole("button", { name: /^Gear 40T\s*From another document/ }).click();
  await button("Remove from list").click();
  await expect.element(badge(1)).toBeVisible();
  await expect
    .element(list.getByRole("button", { name: /From another document/ }))
    .not.toBeInTheDocument();
});

it("L8 says why a link was refused until another one is typed, and offers nothing where nothing can be placed", async () => {
  {
    await using app = await openRobot({ ...withNew([]), bought: [] }, 760, buyer);
    const field = page.getByRole("textbox", { name: "Link of a bought part" });
    await openParts();
    await button("Add a bought part").click();
    app.cad.refuse(new CadRequestError({ reason: "no-version" }));
    await field.fill("https://cad.onshape.com/documents/w");
    await button("Load").click();
    const why = page.getByText(/^This document has no version yet/);
    await expect.element(why).toBeVisible();
    await expect.element(field).toHaveAttribute("aria-invalid", "true");
    await field.fill("https://cad.onshape.com/documents/v");
    await expect.element(why).not.toBeInTheDocument();
  }
  await using _app = await openRobot(withNew(BRACES));
  await expect.element(badge(2)).toBeVisible();
  await expect.element(button("Add a bought part")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("textbox", { name: "Link of a bought part" }))
    .not.toBeInTheDocument();
});

/** The open part is in the robot's own document, so both can go together. */
const sendable = (parts: ReadonlyArray<CadPlacedPart>, operations = CHANGES) => {
  const world = withNew(parts);
  const draft = draftOf(operations, 3);
  const { documentId, workspaceId } = world.assembly.status.ref;
  const manifest = {
    ...draft.manifest!,
    source: { ...draft.manifest!.source, documentId, workspaceId },
  };
  return { ...world, draft: { ...draft, manifest } };
};
type Placed = NonNullable<Extract<CadBatchState, { _tag: "ready-to-merge" }>["placed"]>;
const sentBatch = (
  { draft, placing }: ReturnType<typeof sendable>,
  placed: Partial<Placed> | null = {},
  state?: CadBatchState,
  draftRevision = 3,
) => {
  const { on, revision, parts } = placing;
  const check: Placed = {
    count: parts.length,
    others: 9,
    maybeDifferent: [],
    changedSinceSync: [],
    alsoChanged: [],
    ...placed,
  };
  return batchOf(state ?? { _tag: "ready-to-merge", problems: [], placed: check }, {
    checkedAgainst: OnshapeMicroversionId.make(id("1")),
    plan: {
      source: draft.manifest.source,
      draftRevision,
      operations: draft.operations,
      placed: { on, revision, assembly: "Practice robot", count: parts.length },
    },
  });
};

it.each([360, 540])("keeps the robot controls in reach beside new parts, %i px", async (width) => {
  await using app = await openRobot(sendable(BRACES), width);
  const panel = page.getByRole("region", { name: "CAD: Practice robot" });
  await expect
    .element(page.getByRole("img", { name: "3 changes, 2 new parts" }))
    .toHaveTextContent("3");
  await expect.element(badge(2)).toBeVisible();
  const parts = button("12 parts. 2 new parts, only on this computer. Fit isn't checked.");
  await expect.element(parts).toHaveTextContent("12");
  await openParts();
  await expect.element(parts).toHaveAttribute("aria-expanded", "true");
  const search = list.getByRole("searchbox");
  await search.click();
  await expect.element(search).toHaveFocus();
  await panel.screenshot({ path: `__screenshots__/cad-panel/robot-bar-list-${width}.png` });
  await list.getByRole("button", { name: "Close" }).click();
  await expect
    .element(button("12 parts. 2 new parts, only on this computer. Fit isn't checked."))
    .toBeVisible();
  await expect.element(parts).toHaveAttribute("aria-expanded", "false");
  await panel.screenshot({ path: `__screenshots__/cad-panel/robot-bar-${width}.png` });
  await parts.click();
  await expect.element(search).toBeVisible();
  await button("Show the assembly").click();
  await expect.element(button("Fade the assembly")).toBeVisible();
  await button("Back to Gearbox plate").click();
  await expect.element(button("Back to Practice robot")).toBeVisible();
  expect(app.cad.calls).toEqual([]);
});

it("keeps the send and the parts list usable in a narrow touch panel", async ({
  onTestFinished,
}) => {
  const world = sendable(BRACES);
  await using app = await openRobot(world, 360);
  const touch = (enabled: boolean) =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  await touch(true);
  onTestFinished(async () => {
    await touch(false);
  });
  const panel = page.getByRole("region", { name: "CAD: Practice robot" });
  const parts = button("12 parts. 2 new parts, only on this computer. Fit isn't checked.");
  const send = button(/^Send to Onshape/);
  for (const control of [
    button("Back to Gearbox plate"),
    button(/Sync$/),
    parts,
    badge(2),
    button("Show the assembly"),
    send,
    button("Open another CAD"),
  ]) {
    await expect.element(control).toBeInViewport({ ratio: 1 });
    await vi.waitFor(() =>
      expect(control.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44),
    );
  }
  // Beside the way back, however much is there.
  const topOf = (control: typeof send) => control.element().getBoundingClientRect().top;
  expect(topOf(send)).toBe(topOf(button("Back to Gearbox plate")));
  await panel.screenshot({ path: "__screenshots__/cad-panel/robot-bar-touch.png" });
  await expect.element(send).toHaveAccessibleDescription(/3 changes, 2 new parts/);
  await parts.click();
  await badge(2).click();
  await list.getByRole("searchbox").fill("Tower");
  await send.click();
  await vi.waitFor(() => expect(sent(app, "apply")).toHaveLength(1));
  await act(() => app.cad.set({ batch: sentBatch(world) }));
  await expect.element(button("Merge all")).toBeInViewport({ ratio: 1 });
  await panel.screenshot({ path: "__screenshots__/cad-panel/robot-bar-ready.png" });
  await expect.element(list).toBeVisible();
  await act(() => app.cad.set({ batch: null }));
  await expect.element(list.getByRole("searchbox")).toHaveValue("Tower");
  await expect.element(parts).toHaveAttribute("aria-expanded", "true");
});

it("N13 N14 N15 sends the part and its new parts from the robot with one click, and merges both", async () => {
  const world = sendable(BRACES);
  await using app = await openRobot(world);
  await expect
    .element(page.getByRole("img", { name: "3 changes, 2 new parts" }))
    .toHaveTextContent("3");
  await expect.element(badge(2)).toBeVisible();
  await shot("robot-new-send");
  await button(/^Send to Onshape/).click();
  const { on } = world.placing;
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([
      { input: { revision: 3, placing: { on, revision: 7 } } },
    ]),
  );

  const applying = sentBatch(world, null, { _tag: "applying", appliedOperations: 1 });
  await act(() => app.cad.set({ batch: applying }));
  await expect.element(page.getByText("Put 2 new parts in the assembly")).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();

  await act(() => app.cad.set({ batch: sentBatch(world) }));
  const ready = page.getByRole("region", { name: "Ready to merge" });
  await expect.element(ready.getByText("2 new parts go on Practice robot.")).toBeVisible();
  // For the user to hold them, so it is said before any click.
  const loose = ready.getByText("The new parts are loose. Hold them with mates in Onshape.");
  await expect.element(loose).toBeVisible();
  expect(loose.element().closest(".text-warning-foreground")).not.toBeNull();
  await ready.getByText("Changes", { exact: true }).click();
  await expect
    .element(ready.getByText(/^The 2 new parts are where you placed them\./))
    .toBeVisible();
  await expect.element(ready.getByText(/The other 9 parts are as in main\./)).toBeVisible();
  await shot("robot-new-ready");
  await button("Merge all").click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(sent(app, "merge")).toHaveLength(1));
});

it("N16 what others changed is orange while the card says so, with the robot faded or not", async () => {
  const world = sendable(BRACES, []);
  const changedSinceSync = [
    { pieceId: "bumper", name: "Bumper <1>", change: "moved" },
    { pieceId: "gone", name: "Old spacer <1>", change: "gone" },
  ] as const;
  await using app = await openRobot({ ...world, batch: sentBatch(world, { changedSinceSync }) });
  // One that is gone has nothing to be orange.
  await expect
    .element(
      page.getByText(
        "Somebody changed Bumper <1> in the assembly since your last sync. What changed is orange now. " +
          "Somebody took Old spacer <1> out of the assembly since your last sync. Look if yours still fit.",
      ),
    )
    .toBeVisible();
  expect(app.asked.focus).toEqual({ clear: ["placed-1", "placed-2"], marked: ["bumper"] });
  await shot("robot-new-orange");
  // While a newer robot loads, nothing on screen is known to be what they changed.
  const { status } = world.assembly;
  await act(() =>
    app.cad.set({ assembly: { ...world.assembly, status: { ...status, isLoading: true } } }),
  );
  await expect.element(page.getByText(/^Somebody changed Bumper/)).toBeVisible();
  const isUnmarked = () => {
    expect(page.getByText(/orange/).elements()).toEqual([]);
    expect(app.asked.focus?.marked).toBeUndefined();
  };
  isUnmarked();
  // Or when it could not be read, and the one from before is still whole and there.
  const batch = sentBatch(world, { changedSinceSync });
  const checkedAgainst = OnshapeMicroversionId.make(id("2"));
  await act(() => app.cad.set({ assembly: world.assembly, batch: { ...batch, checkedAgainst } }));
  await expect.element(page.getByText(/^Somebody changed Bumper/)).toBeVisible();
  isUnmarked();
  // Or one of them has no shape to be seen by.
  await act(() =>
    app.cad.set({
      batch,
      assembly: {
        ...world.assembly,
        status: { ...status, robot: { ...status.robot!, missing: ["bumper"] } },
      },
    }),
  );
  await expect.element(page.getByText(/^Somebody changed Bumper/)).toBeVisible();
  isUnmarked();
  await act(() => app.cad.set({ assembly: world.assembly }));
  await button("Show the assembly").click();
  expect(app.asked.focus?.marked).toEqual(["bumper"]);
  expect(app.asked.focus?.clear).toContain("arm p1");
  // Only parts are sent, so there are no changes to count.
  await expect.element(button("Merge 2 new parts")).toBeVisible();

  const merged = { mergedInto: null, microversionId: id("7"), unchecked: false } as never;
  const landed = sentBatch(world, null, { _tag: "merged", ...(merged as object) } as CadBatchState);
  await act(() => app.cad.set({ batch: landed }));
  await expect.element(page.getByRole("region", { name: "Merged" })).toBeVisible();
  await vi.waitFor(() => expect(app.asked.focus).toBeNull());
});

it("sends a number that was still being typed, and nothing when an agent was faster", async () => {
  const world = sendable(BRACES);
  await using app = await openRobot(world);
  await app.click("placed-1");
  const answer = Promise.withResolvers<void>();
  app.cad.answerPlacing(answer.promise);
  await moved("Up").fill("20");
  await button(/^Send to Onshape/).click();
  await expect.element(button(/^Send to Onshape/)).toBeDisabled();
  expect(sent(app, "apply")).toEqual([]);
  app.cad.refuse(new CadRequestError({ reason: "draft-changed" }));
  answer.resolve();
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([{ input: { placing: { revision: 8 } } }]),
  );
  // The new number is no reason to forget what became of the send.
  await expect.element(page.getByText(/The draft changed a moment ago/)).toBeVisible();
  app.cad.refuse(null);

  app.cad.refuseNextPlacing();
  await moved("Up").fill("30");
  await button(/^Send to Onshape/).click();
  await expect.element(page.getByText(/^The new parts changed a moment ago/)).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  expect(sent(app, "apply")).toHaveLength(1);
});

it("does not go on with a send whose parts have changed, nor merge without a word when all are gone", async () => {
  const world = sendable(BRACES);
  const cutOff = { _tag: "interrupted", during: "applying" } as CadBatchState;
  await using app = await openRobot({ ...world, batch: sentBatch(world, null, cutOff) });
  await expect.element(button("Check and continue")).toBeVisible();
  const { placing } = world;
  await act(() => app.cad.set({ placing: { ...placing, revision: 8 } }));
  await expect.element(page.getByText(/^The new parts have changed since/)).toBeVisible();
  await expect.element(button("Check and continue")).not.toBeInTheDocument();
  await act(() =>
    app.cad.set({ batch: sentBatch(world), placing: { ...placing, revision: 9, parts: [] } }),
  );
  await expect.element(page.getByText(/^The new parts changed after this check\./)).toBeVisible();
});

it("does not call parts unsent while nobody knows if their merge arrived", async () => {
  const world = sendable(BRACES);
  const lost = { _tag: "interrupted", during: "merging" } as CadBatchState;
  const batch = sentBatch(world, null, lost);
  await using app = await openRobot({ ...world, batch });
  await expect.element(page.getByText("The new parts may already be in Onshape.")).toBeVisible();
  await app.click("placed-1");
  await expect
    .element(button("Tower brace <1>. New, maybe in Onshape. Placed by the agent."))
    .toBeVisible();
  await openParts();
  await expect
    .element(list.getByRole("button", { name: "Tower brace <1>" }))
    .toHaveAccessibleDescription("New, maybe in Onshape.");
  await list.getByRole("button", { name: "Close" }).click();
  await expect.element(button("2 new parts. Fit isn't checked.")).toHaveTextContent("+2");
  // A sync can include these same placements. They must not count twice.
  await expect.element(button(/^\d+ parts/)).not.toBeInTheDocument();
  await button("Parts").click();
  await expect.element(list.getByRole("searchbox", { name: "Search", exact: true })).toBeVisible();
  expect(page.getByText(/not in Onshape|not sent/).elements()).toEqual([]);
  const gone = { _tag: "discarded", mayBeInMain: true } as CadBatchState;
  await act(() => app.cad.set({ batch: { ...batch, state: gone } }));
  await expect.element(page.getByText("The new parts may already be in Onshape.")).toBeVisible();
  // The same assembly in another workspace is another robot.
  const { on } = world.placing;
  const workspaceId = OnshapeWorkspaceId.make(id("5"));
  const placed = { ...batch.plan.placed!, on: { ...on, workspaceId } };
  await act(() => app.cad.set({ batch: { ...batch, plan: { ...batch.plan, placed } } }));
  await expect.element(badge(2)).toBeVisible();
  await expect.element(button(/^12 parts/)).toHaveTextContent("12");
});

it("L18 says of a bought part that it is not placed only when that is known, and tells versions apart", async () => {
  const world = sendable([]);
  const source = { ...LOADED.source, versionId: OnshapeVersionId.make(id("6")) };
  const bought = [LOADED, { ...LOADED, source, version: "V5" }];
  await using app = await openRobot({ ...world, bought }, 760, buyer);
  await openParts();
  await expect.element(page.getByText("Gear 20T (Gears, V5)")).toBeVisible();
  expect(page.getByText("not placed").elements()).toHaveLength(2);
  // Merged, so it has left the list, and the robot on screen is still the one from before.
  const merged = { mergedInto: null, microversionId: id("7"), unchecked: false } as never;
  const landed = { _tag: "merged", ...(merged as object) } as CadBatchState;
  await act(() => app.cad.set({ batch: sentBatch(world, null, landed) }));
  await expect.element(page.getByText("not placed").first()).not.toBeInTheDocument();
  // The next one is read, with one of them on it.
  const { status, pieces } = world.assembly;
  const revision = status.revision + 1;
  const ref = { ...status.ref, microversionId: OnshapeMicroversionId.make(id("7")) };
  const shape = { source: pieces.assembly.sources.length, partId: LOADED.partId };
  const next = {
    ...pieces.assembly,
    ref,
    sources: [...pieces.assembly.sources, LOADED.source],
    pieces: [
      ...pieces.assembly.pieces,
      { ...pieces.assembly.pieces.at(-1)!, path: ["gear"], shape },
    ],
  };
  await act(() =>
    app.cad.set({
      assembly: {
        pieces: { revision, assembly: next },
        status: {
          ...status,
          ref,
          revision,
          shapes: [...status.shapes, "ready"],
          robot: { ...status.robot!, modelId: "next", revision },
        },
      },
    }),
  );
  await vi.waitFor(() => expect(page.getByText("not placed").elements()).toHaveLength(1));
  // Not over a robot that is not on the screen yet.
  await list.getByRole("button", { name: /^Gear 20T \(Gears, V5\)/ }).click();
  await expect.element(button("Place it myself")).toBeEnabled();
  await act(() => useLate.setState({ late: "next" }));
  await expect.element(button("Place it myself")).toBeDisabled();
  await act(() => useLate.setState({ late: null }));
  // A search that only finds bought parts finds something.
  await list.getByRole("searchbox").fill("gear 20");
  await expect.element(page.getByText("Gear 20T (Gears, V4)")).toBeVisible();
  expect(page.getByText("No part has this name.").elements()).toEqual([]);
});

it("picks a loaded part only if the user has gone on to nothing else, and says if it cannot be removed", async () => {
  const url = "https://cad.onshape.com/documents/one";
  await using app = await openRobot({ ...withNew(BRACES), bought: [LOADED] }, 760, buyer);
  const field = page.getByRole("textbox", { name: "Link of a bought part" });
  await openParts();
  await button("Add a bought part").click();
  const picked = page.getByText(/^From another document, version/);
  await field.fill(url);
  await app.click("bumper");
  await backToParts();
  await expect.element(field).toHaveValue(url);
  // A direct second pick also returns to the unfinished link.
  await app.click("bumper");
  await app.click("placed-1");
  await expect.element(field).toHaveValue(url);
  // What was picked is taken back, so nothing is.
  await button("Take back").click();
  await button("Load").click();
  await expect.element(picked).toBeVisible();
  app.cad.refuseNextForget();
  await button("Remove from list").click();
  await expect.element(page.getByRole("alert").first()).toBeVisible();
  await button("Remove from list").click();
  await expect.element(picked).not.toBeInTheDocument();
  // An arrow in the hand stays there.
  await button(/^\d+ parts/).click();
  await app.click("placed-2");
  await openParts();
  await button("Add a bought part").click();
  await field.fill(url);
  await button("Load").click();
  await expect.element(field).toHaveValue("");
  await expect.element(slider("Up")).toBeVisible();
  expect(picked.elements()).toEqual([]);
});

it("names what a merge would do besides, and what looks different in Onshape", async () => {
  const world = sendable(BRACES);
  const batch = sentBatch(world, {
    maybeDifferent: ["Tower brace"],
    alsoChanged: [{ pieceId: "arm p1", name: "Arm plate <1>", change: "moved" }],
  });
  await using app = await openRobot({ ...world, batch });
  const moves = page.getByText(/This also changes Arm plate <1> in the assembly\./);
  await expect.element(moves).toBeVisible();
  expect(moves.element().closest(".text-warning-foreground")).not.toBeNull();
  await expect
    .element(
      page.getByText(/^Tower brace may look different in Onshape than in the assembly here\./),
    )
    .toBeVisible();
  await act(() => app.cad.set({ placing: { ...world.placing, revision: 8 } }));
  await expect.element(page.getByText(/^The new parts changed after this check\./)).toBeVisible();
});

it("P1 P2 beside the part, sends the new parts on the robot too, and says so", async () => {
  const world = sendable(BRACES);
  await using app = await openRobot(world);
  await button(/^Back to /).click();
  await expect.element(page.getByText("Also sends 2 new parts in the assembly.")).toBeVisible();
  await expect.element(send).toHaveAccessibleDescription(/2 new parts in the assembly/);
  await shot("one-click-part");
  await send.click();
  const { on } = world.placing;
  const all = { revision: 3, placing: { on, revision: 7 }, mergesWhenClean: true };
  await vi.waitFor(() => expect(sent(app, "apply")).toMatchObject([{ input: all }]));
});

it("P1 P3 offers Send on the robot for changes of the open part alone, and a branch first beside it", async () => {
  await using app = await openRobot(sendable([]));
  await expect.element(send).toHaveAccessibleName("Send to Onshape and merge");
  await expect.element(send).toHaveAccessibleDescription("3 changes");
  // By keyboard, as with any menu.
  const more = button("More ways to send");
  await act(async () => void more.element().focus());
  await userEvent.keyboard("{Enter}");
  const first = page.getByRole("menuitem", { name: "Check on a branch first" });
  await expect.element(first).toBeVisible();
  await shot("one-click-menu");
  await first.click();
  await vi.waitFor(() => expect(sent(app, "apply")).toHaveLength(1));
  expect(sent(app, "apply")[0]!.input).not.toHaveProperty("mergesWhenClean");
  // Nothing is remembered.
  await send.click();
  await vi.waitFor(() =>
    expect(sent(app, "apply").at(-1)!.input).toMatchObject({ revision: 3, mergesWhenClean: true }),
  );
  expect(sent(app, "apply").at(-1)!.input).not.toHaveProperty("placing");
});

/** As the server says it of a batch that goes on to its merge by itself. */
const agreedBatch = (
  world: ReturnType<typeof sendable>,
  state: CadBatchState,
  agreed: NonNullable<CadBatch["agreed"]> = {},
) => ({ ...sentBatch(world, null, state), agreed });

it("P4 P5 says in one line how far it is, and can be stopped until the merge", async () => {
  const world = sendable(BRACES);
  const batch = agreedBatch(world, { _tag: "applying", appliedOperations: 1 });
  await using app = await openRobot({ ...world, batch });
  const line = page.getByRole("region", { name: "Send to Onshape and merge" });
  await expect.element(line.getByText(/^Sending to Onshape, \d+ s$/)).toBeVisible();
  expect(line.element().closest("[data-assembly-panel]")).toBeNull();
  await expect.element(page.getByText(/Exact shape is coming/)).not.toBeInTheDocument();
  await shot("one-click-running");
  // Ready is no question here, so nothing asks to merge.
  const { state } = sentBatch(world);
  await act(() => app.cad.set({ batch: agreedBatch(world, state) }));
  await expect.element(line.getByText(/^Sending to Onshape, \d+ s$/)).toBeVisible();
  await expect.element(button(/^Merge/)).not.toBeInTheDocument();
  await line.getByRole("button", { name: "Stop" }).click();
  await vi.waitFor(() =>
    expect(sent(app, "stopSend")).toMatchObject([{ input: { batchId: batch.batchId } }]),
  );
  await act(() => app.cad.set({ batch: agreedBatch(world, { _tag: "merging" }) }));
  await expect.element(line.getByText(/^Sending to Onshape, \d+ s$/)).toBeVisible();
  await expect.element(line.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
});

it("P6 P9 shows the card with its question as soon as there is one, or from a server that does not merge", async () => {
  const world = sendable(BRACES);
  await using _app = await openRobot({ ...world, batch: sentBatch(world) });
  await expect.element(page.getByRole("region", { name: "Ready to merge" })).toBeVisible();
  await expect.element(button("Merge all")).toBeVisible();
});

it("P6 says the one reason first, and what others changed is one more click", async () => {
  const world = sendable(BRACES);
  const waiting = (asks: NonNullable<CadBatch["asks"]>) => ({ ...sentBatch(world), asks });
  const names = ["Their fillet", "Sketch 2"];
  await using app = await openRobot({
    ...world,
    batch: waiting({ reason: "others-changed", names }),
  });
  const ready = page.getByRole("region", { name: "Ready to merge" });
  await expect
    .element(ready.getByText(/^Somebody changed Their fillet, Sketch 2 in this Part Studio/))
    .toBeVisible();
  // It is not said twice.
  await expect.element(ready.getByText(/your changes were put on a newer/)).not.toBeInTheDocument();
  await shot("one-click-asks");
  await button("Send and merge").click();
  await vi.waitFor(() => expect(sent(app, "merge")).toHaveLength(1));
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  // An assembly warning also needs just one decision.
  await act(() => app.cad.set({ batch: waiting({ reason: "assembly", names: [] }) }));
  await expect
    .element(ready.getByText("This waits for you because an assembly may lose a part."))
    .toBeVisible();
  await button("Merge all").click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(sent(app, "merge")).toHaveLength(2));
});

const mergedState = (more: object = {}) =>
  ({
    _tag: "merged",
    mergedInto: OnshapeMicroversionId.make(id("1")),
    microversionId: OnshapeMicroversionId.make(id("7")),
    unchecked: false,
    ...more,
  }) as CadBatchState;

it("asks the agent to fix working files that keep the parts from being sent", async () => {
  const world = sendable(BRACES);
  const workingFilesProblem = "working/features.json is not valid JSON.";
  await using _app = await openRobot({ ...world, draft: { ...world.draft, workingFilesProblem } });
  await expect.element(page.getByText(workingFilesProblem)).toBeVisible();
  await expect.element(button(/^Go to /)).toBeVisible();
  await shot("robot-unreadable-files");
  await button("Ask agent").click();
  // The user still sends it.
  await expect
    .element(page.getByTestId("composer-editor"))
    .toMatchTextContent(
      /^Weaver could not use some edits .* working\/features\.json is not valid JSON\.$/,
    );
});

it("does not write a request for the agent into the answer to its question", async () => {
  using toast = vi.spyOn(toastManager, "add");
  const chat = { isAnswering: true, text: "" };
  const composer = {
    getSendContext: () => ({ answeringPendingUserInput: chat.isAnswering }),
    insertTextAtEnd: (text: string) => {
      chat.text = text;
      return true;
    },
    focusAtEnd: () => {},
  } as unknown as ChatComposerHandle;
  const ref = { current: composer as ChatComposerHandle | null };
  await using _screen = await render(
    <ComposerHandleContext value={ref}>
      <AskAgent
        threadRef={scopeThreadRef(ENVIRONMENT_ID, thread.id)}
        isOfOtherPart={false}
        text="Fix it."
      />
    </ComposerHandleContext>,
  );
  await button("Ask agent").click();
  expect(chat.text).toBe("");
  // The chat of a helper has no box.
  ref.current = null;
  await button("Ask agent").click();
  expect(toast.mock.calls.map(([{ title }]) => title)).toEqual([
    "Unable to add to chat",
    "Unable to add to chat",
  ]);
  ref.current = composer;
  chat.isAnswering = false;
  await button("Ask agent").click();
  expect(chat.text).toBe("Fix it.");
});

it("P6 a send for another robot names it and leaves the open one visible", async () => {
  const world = sendable(BRACES);
  const sentThere = sentBatch(world);
  const on = { ...world.placing.on, elementId: OnshapeElementId.make(id("6")) };
  const batch = {
    ...sentThere,
    asks: { reason: "others-changed", names: ["Theirs"] } as const,
    // The same revision of parts, by chance.
    plan: { ...sentThere.plan, placed: { ...sentThere.plan.placed!, on, assembly: "Old robot" } },
  };
  await using _app = await openRobot({ ...world, batch });
  await expect
    .element(page.getByText("This is for Old robot, not for the assembly you have open."))
    .toBeVisible();
  await expect.element(button("Send and merge")).not.toBeInTheDocument();
  await expect.element(button("Merge all")).toBeVisible();
  await expect.element(send).toBeDisabled();
  await expect.element(send).toHaveAccessibleDescription(/^Finish the last send first/);
});

it("shows no green check beside the warning that a send is for another robot", async () => {
  const world = sendable(BRACES);
  // All the rest is as it should be, so this alone has to make it a warning.
  const checkedAgainst = world.draft.manifest.source.microversionId;
  const clean = { ...sentBatch(world, { held: { count: 2, moved: [] } }), checkedAgainst };
  const on = { ...world.placing.on, elementId: OnshapeElementId.make(id("6")) };
  const plan = { ...clean.plan, placed: { ...clean.plan.placed!, on, assembly: "Old robot" } };
  await using app = await openRobot({ ...world, batch: clean });
  const icon = page
    .getByRole("region", { name: "Ready to merge" })
    .getByRole("heading", { name: "Ready to merge" });
  const isWarning = () => icon.element().querySelector("svg.text-warning-foreground") !== null;
  await expect.element(icon).toBeVisible();
  expect(isWarning()).toBe(false);
  await act(() => app.cad.set({ batch: { ...clean, plan } }));
  await expect.element(page.getByText(/^This is for Old robot, not for/)).toBeVisible();
  expect(isWarning()).toBe(true);
});

it("P6 names the earlier robot while the next one loads", async () => {
  const world = sendable(BRACES);
  const asks = { reason: "others-changed", names: ["Theirs"] } as const;
  await using app = await openRobot({ ...world, batch: { ...sentBatch(world), asks } });
  await expect.element(button("Send and merge")).toBeVisible();
  // The list of its pieces is of the robot before until the new one has come.
  const { status } = world.assembly;
  const ref = { ...status.ref, elementId: OnshapeElementId.make(id("6")) };
  const next = { ...status, ref, revision: status.revision + 1, name: "Next robot" };
  await act(() => app.cad.set({ assembly: { ...world.assembly, status: next } }));
  await expect
    .element(page.getByText("This is for Practice robot, not for the assembly you have open."))
    .toBeVisible();
  await expect.element(button("Send and merge")).not.toBeInTheDocument();
});

it("P6 another shape needs an explicit Merge anyway, whatever the reason was", async () => {
  const world = sendable(BRACES);
  const parts = { here: 1, onshape: 1 };
  const shape = { _tag: "differs", places: [], placeCount: 0, parts } as const;
  const state = { _tag: "ready-to-merge", problems: [], shape } as CadBatchState;
  const asks = { reason: "others-changed", names: [] } as const;
  await using app = await openRobot({
    ...world,
    batch: { ...sentBatch(world, null, state), asks },
  });
  await button("Merge anyway").click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(sent(app, "merge")).toHaveLength(1));
});

it("P1 offers Send beside the part while the result of the last one is still there", async () => {
  const one = sendable(SPARES, []);
  const { manifest } = one.draft;
  const source = { ...manifest.source, microversionId: OnshapeMicroversionId.make(id("7")) };
  const draft = { ...one.draft, revision: 33, manifest: { ...manifest, source } };
  const plan = { source: manifest.source, draftRevision: 32, operations: [] };
  const batch = { ...batchOf(mergedState(), { plan }), branchWorkspaceId: null, agreed: {} };
  await using app = await openRobot({ ...one, draft, batch });
  await button(/^Back to /).click();
  await expect.element(page.getByRole("region", { name: "In Onshape" })).toBeVisible();
  await send.click();
  const { on } = one.placing;
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([
      { input: { revision: 33, placing: { on, revision: 7 } } },
    ]),
  );
});

it("keeps a queued send visible and pauses dismissal while reading the result", async () => {
  const world = sendable([], []);
  await using app = await openRobot(world);
  const { manifest } = world.draft;
  const source = { ...manifest.source, microversionId: OnshapeMicroversionId.make(id("7")) };
  const draft = { ...world.draft, revision: 4, manifest: { ...manifest, source } };
  const batch = {
    ...agreedBatch(world, mergedState(), {
      alsoChanges: { partStudios: ["Side plate"], notChecked: [], assemblies: ["Gearbox"] },
    }),
    // Auto-dismissal remembers this id across panel restarts.
    batchId: CadBatchId.make("queued-result"),
    branchWorkspaceId: null,
  };
  using _timers = fakeTimers();
  const queued = { ...batch, queuedRevision: 4 };
  await act(() => app.cad.set({ draft, batch: queued }));
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(page.getByText("Next send queued")).toBeVisible();
  await act(() => app.cad.set({ batch }));
  const details = button("In Onshape");
  const toggle = () => act(() => (details.element() as HTMLElement).click());
  await expect.element(details).toHaveAttribute("aria-expanded", "false");
  await toggle();
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(page.getByText("Also updated Side plate.")).toBeVisible();
  await toggle();
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(details).not.toBeInTheDocument();
});

it("P7 P8 says that it is in main, with what went in, and what nobody looked at", async () => {
  const world = sendable(BRACES);
  const agreed = { isShapeUnsure: true, arePartsUnchecked: true, stillFailing: 2 } as const;
  await using app = await openRobot({ ...world, batch: agreedBatch(world, mergedState(), agreed) });
  const done = page.getByRole("region", { name: "In Onshape" });
  const details = done.getByRole("button", { name: "In Onshape" });
  await expect.element(details).toHaveAttribute("aria-expanded", "false");
  await expect.element(done.getByText("3 changes, 2 new parts")).not.toBeInTheDocument();
  await expect.element(done.getByText("Open in Onshape")).not.toBeInTheDocument();
  await expect.element(done.getByRole("button", { name: /Sync$/ })).toBeVisible();
  await details.click();
  await expect.element(details).toHaveAttribute("aria-expanded", "true");
  await expect.element(done.getByText("3 changes, 2 new parts")).toBeVisible();
  await expect.element(done.getByText(/Weaver could not compare the shapes/)).toBeVisible();
  await expect
    .element(done.getByText(/Nobody could check whether parts are missing/))
    .toBeVisible();
  await expect
    .element(done.getByText("2 features have the same problems as before."))
    .toBeVisible();
  const { documentId, workspaceId, elementId } = world.placing.on;
  await expect
    .element(done.getByText("Open in Onshape"))
    .toHaveAttribute(
      "href",
      `https://cad.onshape.com/documents/${documentId}/w/${workspaceId}/e/${elementId}`,
    );
  await shot("one-click-in-main");
  await details.click();
  const reported = {
    alsoChanges: { partStudios: ["Side plate"], notChecked: [], assemblies: ["Gearbox"] },
    missingLooks: ["Spacer"],
  };
  await act(() => app.cad.set({ batch: agreedBatch(world, mergedState(), reported) }));
  await expect.element(done.getByText("2 changes, 2 new parts")).toBeVisible();
  await expect.element(done.getByText("Also updated Side plate.")).toBeVisible();
  await expect.element(done.getByText("Weaver did not check Gearbox in detail.")).toBeVisible();
  await expect.element(done.getByText("Skipped names or colors for Spacer.")).toBeVisible();
  // Any of these is for the full card.
  for (const more of [{ unchecked: true }, { lacksLooks: true }]) {
    await act(() => app.cad.set({ batch: agreedBatch(world, mergedState(more), reported) }));
    await expect.element(done).not.toBeInTheDocument();
    const mixed = page.getByRole("region", { name: "Merged" });
    await expect.element(mixed.getByText("Skipped names or colors for Spacer.")).toBeVisible();
    await expect.element(mixed.getByText(/Side plate/)).toBeVisible();
  }
});

// Send is there whenever new parts are. The failures (W1 to W11) are in the lane's list.
/** Copies of a part that Onshape has, which need no open part. */
const SPARES = [1, 2].map((nth): CadPlacedPart => {
  const { documentId, elementId, microversionId, configuration } = SOURCES[0]!;
  const source = { documentId, elementId, microversionId, configuration, versionId: null };
  return { ...newPart(nth, "Arm plate", nth / 10), part: { _tag: "known", source, partId: "P" } };
});
const send = button(/^Send to Onshape/);

// The first click must reach the displayed draft exactly once. A concurrent import or
// a server that doesn't distinguish the background shape must still block it.
it("sends from the robot while only the old shape is loading", async () => {
  await using app = await openRobot({
    assembly: robot(),
    draft: partOf("4", 932),
    syncing: true,
    readingShapeOnly: true,
  });
  await expect.element(send).toBeEnabled();
  await act(() => app.cad.set({ readingShapeOnly: false }));
  await expect.element(send).toBeDisabled();
  await act(() => app.cad.set({ readingShapeOnly: true }));
  await send.click();
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([{ input: { revision: 932, mergesWhenClean: true } }]),
  );
});

// A copy of a body from the open draft still needs the shape to find that body.
it("waits for the shape when sending a placed body from this draft", async () => {
  await using app = await openRobot({ ...sendable(BRACES), syncing: true, readingShapeOnly: true });
  await expect.element(send).toBeDisabled();
  await button(/^Back to /).click();
  await expect.element(page.getByText("Also sends 2 new parts in the assembly.")).toBeVisible();
  await expect.element(send).toBeDisabled();
  await act(() => app.cad.set({ syncing: false, readingShapeOnly: false }));
  await expect.element(send).toBeEnabled();
});

it("keeps Send enabled when blur saves while the old shape is loading", async () => {
  await using app = await openRobot({
    ...withNew([]),
    draft: partOf("4", 933),
    syncing: true,
    readingShapeOnly: true,
  });
  await expect.element(button(/^Back to Bracket/)).toBeVisible();
  await app.click("arm p1");
  await sizesCard.getByRole("button", { name: /^Bore lead-in/ }).click();
  const arrives = Promise.withResolvers<void>();
  app.cad.holdDrafts(arrives.promise);
  try {
    await userEvent.fill(sizesCard.getByRole("textbox", { name: /^Bore lead-in/ }), "0.06 in");
    // Focus leaves the field before the click. Its own save is already in the status stream.
    await act(() => send.element().focus());
    await vi.waitFor(() => expect(app.cad.draft()?.revision).toBe(934));
    await expect.element(send).toBeEnabled();
    await send.click();
  } finally {
    arrives.resolve();
  }
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([{ input: { revision: 934, mergesWhenClean: true } }]),
  );
});

it("explains a part read only on the disabled Send button", async () => {
  await using app = await openRobot({ assembly: robot(), draft: partOf("4", 302), syncing: true });
  const reason = "Your part is being read from Onshape.";
  await expect.element(send).toBeDisabled();
  await expect.element(page.getByText(reason)).not.toBeInTheDocument();
  await send.hover();
  await expect.element(page.getByText(reason)).toBeVisible();
  await act(() => app.cad.set({ syncing: false }));
  await expect.element(send).toBeEnabled();
  await expect.element(page.getByText(reason)).not.toBeInTheDocument();
});

it("W1 W10 W11 sends new parts with no part open, and says what is missing in the robot's document", async () => {
  const world = withNew(SPARES);
  await using app = await openRobot(world);
  await expect.element(badge(2)).toHaveTextContent("+2");
  await expect.element(send).toHaveAccessibleDescription(/2 new parts/);
  await shot("robot-send-without-part");
  // Its document has no Part Studio, and Onshape is where to add one.
  app.cad.refuse(new CadRequestError({ reason: "no-part-studio" }));
  await send.click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/The assembly's document has no Part Studio, .* Add an empty one/);
  await expect.element(send).toBeEnabled();
  await shot("robot-send-no-studio");
  app.cad.refuse(null);
  await send.click();
  const { on } = world.placing;
  await vi.waitFor(() => expect(sent(app, "apply")).toHaveLength(2));
  const { threadId: _, ...input } = sent(app, "apply").at(-1)!.input as CadApplyInput;
  expect(input).toEqual({ placing: { on, revision: 7 }, mergesWhenClean: true });
  // The panel stays at the robot when the part is open.
  await act(() => app.cad.set({ draft: sendable(SPARES, []).draft }));
  await expect.element(button(/^Back to /)).toBeVisible();
  await openParts();
});

it("W5 asks before it closes a part of another document, and says what is lost with it", async () => {
  const world = withNew(SPARES);
  await using app = await openRobot({ ...world, draft: draftOf([], 4) });
  const question = page.getByRole("alertdialog");
  await send.click();
  await expect.element(question).toMatchTextContent(/Close Gearbox plate and send\?/);
  await expect.element(question).not.toMatchTextContent(/is lost/);
  await expect.element(question).toMatchTextContent(/Its undo and redo steps are lost\./);
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect.element(question).not.toBeInTheDocument();
  expect(sent(app, "apply")).toEqual([]);

  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5) }));
  await expect
    .element(page.getByRole("img", { name: "3 changes, 2 new parts" }))
    .toHaveTextContent("3");
  await send.click();
  await expect.element(question).toMatchTextContent(/did not merge is lost, and so is its history/);
  await shot("robot-send-close-part");
  // While it is open, an agent works on both. The yes is to what the user saw, and the server refuses the rest.
  const placing = { ...world.placing, revision: 8, parts: SPARES.slice(1) };
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 6), placing }));
  await question.getByRole("button", { name: "Drop changes and send" }).click();
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([{ input: { closes: 5, placing: { revision: 7 } } }]),
  );
  expect(sent(app, "apply")[0]!.input).not.toHaveProperty("revision");
});

it("W6 W10 keeps the button, and says why it cannot be used and what to click", async () => {
  // Copies of a part of another document, and one that is not.
  const world = withNew([...BRACES, { ...SPARES[0]!, placedId: CadPlacedId.make("placed-3") }]);
  await using app = await openRobot({ ...world, draft: draftOf([], 4) });
  await expect.element(send).toBeDisabled();
  const reason = page.getByText(
    /^2 new parts are copies of Gearbox plate, .* paste its link under “Add a bought part”\.$/,
  );
  await expect.element(reason).toBeVisible();
  await expect.element(send).toHaveAccessibleDescription(/2 new parts are copies/);
  await shot("robot-send-stuck");
  // In the robot's own document it cannot be a bought part.
  const elsewhere = draftOf([], 5);
  const { documentId } = world.assembly.status.ref;
  const source = { ...elsewhere.manifest!.source, documentId };
  await act(() =>
    app.cad.set({ draft: { ...elsewhere, manifest: { ...elsewhere.manifest!, source } } }),
  );
  await expect.element(page.getByText(/open it from the assembly's own workspace/)).toBeVisible();
  await button("Take them back").click();
  await expect.element(send).toBeEnabled();
  expect(app.cad.now().placing?.parts.map(({ placedId }) => placedId)).toEqual(["placed-3"]);

  // The part's own changes are on their way.
  const own = sendable(SPARES);
  const plan = {
    source: own.draft.manifest.source,
    draftRevision: 3,
    operations: own.draft.operations,
  };
  await act(() =>
    app.cad.set({ draft: own.draft, batch: batchOf({ _tag: "checking" }, { plan }) }),
  );
  // It is shown here too, so nobody has to look for it beside the part.
  await expect.element(page.getByRole("region", { name: "Checking in Onshape" })).toBeVisible();
  await expect.element(send).toBeDisabled();
  await expect.element(send).toHaveAccessibleDescription(/^Finish the last send first/);
});

it("W10 keeps the button beside the last send when new parts came after it", async () => {
  // The draft of a revision is kept, so this one needs another than the tests before it.
  const one = sendable(SPARES, []);
  const world = { ...one, draft: { ...one.draft, revision: 13 } };
  const ready = sentBatch(world, {}, undefined, 13);
  await using app = await openRobot({ ...world, batch: ready });
  await expect.element(page.getByRole("region", { name: "Ready to merge" })).toBeVisible();
  // They are on the card, just as they are.
  await expect.element(send).not.toBeInTheDocument();
  const more = [...SPARES, { ...SPARES[0]!, placedId: CadPlacedId.make("placed-3") }];
  await act(() => app.cad.set({ placing: { ...world.placing, revision: 8, parts: more } }));
  await expect.element(button("3 new parts. Fit isn't checked.")).toHaveTextContent("+3");
  await expect.element(send).toBeDisabled();
  await expect.element(send).toHaveAccessibleDescription(/^Finish the last send first/);
  await shot("robot-send-after-send");

  // The first two are in Onshape now, and the open part has caught up.
  const merged = { mergedInto: null, microversionId: id("7"), unchecked: false } as never;
  const state = { _tag: "merged", ...(merged as object) } as CadBatchState;
  const batch = { ...sentBatch(world, null, state, 13), branchWorkspaceId: null };
  const { manifest } = world.draft;
  const microversionId = OnshapeMicroversionId.make(id("7"));
  const source = { ...manifest.source, microversionId };
  await act(() =>
    app.cad.set({
      batch,
      draft: { ...world.draft, revision: 14, manifest: { ...manifest, source } },
      placing: { ...world.placing, revision: 9, parts: more.slice(2) },
    }),
  );
  await expect.element(page.getByRole("region", { name: "Merged" })).toBeVisible();
  await send.click();
  await vi.waitFor(() =>
    expect(sent(app, "apply")).toMatchObject([
      { input: { revision: 14, placing: { revision: 9 } } },
    ]),
  );
});

it("W10 holds new parts back while nobody knows if a merge of the open part alone arrived", async () => {
  const one = sendable(SPARES, []);
  const draft = { ...one.draft, revision: 17 };
  const plan = { source: draft.manifest.source, draftRevision: 17, operations: [] };
  const state = { _tag: "discarded", mayBeInMain: true } as CadBatchState;
  const batch = { ...batchOf(state, { plan }), branchWorkspaceId: null };
  await using _app = await openRobot({ ...one, draft, batch });
  await expect.element(send).toBeDisabled();
  await expect.element(send).toHaveAccessibleDescription(/^Finish the last send first/);
  await expect.element(page.getByRole("region", { name: /check Onshape/ })).toBeVisible();
});

it("W5 W10 asks to close a part only once it is known what its last send left, and not any more when that comes up", async () => {
  const world = withNew(SPARES);
  const draft = draftOf([], 18);
  const plan = { source: draft.manifest!.source, draftRevision: 18, operations: [] };
  const state = { _tag: "discarded", mayBeInMain: true } as CadBatchState;
  const doubtful = { ...batchOf(state, { plan }), branchWorkspaceId: null };
  await using app = await openRobot({ ...world, draft });
  await send.click();
  const question = page.getByRole("alertdialog");
  await expect.element(question).toBeVisible();
  await act(() => app.cad.set({ batch: doubtful }));
  await expect.element(question).not.toBeInTheDocument();
  await expect.element(send).toBeDisabled();
  expect(sent(app, "apply")).toEqual([]);

  // The part and its batch are there, and its draft is still on the way.
  const answer = Promise.withResolvers<void>();
  app.cad.holdDrafts(answer.promise);
  const next = { ...doubtful, plan: { ...plan, draftRevision: 19 } };
  await act(() => app.cad.set({ draft: draftOf([], 19), batch: next }));
  await expect.element(send).toBeDisabled();
  await act(() => answer.resolve());
  await expect.element(send).toHaveAccessibleDescription(/^Finish the last send first/);
});

it("W5 does not ask about a part that another one has replaced while a number was saved", async () => {
  const world = withNew(SPARES);
  await using app = await openRobot({ ...world, draft: draftOf([], 20) });
  await app.click("placed-1");
  const saved = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  app.cad.answerPlacing(saved.promise);
  await moved("Up").fill("20");
  await send.click();
  // The other window opens one whose draft takes longer than the number.
  app.cad.holdDrafts(read.promise);
  const other = draftOf([], 21);
  const { manifest } = other;
  const source = { ...manifest!.source, elementId: OnshapeElementId.make(id("5")) };
  await act(() => app.cad.set({ draft: { ...other, manifest: { ...manifest!, source } } }));
  saved.resolve();
  await vi.waitFor(() => expect(app.cad.now().placing?.revision).toBe(8));
  await expect.element(send).toBeDisabled();
  expect(page.getByRole("alertdialog").elements()).toEqual([]);
  await act(() => read.resolve());
  await expect.element(send).toBeEnabled();
  expect(page.getByRole("alertdialog").elements()).toEqual([]);
  expect(sent(app, "apply")).toEqual([]);
});

it("W10 does not hold new parts back for a merge of the open part alone that is over", async () => {
  const one = sendable(SPARES, []);
  const { manifest } = one.draft;
  const merged = { mergedInto: null, microversionId: id("7"), unchecked: false } as never;
  const state = { _tag: "merged", ...(merged as object) } as CadBatchState;
  const plan = { source: manifest.source, draftRevision: 15, operations: [] };
  const batch = { ...batchOf(state, { plan }), branchWorkspaceId: null };
  const source = { ...manifest.source, microversionId: OnshapeMicroversionId.make(id("7")) };
  const draft = { ...one.draft, revision: 16, manifest: { ...manifest, source } };
  await using app = await openRobot({ ...one, draft, batch });
  await send.click();
  await vi.waitFor(() => expect(sent(app, "apply")).toMatchObject([{ input: { revision: 16 } }]));
});

// The failures F1 to F12 of a part drawn from nothing are in the lane's list for placing parts.

const LINK = "https://cad.onshape.com/documents/1/w/2/e/3";
const linkField = page.getByRole("textbox", { name: "Onshape Part Studio link" });
const openLinkForm = async () => {
  const send = button(/^Send to Onshape/);
  await expect.element(send).toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  await send.click();
};
/** A part drawn from nothing, which Onshape has never seen. */
const drawnHere = (revision: number) => ({
  ...draftOf(CHANGES, revision),
  manifest: null,
  baseFeatures: [],
});
const isSentWith = (
  app: Awaited<ReturnType<typeof openRobot>>,
  placing: CadPlacing,
  from: number,
) =>
  vi.waitFor(() =>
    expect(app.cad.calls).toMatchObject([
      { method: "setTarget", input: { revision: from, url: LINK } },
      {
        method: "apply",
        input: { revision: from + 1, placing: { on: placing.on, revision: placing.revision } },
      },
    ]),
  );

it("F1 F2 F3 sends a part drawn from nothing with its copies, once it has a place", async () => {
  const world = { ...withNew(BRACES), draft: drawnHere(13) };
  await using app = await openRobot(world);
  await expect
    .element(page.getByRole("img", { name: "3 changes, 2 new parts" }))
    .toHaveTextContent("3");
  await expect.element(badge(2)).toBeVisible();
  await expect.element(page.getByText(/not in the assembly's workspace/)).not.toBeInTheDocument();
  await openLinkForm();
  await expect.element(linkField).toHaveFocus();
  await expect
    .element(page.getByText(/^Add an empty Part Studio to the assembly's document in Onshape/))
    .toBeVisible();
  await expect.element(page.getByText(/new document/)).not.toBeInTheDocument();
  await linkField.fill(LINK);
  await shot("robot-new-part-link");
  await button(/^Send to Onshape/).click();
  await isSentWith(app, world.placing, 13);
  await expect.element(linkField).not.toBeInTheDocument();
});

it("F3 sends the copies along from beside the part, too", async () => {
  const world = { ...withNew(BRACES), draft: drawnHere(23) };
  await using app = await openRobot(world);
  await button(/^Back to /).click();
  await openLinkForm();
  await expect.element(page.getByText(/the new parts in the assembly go together/)).toBeVisible();
  await linkField.fill(LINK);
  await button(/^Send to Onshape/).click();
  await isSentWith(app, world.placing, 23);
});

it("F5 F7 stays open and says why nothing was sent", async () => {
  const world = { ...withNew(BRACES), draft: drawnHere(33) };
  await using app = await openRobot(world);
  await openLinkForm();
  await linkField.fill(`${LINK}4`);
  app.cad.refuse(new CadRequestError({ reason: "assembly-elsewhere" }));
  await button(/^Send to Onshape/).click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/in the same Onshape document and the same workspace/);
  app.cad.refuse(null);
  await linkField.fill(LINK);
  await button(/^Send to Onshape/).click();
  await vi.waitFor(() => expect(sent(app, "apply")).toHaveLength(1));
});

it("F6 F9 leads to another link when the place is taken, or is of another document", async () => {
  const world = sendable(BRACES);
  const draft = { ...world.draft, baseFeatures: [] };
  const taken = sentBatch(world, null, {
    _tag: "failed",
    failure: { _tag: "target-not-empty", featureCount: 1 },
  });
  await using app = await openRobot({ ...world, draft, batch: taken });
  await button("Use another link").click();
  await button("Delete branch").click();
  await expect.element(linkField).toBeVisible();
  await button("Cancel").click();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect
    .element(button(/^Send to Onshape/))
    .not.toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  // Linked elsewhere before anything was placed, and not merged yet.
  await act(() => app.cad.set({ draft: { ...draftOf(CHANGES, 4), baseFeatures: [] } }));
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect
    .element(button(/^Send to Onshape/))
    .toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  await expect.element(page.getByText(/not in the assembly's workspace/)).not.toBeInTheDocument();
});

it("F12 leaves the list of parts closed for as long as the user does", async () => {
  await using _app = await openRobot({ assembly: robot(), draft: draftOf(CHANGES, 4) });
  await openParts();
  await list.getByRole("button", { name: /^Close/ }).click();
  await expect.element(list).not.toBeInTheDocument();
  await button(/^Back to /).click();
  await button("Back to Practice robot").click();
  await expect.element(button("10 parts")).toHaveTextContent("10");
  await expect.element(list).not.toBeInTheDocument();
  await button(/^\d+ parts$/).click();
  await expect.element(list).toBeVisible();
});

it("F13 never offers to merge a part away from its copies", async () => {
  const draft = { ...draftOf(CHANGES, 3), baseFeatures: [] };
  const problems = { _tag: "ready-to-merge", problems: [] } as const;
  const batch = batchOf(problems, { batchId: CadBatchId.make("batch-elsewhere") });
  await using app = await openRobot({ ...withNew(BRACES), draft, batch });
  const ready = page.getByRole("region", { name: "Ready to merge" });
  await expect.element(ready.getByText(/would leave them behind/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Merge/ })).not.toBeInTheDocument();
  await button(/^Back to /).click();
  await expect.element(ready.getByText(/would leave them behind/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Merge/ })).not.toBeInTheDocument();
  await ready.getByRole("button", { name: "Use another link" }).click();
  await button("Delete branch").click();
  await expect.element(linkField).toBeVisible();
  await button("Cancel").click();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  // Another part is opened, which has its place.
  await openLinkForm();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5) }));
  await expect.element(linkField).not.toBeInTheDocument();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect
    .element(button(/^Send to Onshape/))
    .not.toHaveAccessibleDescription(/Choose an empty Part Studio first/);
});

// The failures G1 to G9 are in the lane's list for placing parts.

it("opens the list at all new parts by keyboard, even with a search or a missing shape", async () => {
  const world = withNew([...BRACES, newPart(3, "Gusset", 0, "own-2")], ["placed-3"]);
  await using app = await openRobot(world, 540);
  await openParts();
  await list.getByRole("searchbox").fill("motor");
  const count = badge(3);
  await expect.element(count).toHaveTextContent("+3");
  count.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(list.getByRole("searchbox")).toHaveValue("");
  const first = list.getByRole("button", { name: "Tower brace <1>" });
  await expect.element(first).toHaveFocus();
  await expect.element(list.getByRole("button", { name: /Gusset/ })).toBeInViewport();
  await list.getByRole("button", { name: "Close" }).click();
  await count.click();
  await expect.element(first).toHaveFocus();
  expect(app.asked.lit).toEqual([]);
});

it("G1 counts the new parts beside Onshape's, also when there is nothing else", async () => {
  {
    await using _app = await openRobot(withNew(BRACES));
    await openParts();
    await list.getByRole("button", { name: "Close" }).click();
    await expect
      .element(button("12 parts. 2 new parts, only on this computer. Fit isn't checked."))
      .toBeVisible();
    await expect.element(badge(2)).toBeVisible();
  }
  const { assembly, placing } = withNew(BRACES);
  const pieces = { ...assembly.pieces, assembly: assemblyOf([]) };
  await using _app = await openRobot({ assembly: { ...assembly, pieces }, placing });
  await openParts();
  await expect.element(list.getByRole("searchbox", { name: "Search 2 parts" })).toBeVisible();
  await expect.element(page.getByText("This assembly is empty.")).not.toBeInTheDocument();
  await list.getByRole("button", { name: "Close" }).click();
  await expect.element(badge(2)).toHaveTextContent("+2");
  await expect.element(button(/^\d+ parts/)).not.toBeInTheDocument();
  await badge(2).click();
  await expect.element(list.getByRole("button", { name: "Tower brace <1>" })).toHaveFocus();
});

const minute = (nth: number) => `2026-04-01T10:${String(nth).padStart(2, "0")}:00.000Z`;
/** What the agent does on the server, a minute after what it did before. */
const agentIn = (
  app: Awaited<ReturnType<typeof openRobot>>,
  world: ReturnType<typeof withNew>,
  on = thread,
) => {
  let now = 0;
  let { placing } = world;
  return {
    /** The user writes to it. */
    hears: () => {
      now += 1;
      return act(() => noteUserMessage(on.id, minute(now)));
    },
    draws: () => {
      now += 1;
      return act(() =>
        app.cad.set({ draft: draftOf(CHANGES, 10 + now), draftEditedAt: minute(now) }),
      );
    },
    places: () => {
      now += 1;
      placing = { ...placing, revision: placing.revision + 1, agentEditedAt: minute(now) };
      return act(() => app.cad.set({ placing }));
    },
  };
};
const onPart = () => expect.element(button("Back to Practice robot")).toBeVisible();
const onRobot = () => expect.element(button(/^Back to Gearbox plate/)).toBeVisible();

it("G3 G4 G5 goes along with the agent until the user goes elsewhere, and again after their next message", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot({ ...world, draft: draftOf([], 4) });
  const agent = agentIn(app, world);
  await onRobot();
  // The user's own edit.
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5) }));
  await onRobot();
  await agent.draws();
  await onPart();
  await agent.places();
  await onRobot();
  await agent.draws();
  await onPart();
  await button("Back to Practice robot").click();
  await agent.draws();
  await agent.draws();
  await onRobot();
  await agent.hears();
  await onRobot();
  await agent.draws();
  await onPart();
  // Back at the robot, and then to the agent again, they go along once more.
  await button("Back to Practice robot").click();
  await button(/^Back to Gearbox plate/).click();
  await agent.places();
  await onRobot();
});

it("G2 stays while the user has something going", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot({ ...world, draft: draftOf(CHANGES, 4) });
  const agent = agentIn(app, world);
  await openParts();
  const row = list.getByRole("button", { name: "Tower brace <1>" });
  await row.click();
  await agent.draws();
  await onRobot();
  await row.click();
  await expect.element(row).toHaveAttribute("aria-pressed", "false");
  await agent.draws();
  await onPart();
  await button("Back to Practice robot").click();
  await agent.hears();

  await button("Measure").click();
  await agent.draws();
  await onRobot();
  await button("Measure").click();

  // What was picked before the message goes with it.
  await openParts();
  await row.click();
  await agent.hears();
  await list.getByRole("searchbox").fill("brace");
  await agent.draws();
  await onRobot();
  await act(() => (document.activeElement as HTMLElement).blur());
  await agent.hears();
  await agent.draws();
  await onPart();
});

it("G2 keeps a link of a bought part and the choice behind it", async () => {
  const world = { ...withNew(BRACES), bought: [] };
  await using app = await openRobot({ ...world, draft: draftOf(CHANGES, 4) }, 760, buyer);
  const agent = agentIn(app, world);
  const field = page.getByRole("textbox", { name: "Link of a bought part" });
  await openParts();
  await button("Add a bought part").click();
  await field.fill("https://cad.onshape.com/documents/several");
  await button("Load").click();
  const question = page.getByText("There are several parts in version V4. Which one?");
  await expect.element(question).toBeVisible();
  await expect.element(button("Add a bought part")).toBeDisabled();
  await agent.draws();
  await expect.element(question).toBeVisible();
  await button("Gear 40T").click();
  await expect.element(field).toHaveValue("");
});

it("G2 stays through a drag with the middle button, or with one finger of two", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot({ ...world, draft: draftOf(CHANGES, 4) });
  const agent = agentIn(app, world);
  const pointer = (type: string, target: EventTarget, pointerId = 1) =>
    act(() =>
      target.dispatchEvent(
        new PointerEvent(type, { bubbles: true, button: 1, buttons: 4, pointerId }),
      ),
    );
  await pointer("pointerdown", app.viewer.canvas);
  await agent.draws();
  await onRobot();
  await pointer("pointerdown", app.viewer.canvas, 2);
  await pointer("pointerup", app.viewer.canvas, 2);
  await agent.draws();
  await onRobot();
  await pointer("pointerup", document.body);
  await agent.draws();
  await onPart();
});

it("G2 keeps the name of a milestone that is not saved yet", async () => {
  const world = withNew(BRACES);
  const rebuild = { rebuilding: null, result: rebuiltHere(4) };
  const draft = draftOf(CHANGES, 4);
  await using app = await openRobot({ ...world, draft, rebuild }, 760, saver);
  const agent = agentIn(app, world, saver);
  await button(/^Back to Gearbox plate/).click();
  await agent.hears();
  await button("Save milestone").click();
  const name = page.getByRole("textbox", { name: "Milestone name" });
  await name.fill("Before the holes");
  await act(() => (document.activeElement as HTMLElement).blur());
  await agent.places();
  await expect.element(name).toHaveValue("Before the holes");
  await button("Cancel").click();
  await agent.places();
  await onRobot();
});

it("G2 stays while the user looks at a milestone", async () => {
  const world = withNew(BRACES);
  const rebuild = { rebuilding: null, result: rebuiltHere(4) };
  const kept = { draft: draftOf(CHANGES, 4), rebuild, milestones: [milestoneOf("Kept", 3)] };
  await using app = await openRobot({ ...world, ...kept }, 760, saver);
  const agent = agentIn(app, world, saver);
  await button(/^Back to Gearbox plate/).click();
  await agent.hears();
  await button("Kept, a milestone").click();
  const compared = page.getByRole("region", { name: "Kept compared with now" });
  await expect.element(compared).toBeVisible();
  await agent.places();
  await expect.element(compared).toBeVisible();
  // Their next message goes to the agent, who has it from there.
  await agent.hears();
  await agent.places();
  await onRobot();
});

it("G2 stays while the user looks at another shape, or has a menu open", async () => {
  const world = withNew(BRACES);
  const rebuild = { rebuilding: null, result: rebuiltHere(4) };
  const draft = draftOf(CHANGES, 4);
  await using app = await openRobot({ ...world, draft, rebuild }, 760, saver);
  const agent = agentIn(app, world, saver);
  await button("Views").click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  await agent.draws();
  await expect.element(page.getByRole("menu")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await agent.draws();
  await onPart();
  await button("Main, from Onshape").click();
  await agent.places();
  await onPart();
  await button(/^Now, /).click();
  await agent.places();
  await onRobot();
});

it("G4 goes along in a narrow window too, where the panel lies over the chat", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot({ ...world, draft: draftOf(CHANGES, 4) });
  const agent = agentIn(app, world);
  await page.viewport(900, 700);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await onRobot();
  await agent.draws();
  await onPart();
  // So small that the sidebar is a dialog too, which is closed.
  await page.viewport(700, 700);
  await onPart();
  await agent.places();
  await onRobot();
});

it("the chat's wish to see the part from before a message goes before the agent's place", async () => {
  const world = withNew(BRACES);
  const before = milestoneOf(null, 2, { milestoneId: CadMilestoneId.make("request-0") });
  const kept = {
    ...world,
    draft: draftOf(CHANGES, 4),
    rebuild: { rebuilding: null, result: rebuiltHere(4) },
    requests: [
      {
        messageId: MessageId.make(`${asker.id}-user-0`),
        before,
        changes: 1,
        isInDraft: true,
        keptIn: null,
      },
    ],
  };
  await using app = await openRobot(kept, 760, asker);
  const agent = agentIn(app, world, asker);
  await agent.places();
  await onRobot();
  const ref = scopeThreadRef(ENVIRONMENT_ID, asker.id);
  // Closed, so that the panel comes up with both: the agent's last place and the wish.
  await act(() => useRightPanelStore.getState().close(ref));
  await agent.places();
  await page.getByRole("button", { name: "Show before this" }).click();
  await onPart();
  const card = page.getByRole("region", { name: /^Before “.*” compared/ });
  await expect.element(card).toBeVisible();
  await agent.places();
  await onPart();

  // The same with the part on screen already, where the wish moves nothing.
  await agent.hears();
  await agent.places();
  await onRobot();
  await agent.draws();
  await onPart();
  await card.getByRole("button", { name: "Close" }).click();
  await agent.hears();
  await page.getByRole("button", { name: "Show before this" }).click();
  await expect.element(card).toBeVisible();
  await agent.places();
  await onPart();
  await expect.element(card).toBeVisible();
});

it("G4 a question that left the screen holds nothing back", async () => {
  const world = { ...withNew(BRACES.slice(0, 1)), draft: drawnHere(43) };
  await using app = await openRobot({
    ...world,
    placing: { ...world.placing, canUndo: true },
  });
  const drawsHere = (nth: number) =>
    act(() => app.cad.set({ draft: drawnHere(43 + nth), draftEditedAt: minute(nth) }));
  await openLinkForm();
  await expect.element(linkField).toBeVisible();
  await drawsHere(1);
  await expect.element(linkField).toBeVisible();
  // Without the new parts there is still the drawn one to send, so only the user puts it away.
  await act(() => app.cad.set({ placing: { ...world.placing, revision: 9, parts: [] } }));
  await expect.element(linkField).toBeVisible();
  await button("Cancel").click();
  await expect.element(linkField).not.toBeInTheDocument();
  await drawsHere(2);
  await onPart();
});

it("G3 stays where the user went before the agent did anything", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot({ ...world, draft: draftOf(CHANGES, 4) });
  const agent = agentIn(app, world);
  await button(/^Back to Gearbox plate/).click();
  await agent.places();
  await onPart();
  await agent.hears();
  await agent.places();
  await onRobot();
  // What the agent did before the message says nothing about where it goes next.
  await agent.hears();
  await button(/^Back to Gearbox plate/).click();
  await button("Back to Practice robot").click();
  await agent.draws();
  await onRobot();
});

it("G6 G10 an edit from before does not change the view later, nor what another window does", async () => {
  const world = { ...withNew(BRACES), draft: draftOf(CHANGES, 4) };
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const at = (nth: number) => ({ ...thread, lastMessageAt: DateTime.makeUnsafe(minute(nth)) });
  {
    await using app = await openRobot(world, 760, at(1));
    // Another window saves its own view.
    const key = `t3code:cad-view:${scopedThreadKey(ref)}`;
    localStorage.setItem(key, '"part"');
    await act(() => window.dispatchEvent(new StorageEvent("storage", { key, newValue: '"part"' })));
    await onRobot();
    // It came while nobody looked, and the user has written since.
    await act(() => useRightPanelStore.getState().close(ref));
    await expect.element(button(/^Back to Gearbox plate/)).not.toBeInTheDocument();
    await act(() => app.cad.set({ draftEditedAt: minute(2) }));
    await act(() => noteUserMessage(thread.id, minute(3)));
    await act(() => useRightPanelStore.getState().open(ref, "cad"));
    await onRobot();
    await act(() => app.cad.set({ draftEditedAt: minute(4) }));
    await onPart();
    await button("Back to Practice robot").click();
  }
  // After a restart too, although the user has written nothing new.
  await using app = await openRobot({ ...world, draftEditedAt: minute(4) }, 760, at(3), true);
  await expect.element(badge(2)).toBeVisible();
  await onRobot();
  await act(() => noteUserMessage(thread.id, minute(5)));
  await onRobot();
  // What is no time does not get in the way of the next one.
  await act(() => app.cad.set({ draftEditedAt: "zzz" }));
  await act(() => app.cad.set({ draftEditedAt: minute(6) }));
  await onPart();
});

const sourceOfDrive = { kind: "assumption", detail: "Parallel axes" } as const;
const shaft = { direction: [1, 0, 0], source: sourceOfDrive };
const driveStudy: CadDrive.Study = {
  revision: "before",
  state: "proposed",
  history: null,
  notes: [],
  gaps: [],
  unlistedParts: 4,
  review: { reinspect: [], removed: [], omissionsChanged: false },
  proposal: {
    groups: [
      {
        key: "input",
        kind: "motor",
        pieces: ["arm gear motor"],
        source: sourceOfDrive,
        axis: shaft,
        motor: { model: "Kraken X60", facing: ["along"], source: sourceOfDrive },
      },
      {
        key: "roller",
        kind: "shaft",
        pieces: ["arm p2"],
        source: sourceOfDrive,
        axis: shaft,
        drive: {
          from: "input",
          kind: "crossed_belt",
          teeth: { driver: 30, driven: 24 },
          source: sourceOfDrive,
        },
      },
    ],
    omissions: ["No load included"],
  },
};

it("shows a drive only on its drawing and previews parts without disturbing a pick", async () => {
  const world = withNew([]);
  await using app = await openRobot(world, 360);
  const toggle = button("Drive check");
  await expect.element(button("Measure")).toBeVisible();
  await expect.element(toggle).not.toBeInTheDocument();
  await act(() => app.cad.set({ drive: { study: driveStudy, check: null } }));
  await toggle.click();
  const drive = page.getByRole("region", { name: "Drive" });
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/1\.25× motor/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/reversed/));
  const frame = app.viewer.canvas.closest("[data-cad-frame]")!;
  expect(frame.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    drive.element().getBoundingClientRect().top,
  );
  await shot("drive-narrow");
  await app.click("arm b2");
  await drive.getByRole("button", { name: /roller/ }).hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm b2", "arm p2"]));
  await button("Close drive check").click();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["arm b2"]));
  await toggle.click();
  await act(() =>
    app.cad.set({
      assembly: { ...world.assembly, status: { ...world.assembly.status, isLoading: true } },
    }),
  );
  await expect.element(toggle).not.toBeInTheDocument();
  await expect.element(drive).not.toBeInTheDocument();
  await act(() =>
    app.cad.set({
      assembly: world.assembly,
      drive: {
        study: {
          ...driveStudy,
          state: "stale",
          proposal: null,
          review: { ...driveStudy.review, reinspect: ["roller"] },
        },
        check: null,
      },
    }),
  );
  await expect.element(toggle).toBeVisible();
  if (drive.elements().length === 0) await toggle.click();
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/CAD changed/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/roller/));
  await vi.waitFor(() => expect(drive.element().textContent).not.toMatch(/1\.25/));
});

it("marks an unloaded speed ceiling and limits estimates to the named pair in this position", async () => {
  const study = {
    ...driveStudy,
    gaps: [
      {
        group: "roller",
        from: { id: "arm p2", name: "Plate" },
        to: { id: "bumper", name: "Bumper" },
        boxGapMm: 28.2,
        closerBox: { id: "arm p1", name: "Other plate" },
      },
    ],
  };
  await using app = await openRobot({
    ...withNew([]),
    drive: {
      study,
      check: {
        revision: study.revision,
        output: "roller",
        mode: { value: "standard", source: sourceOfDrive },
        goal: { speed: 8000, unit: "rpm", source: sourceOfDrive },
      },
    },
  });
  await button("Drive check").click();
  const drive = page.getByRole("region", { name: "Drive" });
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/7,500 rpm/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/Out of reach/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/28\.2 mm/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/Plate/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/Bumper/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/Other plate/));
  await vi.waitFor(() => expect(drive.element().textContent).toMatch(/Usable stroke unknown/));
  await shot("drive-goal");
  await act(() => app.cad.set({ drive: { study: driveStudy, check: null } }));
  await vi.waitFor(() => expect(drive.element().textContent).not.toMatch(/7,500 rpm/));
  await vi.waitFor(() => expect(drive.element().textContent).not.toMatch(/28\.2 mm/));
});

it("keeps the frame still during a drag and displays small reductions accurately", async () => {
  const proposal = driveStudy.proposal!;
  const study = {
    ...driveStudy,
    proposal: {
      ...proposal,
      groups: proposal.groups.map((group) =>
        group.drive?.kind === "crossed_belt"
          ? { ...group, drive: { ...group.drive, teeth: { driver: 1, driven: 64 } } }
          : group,
      ),
    },
  };
  await using app = await openRobot({ ...withNew(BRACES), drive: { study, check: null } });
  await button("Drive check").click();
  const ratio = page.getByText(/0\.01563× motor/);
  const frame = app.viewer.canvas.closest("[data-cad-frame]")!;
  await app.click("placed-1");
  const up = slider("Up");
  await expect.element(up).toBeVisible();
  const height = frame.clientHeight;
  app.viewer.project = ([x, , z]) => ({ x: 380 + x * 1000, y: frame.clientHeight / 2 - z * 1000 });
  await drag(
    up.element(),
    { x: 0, y: -60 },
    () => {
      expect(frame.clientHeight).toBe(height);
      expect(
        ratio.elements().every((element) => !element.checkVisibility({ visibilityProperty: true })),
      ).toBe(true);
    },
    { steps: 5 },
  );
  await vi.waitFor(() => expect(placeOf(app, "placed-1")).toEqual([1100, 0, 60]));
  await expect.element(ratio).toBeVisible();
});

it("follows a fresh check on another output and shows what rules out the goal", async () => {
  const proposal = driveStudy.proposal!;
  const study = {
    ...driveStudy,
    proposal: {
      ...proposal,
      groups: [
        { key: "spare", kind: "shaft" as const, pieces: ["arm p1"], source: sourceOfDrive },
        ...proposal.groups,
      ],
    },
  };
  await using app = await openRobot({ ...withNew([]), drive: { study, check: null } });
  await button("Drive check").click();
  const drive = page.getByRole("region", { name: "Drive" });
  const output = drive.getByRole("combobox");
  await output.selectOptions("spare");
  await expect.element(output).toHaveValue("spare");
  await act(() =>
    app.cad.set({
      drive: {
        study,
        check: {
          revision: study.revision,
          output: "roller",
          mode: { value: "standard", source: sourceOfDrive },
          goal: {
            speed: 5000,
            unit: "rpm",
            source: sourceOfDrive,
            includesBranches: true,
            efficiency: { value: 0.9, source: sourceOfDrive },
            load: {
              unit: "N m",
              resistance: 12,
              source: { kind: "assumption", detail: "Heavy load" },
            },
          },
        },
      },
    }),
  );
  await expect.element(output).toHaveValue("roller");
  await expect.element(drive.getByRole("img", { name: /Assumption.*Heavy load/ })).toBeVisible();
  await drive.getByText("Out of reach").click();
  await vi.waitFor(() => expect(drive.element().textContent).toContain("nominal stall effort"));
});

it("edits a belt without accepting the path, then asks about the whole current study", async () => {
  const other: CadDrive.Group = {
    key: "other output",
    kind: "shaft",
    pieces: ["arm p1"],
    source: sourceOfDrive,
    drive: { from: "roller", kind: "crossed_belt", source: sourceOfDrive },
  };
  const original = driveStudy.proposal!;
  const proposal = { ...original, groups: [...original.groups, other] };
  const study = {
    ...driveStudy,
    proposal,
    review: { ...driveStudy.review, removed: ["old shaft"] },
  };
  const check = { revision: study.revision, output: "roller" };
  await using app = await openRobot({ ...withNew([]), drive: { study, check } }, 420);
  await button("Drive check").click();
  const drive = page.getByRole("region", { name: "Drive" });
  await drive.getByRole("button", { name: "Open", exact: true }).click();
  await vi.waitFor(() => expect(app.cad.reviews).toHaveLength(1));
  const first = app.cad.reviews[0]!;
  expect(first.revision).toBe("before");
  if (first.change.action !== "propose") throw new Error("A correction must propose, never accept");
  const corrected = first.change.proposal;
  expect(corrected.groups[0]).toEqual(proposal.groups[0]);
  expect(corrected.groups[2]).toEqual(other);
  expect(corrected.groups[1]?.drive).toMatchObject({
    kind: "open_belt",
    teeth: { driver: 30, driven: 24 },
    source: { kind: "assumption" },
  });
  expect(corrected.omissions).toEqual(proposal.omissions);
  const next = { ...study, revision: "corrected", proposal: corrected };
  await act(() => app.cad.set({ drive: { study: next, check: null } }));
  await expect.element(drive.getByRole("combobox")).toHaveValue("roller");
  await vi.waitFor(() => expect(drive.element().textContent).not.toMatch(/reversed/));
  await button("Looks right").click();
  const dialog = page.getByRole("alertdialog");
  await vi.waitFor(() => expect(dialog.element().textContent).toMatch(/other output/));
  await vi.waitFor(() => expect(dialog.element().textContent).toMatch(/old shaft/));
  await vi.waitFor(() => expect(dialog.element().textContent).toMatch(/No load included/));
  await shot("drive-review");
  await act(() => app.cad.set({ drive: { study: { ...next, revision: "newer" }, check: null } }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(app.cad.reviews).toHaveLength(1);
  await button("Looks right").click();
  await button("Accept drive").click();
  await vi.waitFor(() =>
    expect(app.cad.reviews[1]).toMatchObject({ revision: "newer", change: { action: "accept" } }),
  );
  await expect.element(drive.getByRole("img", { name: "Accepted" })).not.toBeInTheDocument();
  await act(() =>
    app.cad.set({
      drive: {
        study: {
          ...next,
          revision: "accepted",
          state: "confirmed",
          proposal: null,
          confirmed: corrected,
        },
        check: null,
      },
    }),
  );
  await expect.element(drive.getByRole("img", { name: "Accepted" })).toBeVisible();
  await button("Edit path").click();
  await expect.element(drive.getByRole("button", { name: "Crossed", exact: true })).toBeVisible();
  expect(app.cad.reviews).toHaveLength(2);
});

it("can link a picked motor without guessing a ratio or a direction", async () => {
  const { drive: _drive, ...roller } = driveStudy.proposal!.groups[1]!;
  const existing: CadDrive.Group = {
    key: "motor-1",
    kind: "fixed",
    pieces: ["arm p1"],
    source: sourceOfDrive,
  };
  const study = { ...driveStudy, proposal: { groups: [existing, roller], omissions: [] } };
  await using app = await openRobot({ ...withNew([]), drive: { study, check: null } });
  await button("Drive check").click();
  await button("Pick motor").click();
  await app.click("arm gear motor");
  await button("Link motor").click();
  await vi.waitFor(() => expect(app.cad.reviews).toHaveLength(1));
  const { change } = app.cad.reviews[0]!;
  if (change.action !== "propose") throw new Error("Expected a motor proposal");
  expect(change.proposal.groups).toContainEqual(existing);
  const input = change.proposal.groups.find((group) => group.kind === "motor")!;
  expect(input.key).toBe("motor-2");
  expect(input.pieces).toEqual(["arm gear motor"]);
  const link = change.proposal.groups.find((group) => group.key === "roller")!.drive!;
  expect(link).toMatchObject({ kind: "other", from: input.key, unit: "rev/rev" });
  expect(link).not.toHaveProperty("magnitude");
  expect(link).not.toHaveProperty("sense");
});

it("tries a different speed without saving or changing the agent's target", async () => {
  const check: CadDrive.CheckInput = {
    revision: driveStudy.revision,
    output: "roller",
    goal: { speed: 8000, unit: "rpm", source: sourceOfDrive },
    mode: { value: "standard", source: sourceOfDrive },
  };
  await using app = await openRobot({ ...withNew([]), drive: { study: driveStudy, check } });
  await button("Drive check").click();
  const drive = page.getByRole("region", { name: "Drive" });
  const roller = drive.getByRole("button", { name: /roller/ });
  await expect.element(roller).toHaveAttribute("aria-expanded", "false");
  await roller.click();
  await expect.element(drive.getByRole("button", { name: "Crossed", exact: true })).toBeVisible();
  await roller.click();
  await button("Edit goal").click();
  const field = drive.getByRole("textbox", { name: "Goal" });
  for (const invalid of ["0", "6,000", "0." + "0".repeat(323) + "5"]) {
    await field.fill(invalid);
    await expect.element(button("Try speed")).toBeDisabled();
  }
  await field.fill("6000.5");
  await button("Try speed").click();
  await vi.waitFor(() => expect(drive.element().textContent).toContain("6,000.5 rpm"));
  expect(drive.element().textContent).not.toContain("Out of reach");
  await button("Edit goal").click();
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue("6000.5");
  expect(app.cad.reviews).toHaveLength(0);
  expect(app.cad.now().drive?.check).toEqual(check);
  await button("Close drive check").click();
  await button("Drive check").click();
  await vi.waitFor(() => expect(drive.element().textContent).toContain("8,000 rpm"));
});

/** Two new braces on an assembly whose mates are known, on a Weaver that can hold them. */
const holdable = () => {
  const world = withNew(BRACES);
  const { pieces, ...more } = world.assembly;
  const { assembly } = withMates().pieces;
  const known = { ...pieces.assembly, pieces: assembly.pieces, mates: MATES };
  return {
    ...world,
    assembly: { ...more, pieces: { ...pieces, assembly: known } },
    placing: { ...world.placing, canHold: true as const },
  };
};
/** After a sync that brought another part under the id of the bumper. The model is still the one from before. */
const withOtherBumper = ({ status, pieces }: ReturnType<typeof holdable>["assembly"]) => {
  const revision = (lastRevision += 1);
  const ref = { ...pieces.assembly.ref, microversionId: OnshapeMicroversionId.make(id("9")) };
  const now = pieces.assembly.pieces.map((one) =>
    one.path[0] === "bumper" ? { ...one, shape: { source: BOLT, partId: "JHD" } } : one,
  );
  return {
    status: { ...status, ref, revision },
    pieces: { revision, assembly: { ...pieces.assembly, ref, pieces: now } },
  };
};
const heldTo = (app: Awaited<ReturnType<typeof openRobot>>) =>
  app.cad.now().placing?.parts.map(({ hold }) => hold?.to ?? null);

it("holds a new part to the one that is clicked, as one step, and lets it go again", async () => {
  await using app = await openRobot(holdable());
  await app.click("placed-1");
  await button("Hold").click();
  await expect.element(page.getByText("Click the part that holds it")).toBeVisible();
  await shot("robot-hold-choosing");
  await app.click("bumper");
  const held = page
    .getByRole("group", { name: "What holds it" })
    .getByRole("button", { name: "Bumper" });
  await expect.element(held).toBeVisible();
  await vi.waitFor(() => expect(heldTo(app)).toEqual(["bumper", null]));
  // The new part is still the one that is picked.
  expect(app.asked.lit).toEqual(["placed-1"]);
  await held.hover();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["placed-1", "bumper"]));
  await shot("robot-hold");
  // Its name goes away under the mouse.
  await held.click();
  await expect.element(page.getByText("Click the part that holds it")).toBeVisible();
  await vi.waitFor(() => expect(app.asked.lit).toEqual(["placed-1"]));
  await button("Cancel").click();
  await button("Undo placing").click();
  await expect.element(button("Hold")).toBeVisible();
  await button("Redo placing").click();
  await expect.element(held).toBeVisible();
  await button("Let it go").click();
  await expect.element(button("Hold")).toBeVisible();
  await vi.waitFor(() => expect(heldTo(app)).toEqual([null, null]));
});

it("says why a part cannot hold a new one, and waits for another click", async () => {
  await using app = await openRobot(holdable());
  await app.click("placed-1");
  await button("Hold").click();
  const [inGroup, isNew] = [
    page.getByText("It is inside a group. Only parts outside of groups can hold a new one."),
    page.getByText("A new part cannot hold another one yet."),
  ];
  await app.click("arm p1");
  await expect.element(inGroup).toBeVisible();
  // The model has lit up what was clicked, and the new part is still the one that is picked.
  expect(app.asked.lit).toEqual(["placed-1"]);
  // A click on its own row lets go of it at any other time.
  await openParts();
  await list.getByRole("button", { name: /^Tower brace <1>/ }).click();
  await expect.element(isNew).toBeVisible();
  await app.click("arm p1");
  await expect.element(inGroup).toBeVisible();
  await app.click("placed-2");
  await expect.element(isNew).toBeVisible();
  // Beside everything, which would let go of the part at any other time.
  await app.click(null);
  await expect.element(isNew).toBeVisible();
  expect(app.asked.lit).toEqual(["placed-1"]);
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Hold")).toBeVisible();
  expect(app.asked.lit).toEqual(["placed-1"]);
  expect(heldTo(app)).toEqual([null, null]);
  // Not choosing any more, a click picks again.
  await app.click("bumper");
  await button(/^Motor slide is broken\./).click();
  await expect.element(button(/^Fixed\. /)).toBeVisible();
});

it("holds a new part to one in the list, and says when that one was replaced", async () => {
  const world = holdable();
  await using app = await openRobot(world);
  await app.click("placed-1");
  await button("Hold").click();
  await openParts();
  await list.getByRole("button", { name: /^Bumper/ }).click();
  await vi.waitFor(() => expect(heldTo(app)).toEqual(["bumper", null]));
  await act(() => app.cad.set({ assembly: withOtherBumper(world.assembly) }));
  await expect.element(button("What held it is gone or changed")).toBeVisible();
  await shot("robot-hold-gone");
});

it("holds nothing to a part that the model still shows and the assembly has no more", async () => {
  const world = holdable();
  await using app = await openRobot(world);
  await app.click("placed-1");
  await button("Hold").click();
  // The list is new, and the model is the one from before until the next one has all its shapes.
  await act(() => app.cad.set({ assembly: withOtherBumper(world.assembly) }));
  await expect.element(page.getByText("From before the last sync")).toBeVisible();
  await app.click("bumper");
  const isOld = page.getByText("The model is not up to date. Choose it in the list.");
  await expect.element(isOld).toBeVisible();
  expect(heldTo(app)).toEqual([null, null]);
  await openParts();
  await list.getByRole("button", { name: /^Bumper/ }).click();
  await vi.waitFor(() => expect(heldTo(app)).toEqual(["bumper", null]));
});

it("asks again when a sync came between the look and the click", async () => {
  const world = holdable();
  await using app = await openRobot(world);
  await app.click("placed-1");
  await button("Hold").click();
  await act(() => app.cad.set({ assembly: withOtherBumper(world.assembly) }));
  await openParts();
  const bumper = list.getByRole("button", { name: /^Bumper/ });
  await bumper.click();
  await expect
    .element(page.getByText("The assembly has just changed. Choose again."))
    .toBeVisible();
  expect(heldTo(app)).toEqual([null, null]);
  await bumper.click();
  await vi.waitFor(() => expect(heldTo(app)).toEqual(["bumper", null]));
});

it("asks again when the model of the last sync came between the look and the click", async () => {
  const world = holdable();
  await using app = await openRobot(world);
  await app.click("placed-1");
  const synced = withOtherBumper(world.assembly);
  await act(() => app.cad.set({ assembly: synced }));
  await expect.element(page.getByText("From before the last sync")).toBeVisible();
  await button("Hold").click();
  const { revision } = synced.status;
  const drawn = { ...synced.status.robot!, modelId: `robot ${revision}`, revision };
  await act(() =>
    app.cad.set({ assembly: { ...synced, status: { ...synced.status, robot: drawn } } }),
  );
  await expect.element(page.getByText("From before the last sync")).not.toBeInTheDocument();
  await app.click("bumper");
  await expect
    .element(page.getByText("The assembly has just changed. Choose again."))
    .toBeVisible();
  expect(heldTo(app)).toEqual([null, null]);
  await app.click("bumper");
  await vi.waitFor(() => expect(heldTo(app)).toEqual(["bumper", null]));
});

it("stops choosing with the part let go, and does not go on when it is picked again", async () => {
  await using app = await openRobot(holdable());
  await app.click("placed-1");
  await button("Hold").click();
  await button("Done").click();
  await app.click("placed-1");
  await expect.element(button("Hold")).toBeVisible();
  await app.click("bumper");
  await button(/^Motor slide is broken\./).click();
  await expect.element(button(/^Fixed\. /)).toBeVisible();
  expect(heldTo(app)).toEqual([null, null]);
});

it("holds nothing to a bought part that is only in the list", async () => {
  await using app = await openRobot({ ...holdable(), bought: [LOADED] }, 760, buyer);
  await app.click("placed-1");
  await button("Hold").click();
  await openParts();
  await list.getByRole("button", { name: /^Gear 20T/ }).click();
  await expect.element(page.getByText("That part is not in the assembly.")).toBeVisible();
  await expect.element(card("Tower brace <1>")).toBeVisible();
});

it("offers no hold while Weaver does not hold parts", async () => {
  const world = withNew(BRACES);
  await using app = await openRobot(world);
  await app.click("placed-1");
  await expect.element(card("Tower brace <1>")).toBeVisible();
  await expect.element(button("Hold")).not.toBeInTheDocument();
});

/** Buttons whose middle is on screen, and belongs to something that lies over them. */
const coveredButtons = (within = "[data-cad-frame]") => {
  const frame = document.querySelector(within)!;
  const nameOf = (element: Element | null) =>
    element?.getAttribute("aria-label") ?? element?.textContent?.slice(0, 40) ?? "nothing";
  return [...frame.querySelectorAll("button")].flatMap((one) => {
    const { x, y, width, height } = one.getBoundingClientRect();
    const [atX, atY] = [x + width / 2, y + height / 2];
    // Scrolled out of its own list or card.
    for (let box = one.parentElement; box !== null && box !== frame; box = box.parentElement) {
      const { left, right, top, bottom } = box.getBoundingClientRect();
      const isClipped = getComputedStyle(box).overflowY !== "visible";
      if (isClipped && (atX < left || atX > right || atY < top || atY > bottom)) return [];
    }
    const hit = document.elementFromPoint(atX, atY);
    return width === 0 || one.contains(hit)
      ? []
      : `${nameOf(one)} under ${nameOf(hit?.closest("button, section, ul") ?? hit)}`;
  });
};
it.each([
  [360, 500],
  [360, 700],
  [760, 700],
  [1000, 700],
] as const)("keeps list, card, cut and send off each other at %i by %i", async (width, height) => {
  const world = sendable(BRACES);
  const far = "Main drive right rear chassis mount plate";
  const extra = Array.from({ length: 38 }, (_, at) => piece(`more${at}`, `${far} ${at}`, PLATE));
  const { assembly, ...more } = world.assembly.pieces;
  const features = [
    ...MATES.features,
    mateOf("Extra 1", "slider", ["arm gear motor", "more0"]),
    mateOf("Extra 2", "revolute", ["arm gear motor", "more1"]),
    mateOf("Extra 3", "planar", ["arm gear motor", "more2"]),
    mateOf("Extra 4", "slider", ["arm gear motor", "more3"], "warning"),
  ];
  const pieces = [...withMates().pieces.assembly.pieces, ...extra];
  const crowded = {
    ...world.assembly,
    pieces: { ...more, assembly: { ...assembly, pieces, mates: { ...MATES, features } } },
  };
  // The least room there can be: a finger needs larger buttons, and a notice stands under the card.
  const isTight = height === 500;
  const status = { ...crowded.status, isOlderThanPart: isTight };
  await using app = await openRobot({ ...world, assembly: { ...crowded, status } }, width);
  if (isTight) {
    const touch = (enabled: boolean) =>
      cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
    await touch(true);
    onTestFinished(async () => {
      await touch(false);
    });
  }
  await page.viewport(2_000, height);
  await openParts();
  await app.click("arm gear motor");
  await expect.element(button(/^Motor slide is broken\./)).toBeVisible();
  await expect.poll(() => coveredButtons()).toEqual([]);
  await shot(`robot-mates-crowded-${width}-${height}`);
  await button("Section").click();
  await expect.element(button("Cut across X")).toBeVisible();
  await expect.poll(() => coveredButtons()).toEqual([]);
  await app.click(null);
  await expect.poll(() => coveredButtons()).toEqual([]);
  await button("Section").click();
  await app.click("arm gear motor");
  await act(() => app.cad.set({ batch: sentBatch(world) }));
  await expect.element(button(/^Merge/)).toBeVisible();
  if (isTight) await shot("assembly-touch-merge");
  // Even on touch, the batch details should scroll before the actions disappear.
  await expect.poll(() => coveredButtons(isTight ? "[data-robot-send]" : undefined)).toEqual([]);
  await shot(`robot-mates-crowded-send-${width}-${height}`);
  if (isTight) {
    await button(/^Motor slide is broken\./).click();
    // With the mates expanded, the whole card may scroll. Merge must remain reachable.
    await button(/^Merge/).hover();
  }
});

it("follows the agent to an unrelated studio once the assembly sources arrive", async () => {
  const first = robot();
  const assembly = robot();
  await using app = await openRobot({ assembly: first }, 760, waiter);
  await expect.poll(() => app.asked.models.at(-1)).toBe(first.status.robot!.modelId);
  await act(() => app.cad.set({ assembly: { ...assembly, pieces: first.pieces } }));
  await act(() => noteUserMessage(waiter.id, minute(1)));
  await act(() => app.cad.set({ draft: partOf("7", 301), draftEditedAt: minute(2) }));
  await expect.element(button(/^Back to Bracket/)).toBeVisible();
  await act(() => app.cad.set({ assembly }));
  await onPart();
});

// An agent can open the studio before its shape exists. Neither the edit nor a late
// studio shape should unmount the assembly, lose the pick or frame it again.
it("stays in the assembly when the agent changes a shared size of its parts", async () => {
  const assembly = robot();
  const baseModelId = assembly.status.robot!.modelId;
  await using app = await openRobot({
    assembly,
    shapeStoredAt: null,
    rebuild: { rebuilding: null, result: null },
  });
  await app.click("arm p1");
  app.turn();
  const { fits } = app.asked;
  await act(() => noteUserMessage(thread.id, minute(1)));
  const draft = {
    ...partOf("4", 302, []),
    variableChanges: [
      { elementId: OnshapeElementId.make(id("8")), name: "width", expression: "90 mm" },
    ],
  };
  const rebuild = {
    rebuilding: null,
    result: rebuiltHere(302),
    preview: { _tag: "building", draftRevision: 302, estimateSeconds: 40 } as const,
  };
  await act(() => app.cad.set({ draft, draftEditedAt: minute(2), rebuild }));
  await expect.element(button(/^Back to Bracket/)).toBeVisible();
  await expect.element(page.getByText(/Exact shape in about/)).toBeVisible();
  expect(app.asked.models.at(-1)).toBe(baseModelId);
  await act(() => app.cad.set({ shapeStoredAt: minute(3), draftEditedAt: minute(4) }));
  await expect.element(button(/^Back to Bracket/)).toBeVisible();
  const drawing = {
    baseModelId,
    draftRevision: 302,
    modelId: "exact robot",
    exact: true,
    partModelId: "exact part",
    replacements: [{ id: "arm p1", partId: "p1" }],
  };
  await act(() => app.cad.set({ rebuild: { ...rebuild, drawing } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  expect(app.asked.lit).toEqual(["arm p1"]);
  expect(app.asked.fits).toBe(fits);
  await button(/^Back to Bracket/).click();
  await onPart();
});

it("clears the selection on Escape even while the replacement downloads", async () => {
  const { assembly, draft, rebuild } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  await openParts();
  await list.getByRole("heading", { name: "Parts" }).click();
  await app.click("arm p1");
  await act(() => useLate.setState({ late: rebuild.drawing.modelId }));
  await act(() => app.cad.set({ rebuild }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  expect(app.asked.lit).toEqual(["arm p1"]);
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(app.asked.lit).toEqual([]));
  await act(() => useLate.setState({ late: null }));
  expect(app.asked.lit).toEqual([]);
});

it("keeps the assembly wait through a second local run of the same edit", async () => {
  const draft = partOf("4", 302);
  const result = rebuiltHere(302, "outline", { modelId: null });
  const finished = { rebuilding: null, result };
  const preview = { _tag: "building", draftRevision: 302 } as const;
  await using app = await openRobot({ assembly: robot(), draft, rebuild: finished });
  await act(() => app.cad.set({ rebuild: { ...finished, preview } }));
  const waiting = page.getByText(/exact shape is coming/i);
  await expect.element(waiting).toBeVisible();
  const line = waiting.element();
  await act(() => app.cad.set({ rebuild: { rebuilding: 302, result: null, preview } }));
  expect.soft(waiting.query()).toBe(line);
  await act(() => app.cad.set({ rebuild: { ...finished, preview } }));
  expect(waiting.query()).toBe(line);
});

it("starts the countdown when the exact shape estimate arrives after a local rebuild", async () => {
  await using app = await openRobot({
    assembly: robot(),
    rebuild: { rebuilding: null, result: null },
  });
  await expect.element(robotSource).toBeVisible();
  // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- Advance the countdown while the shared socket keeps its real timeouts.
  using _timers = fakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const draft = partOf("4", 302);
  const previous = rebuiltHere(301, "outline", { modelId: null });
  const preview = { _tag: "building", draftRevision: 302, estimateSeconds: 41 } as const;
  const waiting = page.getByText(/Exact shape is coming/);
  await act(() => app.cad.set({ draft, rebuild: { rebuilding: null, result: previous } }));
  await expect.element(robotSource).not.toBeInTheDocument();
  expect.soft(waiting.query()).toBeNull();
  await act(() => app.cad.set({ rebuild: { rebuilding: 302, result: previous, preview } }));
  await act(() => vi.advanceTimersByTime(30_000));
  expect.soft(page.getByText(/Exact shape/i).query()).toBeNull();
  await act(() =>
    app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(302), preview } }),
  );
  const countdown = page.getByText(/Exact shape in about/);
  await expect.element(countdown).toBeVisible();
  expect(countdown.element().textContent).toBe("Exact shape in about 41 s");
  await act(() => vi.advanceTimersByTime(40_000));
  expect(countdown.element().textContent).toBe("Exact shape in about 1 s");
  await act(() => vi.advanceTimersByTime(1000));
  await expect.element(waiting).toBeVisible();
  await expect.element(countdown).not.toBeInTheDocument();
});

it("keeps the same selected occurrence as its local and exact drawings arrive", async () => {
  const assembly = robot();
  const baseModelId = assembly.status.robot!.modelId;
  const draft = partOf("4", 302);
  const drawing = {
    baseModelId,
    draftRevision: 302,
    modelId: "partial robot",
    exact: false,
    partModelId: "partial part",
    replacements: [{ id: "arm p1", partId: "p1" }],
  };
  const result = rebuiltHere(302);
  const rebuild = { result, rebuilding: null, drawing };
  await using app = await openRobot({ assembly, draft, rebuild });
  await expect.poll(() => app.asked.models.at(-1)).toBe("partial robot");
  await app.click("arm p1");
  const lit = [...app.asked.lit];
  expect(lit).toContain("arm p1");
  const ready = { ...drawing, exact: true, modelId: "exact robot" };
  await act(() => useLate.setState({ late: ready.modelId }));
  await act(() => app.cad.set({ rebuild: { ...rebuild, drawing: ready } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  expect(app.asked.lit).toEqual(lit);
  await act(() => useLate.setState({ late: null }));
  expect(app.asked.lit).toEqual(lit);
  await act(() => app.cad.set({ draft: partOf("4", 303) }));
  await expect.element(page.getByText(/Exact shape is coming/)).not.toBeInTheDocument();
  expect(app.asked.models.at(-1)).toBe("exact robot");
  await act(() =>
    app.cad.set({
      rebuild: {
        rebuilding: null,
        result: rebuiltHere(303),
        preview: { _tag: "building", draftRevision: 303, estimateSeconds: 40 },
      },
    }),
  );
  await expect.element(page.getByText(/Exact shape in about/)).toBeVisible();
  await expect.element(page.getByText(/Without your latest changes/)).not.toBeInTheDocument();
  expect(app.asked.models.at(-1)).toBe("exact robot");
});

const previewedRobot = () => {
  const assembly = robot();
  const draft = partOf("4", 302);
  const { source } = draft.manifest;
  const state = {
    _tag: "merged",
    mergedInto: source.microversionId,
    microversionId: OnshapeMicroversionId.make(id("7")),
    unchecked: false,
  } as const;
  const batch = {
    ...batchOf(state, {
      plan: { source, draftRevision: draft.revision, operations: CHANGES },
      checkedAgainst: source.microversionId,
      agreed: {},
      finishing: "updating",
      hasBranchShape: true,
    }),
    state,
    checkedModelId: "exact part",
  };
  const preview = {
    _tag: "ready",
    draftRevision: draft.revision,
    modelId: batch.checkedModelId,
    batchId: batch.batchId,
    featureIds: {},
  } as const;
  const drawing = {
    baseModelId: assembly.status.robot!.modelId,
    draftRevision: draft.revision,
    exact: true,
    modelId: "exact robot",
    partModelId: preview.modelId,
    replacements: [{ id: "arm p1", partId: "JHD" }],
  };
  const rebuild = { result: rebuiltHere(302), rebuilding: null, preview, drawing };
  const ref = { ...assembly.status.ref, microversionId: state.microversionId };
  const next = robot({
    ref,
    isLoading: true,
    shapes: ["waiting", "ready", "ready"],
    robot: assembly.status.robot,
  });
  const loading = {
    ...next,
    pieces: { ...next.pieces, assembly: { ...next.pieces.assembly, ref } },
  };
  return { assembly, draft, batch, rebuild, loading };
};

// A failed preview can leave an ordinary edit without a drawing indefinitely.
// The confirmed assembly on the draft's own base must still be measurable.
it("keeps the synced robot measurable when an unsent size preview fails", async () => {
  const { assembly, draft } = previewedRobot();
  const variableChanges = [
    { elementId: OnshapeElementId.make(id("8")), name: "height", expression: "42 mm" },
  ];
  await using app = await openRobot({
    assembly,
    draft: { ...draft, operations: [], variableChanges },
    rebuild: {
      rebuilding: null,
      result: rebuiltHere(draft.revision),
      preview: { _tag: "failed", draftRevision: draft.revision, problems: [] },
    },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  await expect.element(button("Measure")).toBeVisible();
  expect.soft(button("Measure").element()).toBeEnabled();
  expect.soft(button("Section").element()).toBeEnabled();
});

// Keep the old robot for Undo if available. If the refreshed file already
// replaced it, don't relabel or measure the sent size as the restored draft,
// even through rebase and a second Send. The replacement must unlock the tools.
it.each(["Undo", "typed", "Undo while loading", "Undo after robot", "different value"])(
  "shows the restored size through fast Send in the robot (%s)",
  async (action) => {
    const { assembly, draft, batch, rebuild, loading } = previewedRobot();
    const elementId = OnshapeElementId.make(id("8"));
    const size = (expression: string) => [{ elementId, name: "height", expression }];
    const tables = (expression: string) => [
      {
        elementId,
        name: "Sizes",
        variables: [
          { name: "height", expression, type: "LENGTH", value: expression, description: "" },
        ],
      },
    ];
    const start = {
      ...draft,
      operations: [],
      variableStudios: tables("36 mm"),
      variableChanges: size("60 mm"),
    };
    const sent = batchOf(batch.state, {
      plan: { ...batch.plan, operations: [], variableChanges: start.variableChanges },
      checkedAgainst: batch.checkedAgainst,
      finishing: "updating",
      agreed: {},
    });
    await using app = await openRobot({ assembly, draft: start, rebuild });
    await expect.poll(() => app.asked.models.at(-1)).toBe(rebuild.drawing.modelId);
    await act(() => app.cad.set({ batch: sent }));
    const next = robot({ ref: loading.status.ref });
    const adopt = () => act(() => app.cad.set({ assembly: next }));
    const replaced = action === "Undo after robot";
    if (replaced) {
      await adopt();
      await expect.poll(() => app.asked.models.at(-1)).toBe(next.status.robot!.modelId);
      await button("Measure").click();
    }
    // The refresh can publish its new ref with the old, complete file before Undo.
    if (action === "Undo while loading") await act(() => app.cad.set({ assembly: loading }));
    await act(() =>
      app.cad.set({
        draft: { ...start, revision: 303, variableChanges: [] },
        rebuild: { rebuilding: null, result: null },
      }),
    );
    const fallback = replaced ? next : assembly;
    await expect.poll(() => app.asked.models.at(-1)).toBe(fallback.status.robot!.modelId);
    expect.soft(robotSource.elements()).toHaveLength(0);
    if (replaced) {
      expect.soft(button("Measure").element()).toBeDisabled();
      expect.soft(button("Measure").element()).toHaveAttribute("aria-pressed", "false");
      expect.soft(button("Section").element()).toBeDisabled();
    }
    const since = app.asked.models.length;
    if (action === "typed") await adopt();
    const source = { ...draft.manifest.source, microversionId: batch.state.microversionId };
    await act(() =>
      app.cad.set({
        draft: {
          ...start,
          revision: 305,
          manifest: { ...draft.manifest, source },
          variableStudios: tables("60 mm"),
          variableChanges: size(action === "different value" ? "52 mm" : "36 mm"),
        },
        rebuild: { rebuilding: 305, result: null },
      }),
    );
    if (action !== "typed" && !replaced) await adopt();
    if (action === "different value") {
      await expect.poll(() => app.asked.models.at(-1)).toBe(next.status.robot!.modelId);
      return;
    }
    expect.soft(robotSource.elements()).toHaveLength(0);
    if (replaced) expect.soft(button("Measure").element()).toBeDisabled();
    const again = {
      batchId: CadBatchId.make("return"),
      plan: { ...sent.plan, source, draftRevision: 305, variableChanges: size("36 mm") },
      checkedAgainst: source.microversionId,
      agreed: {},
    };
    if (replaced) {
      // The second Send replaces the receipt before checking. Its applying
      // state must not unlock the still-visible 60 mm file for a 36 mm draft.
      await act(() =>
        app.cad.set({ batch: batchOf({ _tag: "applying", appliedOperations: 0 }, again) }),
      );
      expect(app.asked.models.at(-1)).toBe(next.status.robot!.modelId);
      expect.soft(button("Measure").element()).toBeDisabled();
      expect.soft(button("Section").element()).toBeDisabled();
    }
    await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, again) }));
    expect.soft(robotSource.elements()).toHaveLength(0);
    if (replaced) expect.soft(button("Measure").element()).toBeDisabled();
    const drawing = {
      ...rebuild.drawing,
      exact: false,
      baseModelId: next.status.robot!.modelId,
      draftRevision: 305,
      modelId: "rebuilt 36",
      partModelId: "part 36",
    };
    await act(() =>
      app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(305), drawing } }),
    );
    await expect.poll(() => app.asked.models.at(-1)).toBe(drawing.modelId);
    expect(app.asked.models.slice(since)).toEqual([drawing.modelId]);
    const end = {
      ...batch.state,
      mergedInto: source.microversionId,
      microversionId: OnshapeMicroversionId.make(id("9")),
    };
    await act(() => app.cad.set({ batch: batchOf(end, again) }));
    expect(app.asked.models.at(-1)).toBe(drawing.modelId);
    const confirmed = robot({ ref: { ...next.status.ref, microversionId: end.microversionId } });
    await act(() =>
      app.cad.set({
        assembly: confirmed,
        draft: {
          ...start,
          revision: 306,
          manifest: {
            ...draft.manifest,
            source: { ...source, microversionId: end.microversionId },
          },
          variableChanges: [],
        },
        rebuild: { rebuilding: null, result: null },
      }),
    );
    await expect.poll(() => app.asked.models.at(-1)).toBe(confirmed.status.robot!.modelId);
    await expect.element(robotSource).toBeVisible();
    await expect.element(button("Measure")).toBeEnabled();
    await expect.element(button("Section")).toBeEnabled();
  },
);

it.each([
  ["probable", true],
  ["probable", false],
  ["proven", true],
] as const)(
  "shows the %s robot with a single highlight when Onshape agrees: %s",
  async (level, same) => {
    const { assembly, draft, rebuild } = previewedRobot();
    const result = rebuiltHere(302, "outline", {
      modelId: null,
      partly: {
        level,
        modelId: "local part",
        features: [],
        leftOut: [],
        made: [{ name: "Arm", partId: "rebuilt", syncedPartId: "JHD" }],
        doubtful: [{ name: "Bolt", partId: "other" }],
      },
    });
    const local = {
      ...rebuild.drawing,
      modelId: "local robot",
      partModelId: "local part",
      moved: [{ id: "arm", place: [1, 0, 0, 0.1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
      exact: false,
    };
    await using app = await openRobot({
      assembly,
      draft,
      rebuild: { rebuilding: 302, result: null },
    });
    await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
    using _timers = fakeTimers();
    const waiting = page.getByText(/Onshape is checking|exact shape (is coming|in about)/i);
    const placing = {
      rebuilding: null,
      result,
      preview: { _tag: "building", draftRevision: 302 } as const,
    };
    // The worker reports the new bodies before placement, then the file precedes its first frame.
    await act(() => app.cad.set({ rebuild: { ...placing, placingDraft: true } }));
    expect(app.asked.focus).toBeNull();
    expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
    expect.soft(waiting.query()).toBeNull();
    await act(() => useLate.setState({ late: local.modelId, previous: local.baseModelId }));
    await act(() => app.cad.set({ rebuild: { ...placing, drawing: local } }));
    await expect.poll(() => app.asked.models.at(-1)).toBe(local.modelId);
    expect.soft(waiting.query()).toBeNull();
    await act(() => useLate.setState({ late: null }));
    await expect.poll(() => app.asked.focus?.marked).toContain("arm p1");
    expect(app.asked.focus?.marked).toContain("arm");
    await expect.element(waiting).not.toBeInTheDocument();
    const initiallyMarked = app.asked.focus?.marked;
    await act(() => vi.advanceTimersByTime(2000));
    // The checked studio arrives before the assembly has its new placements.
    await act(() => app.cad.set({ rebuild: { ...rebuild, result, drawing: local } }));
    expect(waiting.query()).toBeNull();
    const checked = {
      ...rebuild,
      result,
      drawing: {
        ...rebuild.drawing,
        comparison: { localModelId: local.modelId, same },
      },
    };
    // The checked file is available to Send before surface comparison finishes.
    await act(() =>
      app.cad.set({
        rebuild: {
          ...checked,
          drawing: { ...checked.drawing, comparison: { localModelId: local.modelId, same: null } },
        },
      }),
    );
    await expect.element(waiting).not.toBeInTheDocument();
    expect(app.asked.focus?.marked).toEqual(initiallyMarked);
    // Only a different exact model needs a new read. Keep the local picture quiet until it draws.
    if (!same)
      await act(() => useLate.setState({ late: checked.drawing.modelId, previous: local.modelId }));
    await act(() => app.cad.set({ rebuild: checked }));
    if (!same) {
      expect(waiting.query()).toBeNull();
      await act(() => useLate.setState({ late: null }));
    }
    await expect
      .element(page.getByText("Onshape is checking this preview."))
      .not.toBeInTheDocument();
    const correction = page.getByText(
      "Onshape returned a different shape. The preview has been updated.",
    );
    if (same) {
      await expect.element(correction).not.toBeInTheDocument();
      expect(app.asked.focus?.marked).toEqual(initiallyMarked);
      await act(() => vi.advanceTimersByTime(1100));
      expect(app.asked.focus).toBeNull();
    } else await expect.element(correction).toBeVisible();
    await act(() => vi.advanceTimersByTime(4100));
    await act(() => app.cad.set({ rebuild: { ...checked, drawing: { ...checked.drawing } } }));
    await expect.element(correction).not.toBeInTheDocument();
  },
);

it("marks the old robot when the new bodies could not be placed", async () => {
  const { assembly, draft } = previewedRobot();
  const result = rebuiltHere(302, "outline", {
    modelId: null,
    partly: {
      level: "probable",
      modelId: "local part",
      features: [],
      leftOut: [],
      made: [{ name: "Arm", partId: "rebuilt", syncedPartId: "JHD" }],
      doubtful: [],
    },
  });
  const rebuild = { rebuilding: null, result };
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { ...rebuild, placingDraft: true },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  expect(app.asked.focus).toBeNull();
  await act(() => app.cad.set({ rebuild }));
  await expect.poll(() => app.asked.focus?.marked).toContain("arm p1");
  expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
});

it.each(["early", "checked"])(
  "drops a withdrawn %s size preview but keeps it through a gap in rebuild updates",
  async (phase) => {
    const { assembly, rebuild } = previewedRobot();
    const draft = {
      ...partOf("4", 302, []),
      variableChanges: [
        { elementId: OnshapeElementId.make(id("8")), name: "width", expression: "60 mm" },
      ],
    };
    const stopped = rebuiltHere(302, "outline", { modelId: null });
    const preview = { _tag: "building", draftRevision: 302 } as const;
    const partial = {
      ...stopped,
      partly: {
        level: "probable",
        modelId: "local part",
        features: [],
        leftOut: [],
        doubtful: [],
        made: [{ name: "Arm", partId: "rebuilt", syncedPartId: "JHD" }],
      },
    } as const;
    await using app = await openRobot({
      assembly,
      draft,
      rebuild: {
        rebuilding: null,
        preview,
        ...(phase === "early"
          ? {
              rebuilding: 302,
              result: null,
              partPicture: { source: draft.manifest!.source, result: partial },
            }
          : { result: partial }),
        drawing: {
          ...rebuild.drawing,
          exact: false,
          modelId: "local robot",
          partModelId: "local part",
        },
      },
    });
    await expect.poll(() => app.asked.models.at(-1)).toBe("local robot");
    await act(() => app.cad.set({ rebuild: { rebuilding: 302, result: null } }));
    expect(app.asked.models.at(-1)).toBe("local robot");
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: stopped, preview } }));
    expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
    await act(() => app.cad.set({ rebuild }));
    expect(app.asked.models.at(-1)).toBe("exact robot");
  },
);

// After restart, the assembly list can beat the saved preview. The ready
// part then arrives before its saved assembly file has been validated.
it.each(["saved", "missing"] as const)(
  "opens the robot directly on the restored drawing when its file is %s",
  async (file) => {
    const { assembly, draft, rebuild } = previewedRobot();
    const preview = { ...rebuild.preview, microversionId: OnshapeMicroversionId.make(id("9")) };
    const part = { rebuilding: draft.revision, result: null, preview };
    await using app = await openRobot(
      {
        assembly,
        draft,
        session: { _tag: "signed-out" },
        waitingForRebuild: true,
        rebuild: part,
      },
      760,
      threadWithHistory("restore-robot-" + file, 1),
    );
    await expect.poll(() => app.cad.previewSubscriptions()).toBe(1);
    expect.soft(app.asked.models).toEqual([]);
    await act(() => app.cad.set({ waitingForRebuild: false }));
    expect.soft(app.asked.models).toEqual([]);
    await act(() =>
      app.cad.set({
        rebuild:
          file === "saved"
            ? { ...part, drawing: rebuild.drawing }
            : { ...part, preview: { ...preview, assemblyUnavailable: true } },
      }),
    );
    const expected = file === "saved" ? rebuild.drawing.modelId : assembly.status.robot!.modelId;
    await expect.poll(() => app.asked.models.at(-1)).toBe(expected);
    expect(app.asked.models).toEqual([expected]);
  },
);

it("opens Main while the missing saved robot is being rebuilt remotely", async () => {
  const { assembly, draft, rebuild } = previewedRobot();
  const preview = { ...rebuild.preview, microversionId: OnshapeMicroversionId.make(id("9")) };
  const part = { rebuilding: draft.revision, result: null, preview };
  await using app = await openRobot({
    assembly,
    draft,
    session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
    rebuild: part,
  });
  await expect.poll(() => app.cad.previewSubscriptions()).toBe(1);
  expect(app.asked.models).toEqual([]);
  await act(() => app.cad.set({ rebuild: { ...part, placingDraft: true } }));
  expect.soft(app.asked.models).toEqual([assembly.status.robot!.modelId]);
  await act(() => app.cad.set({ rebuild: { ...part, drawing: rebuild.drawing } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe(rebuild.drawing.modelId);
});

it("opens Main without a rebuild answer when the robot has no draft changes", async () => {
  const assembly = robot();
  await using app = await openRobot({
    assembly,
    draft: partOf("4", 302, []),
    waitingForRebuild: true,
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
});

it("keeps the exact robot when the panel reopens after Send took its preview", async () => {
  const { assembly, draft, rebuild, batch, loading } = previewedRobot();
  // The assembly still has the drawing, but Send removed the preview record.
  const { preview: _preview, ...reopened } = rebuild;
  await using app = await openRobot({ assembly, draft, rebuild: reopened });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  const since = app.asked.models.length;
  await act(() => app.cad.set({ batch }));
  await act(() => app.cad.set({ assembly: loading }));
  expect(app.asked.models.slice(since)).toEqual([]);
});

it("keeps the restored robot through sign-in and a new Send of the same edit", async () => {
  const { assembly, draft, rebuild, batch, loading } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild,
    session: { _tag: "signed-out" },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  const since = app.asked.models.length;
  const gap = { rebuilding: draft.revision, result: null };
  await act(() =>
    app.cad.set({
      session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
      rebuild: gap,
    }),
  );
  await act(() => app.cad.set({ rebuild }));
  expect(app.asked.models.slice(since)).toEqual([]);

  // The preview workspace was deleted at shutdown. Send created a different batch.
  const sent = {
    ...batch,
    batchId: CadBatchId.make("new-send"),
    checkedModelId: "different tessellation",
  };
  await act(() => app.cad.set({ batch: sent, rebuild: gap }));
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: batch.state.microversionId };
  await act(() => app.cad.set({ draft: { ...main, manifest: { ...main.manifest, source } } }));
  await act(() => app.cad.set({ assembly: loading }));
  expect(app.asked.models.slice(since)).toEqual([]);
  const robot = {
    ...assembly.status.robot!,
    modelId: "new main",
    revision: loading.status.revision,
  };
  await act(() =>
    app.cad.set({
      assembly: {
        ...loading,
        status: { ...loading.status, robot, isLoading: false, shapes: FULL },
      },
    }),
  );
  await expect.poll(() => app.asked.models.at(-1)).toBe("new main");
});

it("explains a missing draft shape while signed out until the restored assembly is live", async () => {
  const { assembly, draft, rebuild } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    session: { _tag: "signed-out" },
    rebuild: { rebuilding: draft.revision, result: null },
  });
  const missing = page.getByText(/Some changes may not be visible/);
  // Even signed out, the local rebuild can still supply the drawing.
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  await expect.element(missing).not.toBeInTheDocument();
  await act(() =>
    app.cad.set({
      rebuild: {
        rebuilding: null,
        result: rebuiltHere(draft.revision, "outline", { modelId: null }),
      },
    }),
  );
  await expect.element(missing).toBeVisible();
  await expect.element(page.getByText(/Exact shape is coming/i)).not.toBeInTheDocument();
  await act(() => app.cad.set({ rebuild }));
  await expect.poll(() => app.asked.models.at(-1)).toBe(rebuild.drawing.modelId);
  await expect.element(missing).not.toBeInTheDocument();
});

it("marks only changed occurrences until three seconds after the whole robot arrives", async () => {
  const { draft, rebuild } = previewedRobot();
  const assembly = robot({}, [...PIECES, piece("hidden", "Hidden", PLATE, "hidden")]);
  const result = rebuiltHere(302, "outline", {
    modelId: null,
    partly: {
      modelId: "incomplete",
      features: [],
      leftOut: [],
      made: [{ name: "Arm", partId: "rebuilt", syncedPartId: "JHD" }],
      doubtful: [{ name: "Bolt", partId: "other" }],
    },
  });
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { result: null, rebuilding: 302 },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  await app.click("arm b1");
  expect(app.asked.focus).toBeNull();
  const marked = ["arm p1", "arm p2", "bumper"];
  await act(() => app.cad.set({ rebuild: { result, rebuilding: null } }));
  await vi.waitFor(() => expect(app.asked.focus?.marked).toEqual(marked));
  expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  expect(app.asked.lit).toEqual(["arm b1"]);
  using _timers = fakeTimers();
  const drawing = { ...rebuild.drawing, baseModelId: assembly.status.robot!.modelId };
  await act(() => useLate.setState({ late: drawing.modelId }));
  await act(() => app.cad.set({ rebuild: { ...rebuild, result, drawing } }));
  await act(() => vi.advanceTimersByTime(4_000));
  expect(app.asked.focus?.marked).toEqual(marked);
  await act(() => useLate.setState({ late: null }));
  await act(() => vi.advanceTimersByTime(2_900));
  expect(app.asked.focus?.marked).toEqual(marked);
  await act(() => vi.advanceTimersByTime(200));
  expect(app.asked.focus).toBeNull();
  expect(app.asked.lit).toEqual(["arm b1"]);
  await act(() => app.cad.set({ draft: partOf("4", 303) }));
  expect(app.asked.focus).toBeNull();
});

it("marks a changed exact occurrence even when the engine could not identify it", async () => {
  const { assembly, draft, rebuild, batch, loading } = previewedRobot();
  const drawing = {
    ...rebuild.drawing,
    replacements: [
      { id: "arm p1", partId: "JHD", changed: true as const },
      { id: "arm b1", partId: "other" },
    ],
  };
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  using _timers = fakeTimers();
  const painted = Promise.withResolvers<void>();
  app.asked.paintFocus = (done) => void painted.promise.then(done);
  await act(() => app.cad.set({ rebuild: { ...rebuild, drawing } }));
  await vi.waitFor(() => expect(app.asked.focus?.marked).toEqual(["arm p1"]));
  // Even after the file is live the GPU can take seconds to draw the orange faces.
  await act(() => vi.advanceTimersByTime(9000));
  expect(app.asked.focus?.marked).toEqual(["arm p1"]);
  await act(() => painted.resolve());
  await act(() => vi.advanceTimersByTime(2900));
  expect(app.asked.focus?.marked).toEqual(["arm p1"]);
  await act(() => vi.advanceTimersByTime(200));
  expect(app.asked.focus).toBeNull();
  await act(() => app.cad.set({ batch, syncing: true }));
  await act(() => app.cad.set({ assembly: loading }));
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: batch.state.microversionId };
  await act(() =>
    app.cad.set({ draft: { ...main, manifest: { ...main.manifest, source } }, syncing: false }),
  );
  expect(app.asked.models.at(-1)).toBe("exact robot");
  expect(app.asked.focus).toBeNull();
});

// The server may keep the sent picture for restart before the new assembly list arrives.
it("keeps the local highlight when the receipt saves the drawing before Main loads", async () => {
  const { assembly, draft, batch: checked, rebuild, loading } = previewedRobot();
  const { checkedModelId: _, hasBranchShape: _shape, ...sent } = checked;
  const batch = { ...sent, isUnseen: true as const };
  const drawing = {
    ...rebuild.drawing,
    exact: false,
    modelId: "local robot",
    partModelId: "local part",
    replacements: [{ id: "arm p1", partId: "JHD", changed: true as const }],
  };
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  using _timers = fakeTimers();
  await act(() => app.cad.set({ rebuild: { result: rebuild.result, rebuilding: null, drawing } }));
  await act(() => vi.advanceTimersByTime(500));
  await expect.poll(() => app.asked.focus?.marked).toContain("arm p1");
  const robot = {
    ...assembly.status.robot!,
    modelId: drawing.modelId,
    isWhole: false,
    isUnconfirmed: true as const,
  };
  await act(() =>
    app.cad.set({
      batch: {
        ...batch,
        state: { ...batch.state, _tag: "merged-unverified" },
        finishing: "checking",
      },
    }),
  );
  await act(() =>
    app.cad.set({ assembly: { ...assembly, status: { ...assembly.status, robot } } }),
  );
  await act(() => app.cad.set({ batch, rebuild: { result: null, rebuilding: null } }));
  await act(() => app.cad.set({ assembly: { ...loading, status: { ...loading.status, robot } } }));
  expect(app.asked.focus?.marked).toContain("arm p1");
  await expect.element(page.getByText("Not confirmed by Onshape yet")).not.toBeInTheDocument();
});

it("finishes a single highlight when Main confirms the same robot during the three seconds", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  const drawing = {
    ...rebuild.drawing,
    replacements: [{ id: "arm p1", partId: "JHD", changed: true as const }],
  };
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  using _timers = fakeTimers();
  await act(() => app.cad.set({ rebuild: { ...rebuild, drawing } }));
  await act(() => vi.advanceTimersByTime(1600));
  expect(app.asked.focus?.marked).toEqual(["arm p1"]);
  await act(() => app.cad.set({ batch, assembly: loading }));
  const status = {
    ...loading.status,
    shapes: assembly.status.shapes,
    robot: {
      ...assembly.status.robot!,
      modelId: drawing.modelId,
      revision: loading.status.revision,
    },
  };
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await act(() => vi.advanceTimersByTime(1300));
  expect(app.asked.focus?.marked).toEqual(["arm p1"]);
  await act(() => vi.advanceTimersByTime(200));
  expect(app.asked.focus).toBeNull();
});

it("holds a restored shared size through Send when it reuses the exact preview", async () => {
  const { assembly, batch, rebuild, loading } = previewedRobot();
  const shared = (revision: number, expression: string) => ({
    ...partOf("4", revision, []),
    variableChanges: [{ elementId: OnshapeElementId.make(id("8")), name: "width", expression }],
  });
  const draft = shared(302, "90 mm");
  await using app = await openRobot({ assembly, draft, rebuild });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  await act(() =>
    app.cad.set({ draft: shared(303, "100 mm"), rebuild: { rebuilding: 303, result: null } }),
  );
  const undo = shared(304, "90 mm");
  await act(() => app.cad.set({ draft: undo, rebuild: { rebuilding: 304, result: null } }));
  const plan = {
    ...batch.plan,
    operations: [],
    draftRevision: undo.revision,
    variableChanges: undo.variableChanges,
  };
  await act(() => app.cad.set({ batch: { ...batch, plan, state: { _tag: "merging" } } }));
  await act(() => app.cad.set({ batch: { ...batch, plan }, assembly: loading, syncing: true }));
  await expect.element(button("Measure")).toBeDisabled();
  expect(app.asked.models.at(-1)).toBe("exact robot");
});

it("shows a late feature failure beside the early branch drawing", async () => {
  const { assembly, draft, rebuild } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { ...rebuild, preview: { ...rebuild.preview, checking: true } },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  await act(() =>
    app.cad.set({
      rebuild: {
        ...rebuild,
        preview: {
          _tag: "failed",
          draftRevision: draft.revision,
          problems: [
            {
              featureId: OnshapeFeatureId.make("fillet"),
              name: "Round corners",
              featureType: "fillet",
              status: "ERROR",
              reason: "The radius is too large",
              brokenBefore: false,
              operationIndex: 0,
              parameterId: "radius",
            },
          ],
        },
      },
    }),
  );
  await expect.element(page.getByText(/Round corners.*radius is too large/)).toBeVisible();
  expect(app.asked.models.at(-1)).toBe("exact robot");
});

it("keeps progress through exact placement until the new robot is visible", async () => {
  const { assembly, draft, rebuild } = previewedRobot();
  const building = awaitingPreview(draft.revision);
  await using app = await openRobot({ assembly, draft, rebuild: building });
  const waiting = page.getByText(/exact shape is coming/i);
  await expect.element(waiting).toBeVisible();
  const part = {
    ...building,
    preview: { ...rebuild.preview, microversionId: OnshapeMicroversionId.make(id("9")) },
  };
  await act(() => app.cad.set({ rebuild: part }));
  await act(() => app.cad.set({ rebuild: { ...part, placingDraft: true } }));
  expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  await expect.element(waiting).toBeVisible();
  await act(() => useLate.setState({ late: rebuild.drawing.modelId }));
  await act(() => app.cad.set({ rebuild: { ...part, drawing: rebuild.drawing } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe(rebuild.drawing.modelId);
  await expect.element(waiting).toBeVisible();
  await act(() => useLate.setState({ late: null }));
  await expect.element(waiting).not.toBeInTheDocument();
});

it("ends the wait when the part is ready but the assembly positions could not be read", async () => {
  const { assembly, draft, rebuild } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: {
      ...awaitingPreview(302),
      preview: { ...rebuild.preview, assemblyUnavailable: true },
    },
  });
  await expect.element(page.getByText(/exact shape is unavailable/i)).toBeVisible();
  await expect.element(page.getByText(/exact shape is coming/i)).not.toBeInTheDocument();
  expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
});

it("keeps explaining the old height after a quick Send until the new robot arrives", async () => {
  const { assembly, draft, batch, loading } = previewedRobot();
  const sent = { ...batch, batchId: CadBatchId.make("before-drawing") };
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  const wait = page.getByText(/exact shape is coming/i);
  await expect.element(wait).not.toBeInTheDocument();
  using _timers = fakeTimers();
  await act(() =>
    app.cad.set({
      batch: {
        ...sent,
        state: { ...sent.state, _tag: "merged-unverified" },
        finishing: "checking",
      },
    }),
  );
  expect(button("In Onshape").query()).toBeNull();
  await expect.element(page.getByText(/^Sending to Onshape, /)).toBeVisible();
  await act(() => app.cad.set({ batch: sent }));
  await expect.element(button("In Onshape")).toBeVisible();
  await expect.element(wait).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTime(4100));
  await expect.element(button("In Onshape")).not.toBeInTheDocument();
  await expect.element(wait).toBeVisible();
  await act(() => app.cad.set({ batch: sent, assembly: loading, syncing: true }));
  await expect.element(wait).toBeVisible();
  await expect.element(button("In Onshape")).not.toBeInTheDocument();
  const status = {
    ...loading.status,
    shapes: assembly.status.shapes,
    robot: { ...assembly.status.robot!, modelId: "replacement", revision: loading.status.revision },
  };
  await act(() =>
    useLate.setState({ late: "replacement", previous: assembly.status.robot!.modelId }),
  );
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("replacement");
  await expect.element(wait).toBeVisible();
  await act(() => useLate.setState({ late: null }));
  await expect.element(wait).not.toBeInTheDocument();
  // Both the restored drawing and the batch can arrive before the local copy status.
  const { finishing: _, ...done } = sent;
  await act(() => app.cad.set({ batch: { ...done, branchWorkspaceId: null } }));
  const result = button("In Onshape");
  expect.soft(result.query()).toBeNull();
  expect.soft(page.getByText("Syncing", { exact: true }).query()).toBeNull();
  await expect.element(send).not.toBeInTheDocument();
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: sent.state.microversionId };
  await act(() =>
    app.cad.set({ syncing: false, draft: { ...main, manifest: { ...main.manifest, source } } }),
  );
  await expect.element(result).not.toBeInTheDocument();
  await expect.element(wait).not.toBeInTheDocument();
});

it("keeps the exact preview quiet after dismissal until Main reaches the canvas", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  const batchId = CadBatchId.make("preview-through-main");
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { ...rebuild, preview: { ...rebuild.preview, batchId } },
  });
  const previous = rebuild.drawing.modelId;
  await expect.poll(() => app.asked.models.at(-1)).toBe(previous);
  using _timers = fakeTimers();
  await act(() => app.cad.set({ batch: { ...batch, batchId }, assembly: loading }));
  await expect.element(button("In Onshape")).toBeVisible();
  await act(() => vi.advanceTimersByTime(4100));
  await expect.element(button("In Onshape")).not.toBeInTheDocument();
  const { finishing: _, ...done } = batch;
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: batch.state.microversionId };
  await act(() =>
    app.cad.set({
      batch: { ...done, batchId, branchWorkspaceId: null },
      draft: { ...main, manifest: { ...main.manifest, source } },
    }),
  );
  const status = {
    ...loading.status,
    shapes: assembly.status.shapes,
    robot: { ...assembly.status.robot!, modelId: "replacement", revision: loading.status.revision },
  };
  const bar = page.getByRole("progressbar", { name: "Loading parts" });
  const label = page.getByText("Loading the newest model");
  await act(() => useLate.setState({ late: "replacement", previous }));
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("replacement");
  expect.soft(bar.query()).toBeNull();
  // A new Sync can keep the whole robot and revision while fetching its sources again.
  await act(() =>
    app.cad.set({ assembly: { ...loading, status: { ...status, shapes: loading.status.shapes } } }),
  );
  expect.soft(bar.query()).not.toBeNull();
  await act(() =>
    app.cad.set({ assembly: { ...loading, status: { ...status, isLoading: false } } }),
  );
  expect.soft(label.query()).toBeNull();
  // Losing that frame during the download does need visible progress.
  await act(() => useLate.setState({ previous: null }));
  await expect.element(bar).toBeVisible();
  await expect.element(label).toBeVisible();
  await act(() => useLate.setState({ late: null }));
  await expect.element(label).not.toBeInTheDocument();
  await expect.element(bar).not.toBeInTheDocument();
});

it("asks for sign-in before offering actions on a restored send", async () => {
  const { assembly, draft, batch } = previewedRobot();
  const { checkedModelId: _, hasBranchShape: _shape, finishing: _step, ...sent } = batch;
  await using app = await openRobot({
    assembly,
    draft,
    batch: sent,
    session: { _tag: "signed-out" },
  });
  await expect.element(button("Sign in to Onshape")).toBeVisible();
  await expect
    .element(
      page.getByRole("region", { name: "In Onshape" }).getByRole("button", { name: /Sync$/ }),
    )
    .not.toBeInTheDocument();
  await act(() =>
    app.cad.set({
      session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
    }),
  );
  await expect
    .element(
      page.getByRole("region", { name: "In Onshape" }).getByRole("button", { name: /Sync$/ }),
    )
    .toBeVisible();
});

it("lets a new edit send while finishing the robot after restart", async () => {
  const { assembly, draft, batch, loading } = previewedRobot();
  const { checkedModelId: _, hasBranchShape: _shape, ...result } = batch;
  const restored = { ...result, finishing: "restoring" as const };
  await using app = await openRobot({ assembly, draft, batch: restored });
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  await expect.element(send).not.toBeInTheDocument();
  const edited = partOf("4", 304);
  const source = { ...edited.manifest.source, microversionId: batch.state.microversionId };
  await act(() =>
    app.cad.set({
      assembly: loading,
      batch: { ...restored, branchWorkspaceId: null },
      draft: { ...edited, manifest: { ...edited.manifest, source } },
    }),
  );
  await expect.element(send).toBeEnabled();
});

it("keeps both loading indicators out of the confirmation during the handoff to main", async () => {
  const { assembly, batch, loading } = previewedRobot();
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: batch.state.microversionId };
  const draft = { ...main, manifest: { ...main.manifest, source } };
  await using app = await openRobot({ assembly, draft });
  await expect.element(robotSource).toBeVisible();
  using _timers = fakeTimers();
  const { finishing: _, ...done } = batch;
  await act(() =>
    app.cad.set({
      batch: { ...done, batchId: CadBatchId.make("handoff"), branchWorkspaceId: null },
      assembly: loading,
    }),
  );
  await expect.element(button("In Onshape")).toBeVisible();
  await expect
    .element(page.getByRole("progressbar", { name: "Loading parts" }))
    .not.toBeInTheDocument();
  await act(() => useLate.setState({ late: assembly.status.robot!.modelId }));
  await act(() => app.cad.set({ assembly }));
  await expect.element(button("In Onshape")).toBeVisible();
  await expect.element(page.getByText("Loading the newest model")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("progressbar", { name: "Loading parts" }))
    .not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTime(4000));
  await expect.element(button("In Onshape")).not.toBeInTheDocument();
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  await expect.element(page.getByRole("progressbar", { name: "Loading parts" })).toBeVisible();
});

it("names a single feature size and clears progress when the partial build covers every edit", async () => {
  const { assembly, rebuild } = previewedRobot();
  const draft = partOf("4", 302, CHANGES.slice(0, 1));
  const result = rebuiltHere(302, "bolts", {
    modelId: null,
    partly: {
      modelId: "local",
      features: rebuiltHere(302).features,
      made: [],
      doubtful: [],
      leftOut: [],
    },
  });
  const drawing = { ...rebuild.drawing, exact: false, partModelId: "local" };
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  const size = page.getByText(/Plate depth 0.1875 in → 0.250 in/);
  await expect.element(size).not.toBeInTheDocument();
  await act(() => app.cad.set({ rebuild: awaitingPreview(302) }));
  await expect.element(size).toBeVisible();
  await act(() => app.cad.set({ rebuild: { result, drawing, rebuilding: null } }));
  await expect.element(size).not.toBeInTheDocument();
  await expect.element(robotSource).not.toBeInTheDocument();
});

it("keeps details open when a newer draft survives cleanup, then shows its shape progress", async () => {
  const { assembly, draft, batch } = previewedRobot();
  const sent = { ...batch, batchId: CadBatchId.make("kept-details") };
  await using app = await openRobot({
    assembly,
    draft,
    batch: sent,
    rebuild: { rebuilding: null, result: null },
  });
  const details = button("In Onshape");
  await details.click();
  using _timers = fakeTimers();
  const source = { ...draft.manifest.source, microversionId: sent.state.microversionId };
  const newer = { ...draft, revision: 303, manifest: { ...draft.manifest, source } };
  const { finishing: _, ...done } = sent;
  await act(() =>
    app.cad.set({
      draft: newer,
      rebuild: awaitingPreview(303),
      batch: { ...done, branchWorkspaceId: null },
    }),
  );
  await act(() => vi.advanceTimersByTime(6000));
  await expect.element(details).toHaveAttribute("aria-expanded", "true");
  await expect.element(send).toBeEnabled();
  await act(() => (details.element() as HTMLElement).click());
  await act(() => vi.advanceTimersByTime(4000));
  await expect.element(details).not.toBeInTheDocument();
  await expect.element(page.getByText(/Exact shape is coming/)).toBeVisible();
});

it("waits for a recoverable receipt before confirming a Send with the shape pending", async () => {
  const { assembly, draft, batch } = previewedRobot();
  const { checkedModelId: _, hasBranchShape: _shape, ...sent } = batch;
  const pending = { ...sent, isUnseen: true as const };
  await using app = await openRobot({ assembly, draft });
  using _timers = fakeTimers();
  await act(() =>
    app.cad.set({
      batch: {
        ...pending,
        state: { ...pending.state, _tag: "merged-unverified" },
        finishing: "checking",
      },
    }),
  );
  await expect.element(button("In Onshape")).not.toBeInTheDocument();
  await expect.element(page.getByText(/^Sending to Onshape, /)).toBeVisible();
  await act(() => app.cad.set({ batch: pending }));
  await expect.element(button("In Onshape")).toBeVisible();
});

it("confirms only after checking Main and shows a later problem after dismissal", async () => {
  const { assembly, draft, batch } = previewedRobot();
  const state = { ...batch.state, _tag: "merged-unverified" } as const;
  const sent = {
    ...batch,
    batchId: CadBatchId.make("early-receipt"),
    finishing: "checking",
    state,
  } as const;
  await using app = await openRobot({ assembly, draft });
  const result = button("In Onshape");
  for (const change of [
    { mergedInto: null },
    { unchecked: true },
    { overwritten: ["Panel"] },
    { lacksHolds: true as const },
    { lacksLooks: true as const },
  ]) {
    await act(() => app.cad.set({ batch: { ...sent, state: { ...state, ...change } } }));
    await expect.element(page.getByText(/^Sending to Onshape, /)).toBeVisible();
    await expect.element(result).not.toBeInTheDocument();
  }
  using _timers = fakeTimers();
  await act(() => app.cad.set({ batch: sent }));
  expect(result.query()).toBeNull();
  await act(() => vi.advanceTimersByTime(4100));
  await expect.element(page.getByText(/^Sending to Onshape, /)).toBeVisible();
  await act(() => app.cad.set({ batch: { ...batch, batchId: sent.batchId } }));
  await expect.element(result).toBeVisible();
  await act(() => vi.advanceTimersByTime(4000));
  await expect.element(result).not.toBeInTheDocument();
  await act(() => app.cad.set({ batch: { ...batch, batchId: sent.batchId } }));
  await expect.element(result).not.toBeInTheDocument();
  await act(() => app.cad.set({ batch: { ...sent, state: { ...batch.state, unchecked: true } } }));
  await expect.element(page.getByRole("heading", { name: "Merged", exact: true })).toBeVisible();
  const { finishing: _, ...stopped } = sent;
  await act(() => app.cad.set({ batch: stopped }));
  await expect.element(button("Check what happened")).toBeVisible();
  await act(() =>
    app.cad.set({
      batch: { ...sent, state: { ...batch.state, _tag: "merged-broken", problems: [] } },
    }),
  );
  await expect.element(page.getByRole("heading", { name: /some features broke/ })).toBeVisible();
});

it("keeps the confirmation without Sync when another height is saved during takeover", async () => {
  const { assembly, batch } = previewedRobot();
  const height = (expression: string) => [
    { elementId: OnshapeElementId.make(id("8")), name: "height", expression },
  ];
  const draft = { ...partOf("4", 302, []), variableChanges: height("60 in") };
  const sent = {
    ...batch,
    batchId: CadBatchId.make("quick-return"),
    plan: { ...batch.plan, operations: [], variableChanges: draft.variableChanges },
  };
  await using app = await openRobot({ assembly, draft });
  using _timers = fakeTimers();
  await act(() => app.cad.set({ batch: sent }));
  const result = button("In Onshape");
  await expect.element(result).toBeVisible();
  await act(() => vi.advanceTimersByTime(1000));

  const read = Promise.withResolvers<void>();
  app.cad.holdDrafts(read.promise);
  const source = { ...draft.manifest.source, microversionId: sent.state.microversionId };
  const main = { ...partOf("4", 303, []), manifest: { ...draft.manifest, source } };
  await act(() => app.cad.set({ draft: main }));
  const next = { ...main, revision: 304, variableChanges: height("36 in") };
  await act(() => app.cad.set({ draft: next }));
  const { finishing: _, ...done } = sent;
  await act(() => app.cad.set({ batch: { ...done, branchWorkspaceId: null } }));
  const receipt = page.getByRole("region", { name: "In Onshape" });
  expect.soft(receipt.getByRole("button", { name: /Sync$/ }).query()).toBeNull();
  await expect.element(result).toBeVisible();
  await expect.element(send).not.toBeInTheDocument();
  await act(() => read.resolve());
  await expect.element(send).toBeEnabled();
  await act(() => vi.advanceTimersByTime(3000));
  await expect.element(result).not.toBeInTheDocument();
});

it("never brings the dismissed result back with Sync while the merged draft is on its way", async () => {
  const { assembly, draft, batch, loading } = previewedRobot();
  const sent = { ...batch, batchId: CadBatchId.make("delayed-main") };
  await using app = await openRobot({ assembly, draft });
  using _timers = fakeTimers();
  await act(() => app.cad.set({ batch: sent }));
  const result = button("In Onshape");
  await expect.element(result).toBeVisible();
  await act(() => vi.advanceTimersByTime(4000));
  await expect.element(result).not.toBeInTheDocument();
  const read = Promise.withResolvers<void>();
  app.cad.holdDrafts(read.promise);
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: sent.state.microversionId };
  await act(() => app.cad.set({ draft: { ...main, manifest: { ...main.manifest, source } } }));
  const { finishing: _, ...done } = sent;
  await act(() => app.cad.set({ batch: { ...done, branchWorkspaceId: null } }));
  await expect.element(result).not.toBeInTheDocument();
  await act(() => read.resolve());
  await expect.element(result).not.toBeInTheDocument();
  // The full Main drawing can arrive before assembly cleanup clears isLoading.
  const status = {
    ...loading.status,
    shapes: assembly.status.shapes,
    robot: { ...assembly.status.robot!, modelId: "whole", revision: loading.status.revision },
  };
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("whole");
  const bar = page.getByRole("progressbar", { name: "Loading parts" });
  await expect.element(bar).not.toBeInTheDocument();
  await act(() => app.cad.set({ assembly: loading }));
  await expect.element(bar).toBeVisible();
});

it("shows one bottom line, clearing success four seconds into a slow assembly refresh", async () => {
  const { assembly, draft, batch } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: awaitingPreview(302),
  });
  const shape = page.getByText(/Exact shape is coming/);
  await expect.element(shape).toBeVisible();
  await expect.element(robotSource).not.toBeInTheDocument();
  const id = CadBatchId.make("slow-refresh");
  const sent = { ...batch, batchId: id };
  await act(() => app.cad.set({ batch: { ...sent, state: { _tag: "merging" } } }));
  const line = page.getByText(/^Sending to Onshape, /);
  await expect.element(line).toBeVisible();
  await expect.element(shape).not.toBeInTheDocument();
  const bottom = line.element().closest("section")!.getBoundingClientRect().bottom;
  using _timers = fakeTimers();
  await act(() => app.cad.set({ batch: sent }));
  const result = button("In Onshape");
  await expect.element(result).toBeVisible();
  expect(result.element().closest("[data-assembly-panel]")).toBeNull();
  expect(result.element().closest("section")!.getBoundingClientRect().bottom).toBeCloseTo(
    bottom,
    0,
  );
  await expect.element(page.getByText("Updating the panel")).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTime(3999));
  await expect.element(result).toBeVisible();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(result).not.toBeInTheDocument();
  await expect.element(shape).toBeVisible();
  await expect.element(send).not.toBeInTheDocument();
  await expect.element(button(/Sync$/)).toBeDisabled();
  await act(() => app.cad.set({ draft: partOf("4", 303), rebuild: awaitingPreview(303) }));
  await expect.element(shape).toBeVisible();
  const { finishing: _, ...stopped } = sent;
  await act(() => app.cad.set({ batch: stopped }));
  await expect
    .element(
      page.getByRole("region", { name: "In Onshape" }).getByRole("button", { name: /Sync$/ }),
    )
    .toBeVisible();
});

it("keeps a preview received during Send across a gap in the Main drawing", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  const { checkedModelId: _, finishing: _step, hasBranchShape: _shape, ...sent } = batch;
  await act(() =>
    app.cad.set({ batch: { ...sent, checkedBranch: null, state: { _tag: "checking" } } }),
  );
  await act(() => app.cad.set({ rebuild }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  await app.click("arm p1");
  await act(() => app.cad.set({ batch: { ...batch, state: { _tag: "merging" } } }));
  await act(() => app.cad.set({ batch, syncing: true }));
  await act(() => app.cad.set({ rebuild: { rebuilding: null, result: null } }));
  await act(() => app.cad.set({ assembly: loading }));
  await act(() =>
    app.cad.set({ assembly: { ...loading, status: { ...loading.status, robot: null } } }),
  );
  expect.soft(app.asked.models.at(-1)).toBe("exact robot");
  const partial = { ...assembly.status.robot!, revision: loading.status.revision, isWhole: false };
  await act(() =>
    app.cad.set({ assembly: { ...loading, status: { ...loading.status, robot: partial } } }),
  );
  const robot = { ...partial, isWhole: true, modelId: "confirmed" };
  const status = { ...loading.status, robot, isLoading: false, shapes: FULL };
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("confirmed");
  expect(app.asked.models).toEqual([assembly.status.robot!.modelId, "exact robot", "confirmed"]);
  expect(app.asked.lit).toEqual(["arm p1"]);
});

it("keeps the bounds of a taller preview that finishes loading during Send", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  await using app = await openRobot({
    assembly,
    draft,
    rebuild: { rebuilding: 302, result: null },
  });
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  Object.assign(app.asked.sizes, { "exact robot": [1, 1, 3], confirmed: [1, 1, 3] });
  await act(() => useLate.setState({ late: "exact robot" }));
  await act(() => app.cad.set({ rebuild }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  await act(() => app.cad.set({ batch, assembly: loading }));
  await act(() => useLate.setState({ late: null }));
  expect(app.asked.models.at(-1)).toBe("exact robot");
  const robot = {
    ...assembly.status.robot!,
    modelId: "confirmed",
    revision: loading.status.revision,
  };
  const status = { ...loading.status, robot, isLoading: false, shapes: FULL };
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("confirmed");
  expect(app.asked.fits).toBe(0);
});

it("keeps the exact robot through its merge until the confirmed drawing arrives", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  await using app = await openRobot({ assembly, draft, rebuild });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  app.asked.models.length = 0;
  const { checkedModelId: _file, finishing: _step, hasBranchShape: _shape, ...sent } = batch;
  await act(() =>
    app.cad.set({
      batch: { ...sent, checkedBranch: null, state: { _tag: "checking" } },
      rebuild: { result: null, rebuilding: null },
    }),
  );
  expect(app.asked.models.at(-1)).toBe("exact robot");
  await act(() => app.cad.set({ batch: { ...batch, state: { _tag: "merging" } } }));
  await act(() => app.cad.set({ batch, syncing: true }));
  await act(() => app.cad.set({ rebuild: { rebuilding: null, result: null } }));
  await act(() => app.cad.set({ assembly: loading }));
  const fresh = {
    ...assembly.status.robot!,
    revision: loading.status.revision,
    modelId: "confirmed",
  };
  const interim = { ...fresh, modelId: "guess", isWhole: false, isUnconfirmed: true };
  await act(() =>
    app.cad.set({ assembly: { ...loading, status: { ...loading.status, robot: interim } } }),
  );
  const main = partOf("4", 303, []);
  const source = { ...main.manifest.source, microversionId: batch.state.microversionId };
  await act(() =>
    app.cad.set({ draft: { ...main, manifest: { ...main.manifest, source } }, syncing: false }),
  );
  const { finishing: _, hasBranchShape: _has, checkedModelId: _id, ...done } = batch;
  await act(() => app.cad.set({ batch: { ...done, branchWorkspaceId: null } }));
  await expect.element(page.getByText("Not confirmed by Onshape yet")).not.toBeInTheDocument();
  expect(app.asked.models).toEqual(["exact robot"]);
  await expect
    .element(page.getByRole("progressbar", { name: "Loading parts" }))
    .not.toBeInTheDocument();
  await act(() =>
    app.cad.set({
      assembly: {
        ...loading,
        status: {
          ...loading.status,
          robot: fresh,
          shapes: ["ready", "ready", "ready"],
          isLoading: false,
        },
      },
    }),
  );
  await expect.poll(() => app.asked.models.at(-1)).toBe("confirmed");
  // Main reported an incomplete file, but the complete preview stayed on screen.
  // With no user orbit to suppress a fit, the same extents must still leave the camera alone.
  expect(app.asked.fits).toBe(0);
  await expect.element(page.getByText("Not confirmed by Onshape yet")).not.toBeInTheDocument();
});

it.each(["other file", "unchecked", "other version"])(
  "lets go of the exact robot after a merge with a %s",
  async (reason) => {
    const { assembly, draft, batch, rebuild, loading } = previewedRobot();
    await using app = await openRobot({ assembly, draft, rebuild });
    await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
    await act(() =>
      app.cad.set({
        batch: {
          ...batch,
          ...(reason === "other file" && { checkedModelId: "another" }),
          ...(reason === "unchecked" && { state: { ...batch.state, unchecked: true } }),
        },
      }),
    );
    const { status } = loading;
    await act(() =>
      app.cad.set({
        assembly: {
          ...loading,
          status: {
            ...status,
            ...(reason === "other version" && { ref: { ...status.ref, microversionId: SYNCED } }),
          },
        },
      }),
    );
    await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  },
);

it.each(["exact", "local", "marked"])(
  "keeps the %s picture when assembly notices beat the merge, even if confirmation fails",
  async (kind) => {
    const { assembly, draft, batch, rebuild, loading } = previewedRobot();
    const { result, drawing } = rebuild;
    const local = { ...drawing, exact: false, modelId: "local robot", partModelId: "local part" };
    const first =
      kind === "exact"
        ? rebuild
        : {
            result,
            rebuilding: null,
            ...(kind === "local" && { drawing: local }),
          };
    await using app = await openRobot({ assembly, draft, rebuild: first });
    const visible = first.drawing?.modelId ?? assembly.status.robot!.modelId;
    await expect.poll(() => app.asked.models.at(-1)).toBe(visible);
    app.asked.models.length = 0;
    const { finishing: _, hasBranchShape: _has, ...sent } = batch;
    await act(() => app.cad.set({ batch: { ...sent, state: { _tag: "merging" } } }));
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: null } }));
    await act(() => app.cad.set({ assembly: loading }));
    await act(() =>
      app.cad.set({ batch: { ...sent, state: { ...sent.state, _tag: "merged-unverified" } } }),
    );
    await act(() => app.cad.set({ batch: sent }));
    const guess = {
      ...assembly.status.robot!,
      revision: loading.status.revision,
      modelId: "guess",
      isWhole: false,
      isUnconfirmed: true,
    };
    await act(() =>
      app.cad.set({
        assembly: {
          ...loading,
          status: {
            ...loading.status,
            robot: guess,
            isLoading: false,
            isDrawingBroken: true,
          },
        },
      }),
    );
    await expect.element(page.getByText(/could not be put together/)).toBeVisible();
    await expect.element(page.getByText("Not confirmed by Onshape yet")).not.toBeInTheDocument();
    await expect.element(page.getByRole("img", { name: /^Onshape Main/ })).not.toBeInTheDocument();
    await act(() => app.cad.set({ draft: partOf("4", 303) }));
    await expect.element(page.getByText(/Without your latest changes/)).not.toBeInTheDocument();
    expect(app.asked.models).toEqual([visible]);
  },
);

it("falls back to the available provisional file when a recovering viewer loses the draft", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  await using app = await openRobot({ assembly, draft, rebuild });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  await act(() => app.cad.set({ batch }));
  const robot = {
    ...assembly.status.robot!,
    modelId: "interim",
    revision: loading.status.revision,
    isWhole: false,
    isUnconfirmed: false,
  };
  await act(() =>
    app.cad.set({
      assembly: {
        ...loading,
        status: { ...loading.status, robot, isLoading: false, isDrawingBroken: true },
      },
    }),
  );
  await act(() => useBroken.setState({ error: new CadViewerError({ reason: "lost" }) }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("interim");
  await act(() => useBroken.setState({ error: null }));
  await expect.element(page.getByText("Not confirmed by Onshape yet")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Measure", exact: true })).toBeDisabled();
  const whole = { ...robot, modelId: "complete", isWhole: true };
  const status = { ...loading.status, robot: whole, isLoading: false, shapes: FULL };
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("complete");
  // This time a partial file really was on screen, so fit the completed assembly.
  expect(app.asked.fits).toBe(1);
});

it("keeps the exact robot unconfirmed when Main returns no file after a failure", async () => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  await using app = await openRobot({ assembly, draft, rebuild });
  await expect.poll(() => app.asked.models.at(-1)).toBe("exact robot");
  await act(() => app.cad.set({ batch }));
  await act(() => app.cad.set({ rebuild: { rebuilding: null, result: null }, assembly: loading }));
  await act(() =>
    app.cad.set({
      assembly: {
        ...loading,
        status: {
          ...loading.status,
          robot: null,
          isLoading: false,
          shapes: ["failed", "failed", "failed"],
        },
      },
    }),
  );
  await expect.element(page.getByText(/3 kinds of parts could not be loaded/)).toBeVisible();
  await expect.element(page.getByText("Not confirmed by Onshape yet")).not.toBeInTheDocument();
  expect(app.asked.models.at(-1)).toBe("exact robot");
});

// The receipt makes the local drawing the unconfirmed robot until Main finishes.
it.each(["stop", "fail", "discard"])(
  "keeps the sent robot through %s of the next Send",
  async (end) => {
    const { assembly, draft, batch, rebuild, loading } = previewedRobot();
    const local = {
      ...rebuild.drawing,
      exact: false,
      modelId: "local 36",
      partModelId: "local part",
    };
    await using app = await openRobot({
      assembly,
      draft,
      rebuild: { rebuilding: null, result: rebuild.result, drawing: local },
    });
    await expect.poll(() => app.asked.models.at(-1)).toBe(local.modelId);
    const since = app.asked.models.length;
    const robot = {
      ...assembly.status.robot!,
      modelId: local.modelId,
      isWhole: false,
      isUnconfirmed: true,
    };
    await act(() =>
      app.cad.set({ batch, assembly: { ...assembly, status: { ...assembly.status, robot } } }),
    );
    const source = { ...draft.manifest.source, microversionId: batch.state.microversionId };
    const next = { ...partOf("4", 304), manifest: { ...draft.manifest, source } };
    await act(() =>
      app.cad.set({
        draft: next,
        assembly: { ...loading, status: { ...loading.status, robot } },
        rebuild: { rebuilding: next.revision, result: null },
      }),
    );
    const checking = batchOf(
      { _tag: "checking" },
      {
        batchId: CadBatchId.make("next-height"),
        checkedAgainst: null,
        checkedBranch: null,
        agreed: {},
        plan: { source, draftRevision: next.revision, operations: next.operations },
      },
    );
    await act(() => app.cad.set({ batch: checking }));
    const state: CadBatchState =
      end === "fail"
        ? { _tag: "failed", failure: { _tag: "rebuild-failed", problems: [] } }
        : { _tag: "discarded", mayBeInMain: false };
    await act(() => app.cad.set({ batch: { ...checking, state } }));
    if (end === "discard")
      await act(() =>
        app.cad.set({ batch: null, draft: { ...next, revision: 305, operations: [] } }),
      );
    await expect.element(button("Measure")).toBeDisabled();
    expect(app.asked.models.at(-1)).toBe(local.modelId);
    const complete = {
      ...assembly.status.robot!,
      modelId: "exact 36",
      revision: loading.status.revision,
    };
    await act(() =>
      app.cad.set({
        assembly: {
          ...loading,
          status: { ...loading.status, robot: complete, isLoading: false, shapes: FULL },
        },
      }),
    );
    await expect.poll(() => app.asked.models.at(-1)).toBe(complete.modelId);
    expect(app.asked.models.slice(since)).not.toContain(assembly.status.robot!.modelId);
  },
);

it.each([
  "48",
  "48 then 50",
  "send again",
  "cancel second",
  "intervening merge",
  "different size",
  "discard",
  "undo",
  "not drawn",
  "lost viewer",
  "switch robot",
  "withdrawn",
  "preview failed",
  "other assembly version",
])("typing through the receipt: %s", async (order) => {
  const { assembly, draft, batch, rebuild, loading } = previewedRobot();
  const size = (expression: string) => [
    { elementId: OnshapeElementId.make(id("8")), name: "height", expression },
  ];
  const sent = {
    ...batch,
    plan: { ...batch.plan, operations: [], variableChanges: size("36 in") },
  };
  const stoppedAtOriginal = (revision: number) => {
    const stopped = rebuiltHere(revision, "outline", { modelId: null });
    return { ...stopped, originalStop: stopped.stop! };
  };
  const picture = (revision: number, size: number) => ({
    rebuilding: null,
    result: {
      ...stoppedAtOriginal(revision),
      partly: {
        level: "probable" as const,
        modelId: "part " + size,
        features: rebuiltHere(revision).features,
        made: [],
        doubtful: [],
        leftOut: [],
      },
    },
    drawing: {
      ...rebuild.drawing,
      draftRevision: revision,
      exact: false,
      modelId: "local " + size,
      partModelId: "part " + size,
    },
  });
  const start = { ...draft, operations: [], variableChanges: size("36 in") };
  await using app = await openRobot({ assembly, draft: start, rebuild: picture(302, 36) });
  await expect.poll(() => app.asked.models.at(-1)).toBe("local 36");
  await act(() => app.cad.set({ batch: { ...sent, state: { _tag: "merging" } } }));
  const next = { ...start, revision: 303, variableChanges: size("48 in") };
  if (order === "not drawn")
    await act(() => useLate.setState({ late: "local 48", previous: "local 36" }));
  await act(() => app.cad.set({ draft: next, rebuild: picture(303, 48) }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("local 48");
  const later =
    order === "48 then 50" ? { ...next, revision: 304, variableChanges: size("50 in") } : next;
  if (later !== next) {
    await act(() => app.cad.set({ draft: later, rebuild: picture(304, 50) }));
    await expect.poll(() => app.asked.models.at(-1)).toBe("local 50");
  }
  using _timers = order === "48" || order === "undo" ? fakeTimers() : null;
  const since = app.asked.models.length;
  const robot = {
    ...assembly.status.robot!,
    modelId: "local 36",
    isWhole: false,
    isUnconfirmed: true,
  };
  await act(() =>
    app.cad.set({ assembly: { ...assembly, status: { ...assembly.status, robot } } }),
  );
  await act(() =>
    app.cad.set({
      batch:
        order === "intervening merge"
          ? { ...sent, state: { ...sent.state, unchecked: true } }
          : sent,
    }),
  );
  const source = { ...draft.manifest.source, microversionId: sent.state.microversionId };
  await act(() =>
    app.cad.set({
      draft: {
        ...later,
        revision: 305,
        manifest: { ...draft.manifest, source },
        variableChanges:
          order === "different size"
            ? size("52 in")
            : order === "discard"
              ? []
              : later.variableChanges,
      },
      rebuild: { rebuilding: 305, result: null },
    }),
  );
  const status = {
    ...loading.status,
    robot,
    ...(order === "switch robot" && {
      ref: { ...loading.status.ref, elementId: OnshapeElementId.make(id("e")) },
    }),
    ...(order === "other assembly version" && {
      ref: { ...loading.status.ref, microversionId: SYNCED },
    }),
  };
  await act(() => app.cad.set({ assembly: { ...loading, status } }));
  if (order === "lost viewer") {
    expect(app.asked.models.slice(since)).toEqual([]);
    await act(() => useBroken.setState({ error: new CadViewerError({ reason: "lost" }) }));
    await expect.poll(() => app.asked.models.at(-1)).toBe("local 36");
    await act(() => useBroken.setState({ error: null }));
    await expect.element(button("Measure")).toBeDisabled();
    return;
  }
  if (order === "undo") {
    expect(app.asked.models.slice(since)).toEqual([]);
    await act(() =>
      app.cad.set({
        draft: {
          ...later,
          revision: 306,
          manifest: { ...draft.manifest, source },
          variableChanges: [],
        },
        rebuild: { rebuilding: 306, result: null },
      }),
    );
    expect(app.asked.models.slice(since)).toEqual(["local 36"]);
    await act(() => vi.advanceTimersByTime(4100));
    const { finishing: _, ...done } = sent;
    await act(() => app.cad.set({ batch: { ...done, branchWorkspaceId: null } }));
    await expect.element(button("Measure")).toBeDisabled();
    const bar = page.getByRole("progressbar", { name: "Loading parts" });
    expect.soft(bar.query()).toBeNull();
    await act(() => useLate.setState({ late: "local 36" }));
    await expect.element(bar).toBeVisible();
    await act(() => useLate.setState({ previous: "local 36", late: "exact 36" }));
    const complete = { ...assembly.status.robot!, revision: status.revision, modelId: "exact 36" };
    await act(() =>
      app.cad.set({
        assembly: {
          ...loading,
          status: { ...status, robot: complete, shapes: FULL, isLoading: false },
        },
      }),
    );
    const label = page.getByText("Loading the newest model");
    expect.soft(label.query()).toBeNull();
    await act(() => useLate.setState({ previous: null }));
    await expect.element(label).toBeVisible();
    await act(() => useLate.setState({ late: null }));
    await act(() =>
      app.cad.set({
        assembly: { ...loading, status: { ...status, revision: status.revision + 1 } },
      }),
    );
    await expect.element(bar).toBeVisible();
    return;
  }
  if (order === "send again" || order === "cancel second") {
    expect(app.asked.models.slice(since)).toEqual([]);
    const click = batchOf(
      { _tag: "checking" },
      {
        batchId: CadBatchId.make("send-again"),
        checkedAgainst: null,
        checkedBranch: null,
        agreed: {},
        plan: {
          source,
          draftRevision: 305,
          operations: [],
          variableChanges: later.variableChanges,
        },
      },
    );
    await act(() => app.cad.set({ batch: click }));
    expect(app.asked.models.slice(since)).toEqual([]);
    await expect.element(button("Measure")).toBeDisabled();
    if (order === "cancel second") {
      await act(() =>
        app.cad.set({ batch: { ...click, state: { _tag: "discarded", mayBeInMain: false } } }),
      );
      await act(() =>
        app.cad.set({
          draft: {
            ...later,
            revision: 306,
            manifest: { ...draft.manifest, source },
            variableChanges: [],
          },
          batch: null,
        }),
      );
      await expect.poll(() => app.asked.models.at(-1)).toBe("local 36");
      return;
    }
    const nextMain = OnshapeMicroversionId.make(id("9"));
    const receipt = {
      ...sent,
      batchId: click.batchId,
      plan: click.plan,
      checkedAgainst: source.microversionId,
      state: { ...sent.state, mergedInto: source.microversionId, microversionId: nextMain },
    };
    await act(() => app.cad.set({ batch: { ...receipt, state: { _tag: "merging" } } }));
    expect(app.asked.models.slice(since)).toEqual([]);
    await act(() => app.cad.set({ batch: receipt }));
    expect(app.asked.models.slice(since)).toEqual([]);
    const again = {
      ...status,
      ref: { ...status.ref, microversionId: nextMain },
      revision: status.revision + 1,
    };
    await act(() =>
      app.cad.set({
        assembly: { ...loading, status: again },
        draft: {
          ...later,
          revision: 306,
          manifest: { ...draft.manifest, source: { ...source, microversionId: nextMain } },
          variableChanges: [],
        },
        rebuild: { rebuilding: null, result: null },
      }),
    );
    expect(app.asked.models.slice(since)).toEqual([]);
    await expect.element(button("Measure")).toBeDisabled();
    const done = { ...assembly.status.robot!, revision: again.revision, modelId: "exact 48" };
    await act(() =>
      app.cad.set({
        assembly: { ...loading, status: { ...again, robot: done, shapes: FULL, isLoading: false } },
      }),
    );
    await expect.poll(() => app.asked.models.at(-1)).toBe("exact 48");
    expect(app.asked.models.slice(since)).toEqual(["exact 48"]);
    return;
  }

  const unsupported = stoppedAtOriginal(305);
  const waiting = { ...unsupported, referencePending: true as const };
  const checking = page.getByText(/Onshape is checking|exact shape (is coming|in about)/i);
  const building = { _tag: "building", draftRevision: 305 } as const;
  if (order === "48") {
    // The receipt clears before the first rebuild. The synced part file
    // arrives after the assembly, so the same draft is then rebuilt again.
    await act(() => vi.advanceTimersByTime(4100));
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: waiting } }));
    expect(app.asked.models.slice(since)).toEqual([]);
    await expect.element(checking).not.toBeInTheDocument();
    await act(() =>
      app.cad.set({ rebuild: { rebuilding: null, result: waiting, preview: building } }),
    );
    await expect.element(checking).not.toBeInTheDocument();
  }
  if (order === "withdrawn" || order === "preview failed")
    await act(() =>
      app.cad.set({
        rebuild:
          order === "withdrawn"
            ? { rebuilding: null, result: unsupported, preview: building }
            : {
                rebuilding: null,
                result: waiting,
                preview: { _tag: "failed", draftRevision: 305, problems: [] },
              },
      }),
    );
  if (order !== "48" && order !== "48 then 50") {
    await expect.poll(() => app.asked.models.at(-1)).toBe("local 36");
    return;
  }
  expect(app.asked.models.slice(since)).toEqual([]);
  await expect.element(button("Measure")).toBeDisabled();
  const complete = {
    ...assembly.status.robot!,
    modelId: "exact 36",
    revision: loading.status.revision,
  };
  await act(() =>
    app.cad.set({
      assembly: {
        ...loading,
        status: { ...loading.status, robot: complete, isLoading: false, shapes: FULL },
      },
    }),
  );
  expect(app.asked.models.slice(since)).toEqual([]);
  await expect.element(button("Measure")).toBeDisabled();
  await expect.element(button("Section")).toBeDisabled();
  if (order === "48") {
    await expect.element(checking).not.toBeInTheDocument();
    const unavailable = page.getByText(/The exact shape is unavailable/);
    const { finishing: _finishing, ...finished } = sent;
    await act(() =>
      app.cad.set({
        shapeStoredAt: null,
        syncing: false,
        rebuild: { rebuilding: null, result: waiting },
        batch: { ...finished, branchWorkspaceId: null },
      }),
    );
    await expect.element(unavailable).toBeVisible();
    expect(app.asked.models.slice(since)).toEqual([]);
    await expect.element(button(/Sync$/)).toBeEnabled();
    await button(/Sync$/).click();
    expect(app.cad.calls.at(-1)?.method).toBe("syncAssembly");
    await act(() => app.cad.set({ syncing: true, readingShapeOnly: true }));
    await expect.element(unavailable).not.toBeInTheDocument();
    await act(() => app.cad.set({ syncing: false, shapeModelId: "read again" }));
    await act(() => app.cad.set({ rebuild: { rebuilding: 305, result: null, preview: building } }));
    await expect.element(checking).not.toBeInTheDocument();
  }
  const fresh = picture(305, later === next ? 48 : 50);
  if (order === "48") {
    await act(() =>
      app.cad.set({
        rebuild: { rebuilding: null, result: fresh.result, preview: building, placingDraft: true },
      }),
    );
    expect(app.asked.models.slice(since)).toEqual([]);
  }
  await act(() =>
    app.cad.set({
      rebuild: {
        ...fresh,
        ...(order === "48" && { preview: building }),
        drawing: { ...fresh.drawing, baseModelId: complete.modelId, modelId: "rebuilt size" },
      },
    }),
  );
  await expect.poll(() => app.asked.models.at(-1)).toBe("rebuilt size");
  expect(app.asked.models.slice(since)).toEqual(["rebuilt size"]);
});

it("shows the newest size while the last Send is loading, only on the matching tab and revision", async () => {
  const { assembly, batch, loading } = previewedRobot();
  const main = partOf("4", 304, []);
  const source = { ...main.manifest.source, microversionId: batch.state.microversionId };
  const variableChanges = [
    { elementId: OnshapeElementId.make(id("8")), name: "height", expression: "42 in" },
  ];
  const draft = { ...main, variableChanges, manifest: { ...main.manifest, source } };
  const afterSend = {
    source,
    robot: loading.status.ref.elementId,
    draftRevision: 304,
    modelId: "next local",
    baseModelId: assembly.status.robot!.modelId,
  };
  const rebuild = { rebuilding: 304, result: null, afterSend };
  await using app = await openRobot({ assembly: loading, draft, batch, rebuild });
  await expect.poll(() => app.asked.models.at(-1)).toBe("next local");
  await expect.element(page.getByText(/exact shape is coming/i)).not.toBeInTheDocument();
  await act(() =>
    app.cad.set({ rebuild: { ...rebuild, afterSend: { ...afterSend, draftRevision: 303 } } }),
  );
  await expect.poll(() => app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  await act(() =>
    app.cad.set({
      rebuild: {
        ...rebuild,
        afterSend: {
          ...afterSend,
          source: { ...source, elementId: OnshapeElementId.make(id("1")) },
        },
      },
    }),
  );
  expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
  const click = batchOf(
    { _tag: "checking" },
    {
      plan: { operations: [], variableChanges, source, draftRevision: draft.revision },
      checkedAgainst: null,
      checkedBranch: null,
    },
  );
  await act(() => app.cad.set({ rebuild, batch: click }));
  await expect.poll(() => app.asked.models.at(-1)).toBe("next local");
  // A comparison withdrew the picture while the same edit was being checked.
  await act(() => app.cad.set({ rebuild: { rebuilding: 304, result: null } }));
  expect(app.asked.models.at(-1)).toBe(assembly.status.robot!.modelId);
});

it.each([380, 760])(
  "keeps Parts and Mates in place as the selected part opens at %i px",
  async (width) => {
    const world = withNew([]);
    const { pieces } = world.assembly;
    await using app = await openRobot(
      {
        ...world,
        assembly: {
          ...world.assembly,
          pieces: { ...pieces, assembly: { ...pieces.assembly, mates: MATES } },
        },
      },
      width,
    );
    const mates = button("Mates that need a look");
    await expect.element(mates).toBeVisible();
    const controls = [button(/^\d+ parts$/), mates];
    await document.fonts.ready;
    const bounds = () =>
      controls.map((control) => control.element().getBoundingClientRect().toJSON());
    const before = bounds();
    await app.click("arm p1");
    await act(() => app.cad.set({ draft: partOf("4", 401, []) }));
    await expect.element(button("Back to Bracket")).toBeEnabled();
    expect(bounds()).toEqual(before);
  },
);

it.each([380, 760])(
  "keeps All sizes in place as the Changed group comes and goes at %i px",
  async (width) => {
    const elementId = OnshapeElementId.make(id("b"));
    const variables = [
      { name: "length", type: "LENGTH", expression: "80 mm", value: "0.08 meter" },
    ];
    const draft = {
      ...partOf("4", 4450, []),
      variableTables: [{ variableStudioReference: { referenceElementId: elementId }, variables }],
      variableStudios: [{ elementId, name: "Robot", variables }],
    };
    await using app = await openRobot({ ...withNew([]), draft }, width);
    await app.click("arm p1");
    const all = button(/^All sizes/);
    await expect.element(all).toBeEnabled();
    await document.fonts.ready;
    const before = all.element().getBoundingClientRect().toJSON();
    await act(() =>
      app.cad.set({
        draft: {
          ...draft,
          revision: 4451,
          variableChanges: [{ elementId, name: "length", expression: "90 mm" }],
        },
      }),
    );
    await expect.element(sizesCard.getByText("Changed", { exact: true })).toBeVisible();
    expect.soft(all.element().getBoundingClientRect().toJSON()).toEqual(before);
    await act(() => app.cad.set({ draft: { ...draft, revision: 4452 } }));
    await expect.element(sizesCard.getByText("Changed", { exact: true })).not.toBeInTheDocument();
    expect(all.element().getBoundingClientRect().toJSON()).toEqual(before);
    await all.click();
    await expect.element(sizesCard.getByRole("searchbox")).toBeVisible();
  },
);

it.each([380, 760])(
  "keeps a single assembly Send in the header through a newer edit at %i px",
  async (width) => {
    const world = sendable(BRACES);
    await using app = await openRobot(world, width);
    const send = button("Send to Onshape and merge");
    const sync = button(/Sync$/);
    const changes = page.getByRole("img", { name: /^3 changes/ });
    await expect.element(send).toBeEnabled();
    await document.fonts.ready;
    const bounds = () => {
      expect(send.elements()).toHaveLength(1);
      const rect = send.element().getBoundingClientRect();
      expect(sync.element().getBoundingClientRect().top).toBeLessThan(rect.bottom);
      expect(sync.element().getBoundingClientRect().bottom).toBeGreaterThan(rect.top);
      const count = changes.element().getBoundingClientRect();
      expect(count.right).toBeLessThanOrEqual(rect.left);
      expect(count.top).toBeLessThan(rect.bottom);
      expect(count.bottom).toBeGreaterThan(rect.top);
      expect(rect.right).toBeLessThanOrEqual(sync.element().getBoundingClientRect().left);
      expect(
        send
          .element()
          .contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      ).toBe(true);
      return rect.toJSON();
    };
    const before = bounds();
    const batch = agreedBatch(world, { _tag: "checking" });
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(batch.createdAt) + 9000);
    await act(() => app.cad.set({ batch, draft: { ...world.draft, revision: 4 } }));
    await expect.element(button("Stop")).toBeVisible();
    expect(send.elements()).toHaveLength(1);
    await expect.element(send).toBeEnabled();
    expect(bounds()).toEqual(before);
    await expect.element(button("More ways to send")).not.toBeInTheDocument();
    await page
      .getByRole("region", { name: "CAD: Practice robot" })
      .screenshot({ path: `__screenshots__/cad-panel/assembly-queue-${width}.png` });
    // Adding another part must not make the queued draft look like it sends that part too.
    await act(() =>
      app.cad.set({
        placing: {
          ...world.placing,
          revision: 8,
          parts: [...BRACES, newPart(3, "Shaft", 0.3)],
        },
      }),
    );
    await expect.element(page.getByText("This can go after the send above.")).toBeVisible();
    expect(bounds()).toEqual(before);
    await send.click();
    await vi.waitFor(() =>
      expect(sent(app, "apply")).toMatchObject([
        { input: { queueAfter: batch.batchId, revision: 4, mergesWhenClean: true } },
      ]),
    );
    expect(sent(app, "apply")[0]!.input).not.toHaveProperty("placing");
  },
);

it.each([380, 760, 840])(
  "keeps the same assembly tools in place through preview and Send at %i px",
  async (width) => {
    const { assembly, draft, batch, rebuild, loading } = previewedRobot();
    const syncedAt = "2026-12-28T21:00:00.000Z";
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(syncedAt));
    const { pieces } = assembly;
    await using app = await openRobot(
      {
        assembly: {
          ...assembly,
          pieces: { ...pieces, assembly: { ...pieces.assembly, mates: MATES } },
        },
        rebuild: { rebuilding: null, result: null },
      },
      width,
    );
    await expect.element(button("Mates that need a look")).toBeVisible();
    await act(() => app.cad.set({ draft: partOf("4", 301, []) }));
    await expect.element(button("Back to Bracket")).toBeVisible();
    await expect.element(button("Measure")).toBeEnabled();
    await document.fonts.ready;
    const controls = ["Measure", "Section", "Clay view", "Views", "Back to Bracket", /Sync$/].map(
      (name) => {
        const node = button(name).element();
        return { name, node, rect: node.getBoundingClientRect().toJSON() };
      },
    );
    const check = (step: string) => {
      for (const { name, node, rect } of controls) {
        expect(button(name).query(), `${step} ${name}`).toBe(node);
        expect(node.getBoundingClientRect().toJSON(), `${step} ${name}`).toEqual(rect);
      }
      expect(button("Clay view").element()).toBeEnabled();
      expect(button("Views").element()).toBeEnabled();
    };
    const batchId = CadBatchId.make(`tool-rail-${width}`);
    const picture = { ...rebuild, preview: { ...rebuild.preview, batchId } };
    const sent = { ...batch, batchId };
    await act(() =>
      useLate.setState({ late: rebuild.drawing.modelId, previous: assembly.status.robot!.modelId }),
    );
    await act(() => app.cad.set({ draft, rebuild: picture }));
    await expect.poll(() => app.asked.models.at(-1)).toBe(rebuild.drawing.modelId);
    check("downloading");
    await button("Measure").click();
    expect(app.asked.mode).toBe("geometry");
    await button("Section").click();
    const fits = app.asked.fits;
    await button("Views").click();
    await page.getByRole("menuitem", { name: /Fit to panel/ }).click();
    expect(app.asked.fits).toBe(fits + 1);
    await act(() => useLate.setState({ late: null }));
    check("preview");
    for (const name of ["Measure", "Section"]) {
      await expect.element(button(name)).toHaveAttribute("aria-pressed", "true");
      await button(name).click();
    }
    await act(() =>
      app.cad.set({ batch: { ...sent, state: { _tag: "applying", appliedOperations: 1 } } }),
    );
    await expect.element(button("Stop")).toBeVisible();
    check("sending");
    await act(() => app.cad.set({ batch: sent, assembly: loading }));
    await expect.element(button("In Onshape")).toBeVisible();
    check("receipt");
    await expect.element(button("Mates that need a look")).not.toBeInTheDocument();
    const main = partOf("4", 303, []);
    const source = { ...main.manifest.source, microversionId: sent.state.microversionId };
    const status = {
      ...loading.status,
      syncedAt,
      isLoading: false,
      shapes: assembly.status.shapes,
      robot: { ...assembly.status.robot!, modelId: "next base", revision: loading.status.revision },
    };
    await act(() => useLate.setState({ late: "next base", previous: rebuild.drawing.modelId }));
    await act(() =>
      app.cad.set({
        draft: { ...main, manifest: { ...main.manifest, source } },
        assembly: { ...loading, status },
      }),
    );
    await expect.poll(() => app.asked.models.at(-1)).toBe("next base");
    check("new base loading");
    await expect.element(button("Measure")).toBeDisabled();
    await expect.element(button("Section")).toBeDisabled();
    await act(() => useLate.setState({ late: null }));
    await expect.element(button("Measure")).toBeEnabled();
    check("new base");
    await shot(`steady-assembly-tools-${width}`);
  },
);

it.each([380, 760])("keeps the assembly still under bottom notices at %i px", async (width) => {
  const { assembly, draft, batch } = previewedRobot();
  await using app = await openRobot({ assembly, draft, rebuild: awaitingPreview(302) }, width);
  await app.click("arm p1");
  const plate = sizesCard.getByRole("button", { name: /^Plate (?!outline)/ });
  await plate.click();
  const depth = sizesCard.getByRole("textbox", { name: /^Plate Depth/ });
  await expect.element(depth).toBeVisible();
  await document.fonts.ready;
  const measure = () =>
    [
      document.querySelector("[data-cad-frame]")!,
      app.viewer.canvas,
      depth.element(),
      plate.element(),
      button("Measure").element(),
      page.getByTestId("composer-editor").element(),
    ].map((node) => node.getBoundingClientRect().toJSON());
  const before = measure();
  const check = () => {
    expect(measure()).toEqual(before);
    const box = document.querySelector("[data-cad-status]")!.getBoundingClientRect();
    expect(box.top).toBeGreaterThan(depth.element().getBoundingClientRect().bottom);
  };
  await expect.element(page.getByText(/exact shape is coming/i)).toBeVisible();
  check();
  const sent = { ...batch, batchId: CadBatchId.make(`notice-${width}`) };
  const progress = page.getByRole("region", { name: "Send to Onshape and merge" });
  const start = Date.parse(sent.createdAt);
  using _now = vi.spyOn(Date, "now");
  const at = async (seconds: number) => {
    _now.mockReturnValue(start + seconds * 1000);
    await act(() =>
      app.cad.set({
        batch: { ...sent, state: { _tag: "applying", appliedOperations: 1 } },
      }),
    );
    await expect.element(progress.getByText(`Sending to Onshape, ${seconds} s`)).toBeVisible();
    check();
    return [progress.element(), button("Stop").element()].map((node) =>
      node.getBoundingClientRect().toJSON(),
    );
  };
  const nine = await at(9);
  expect(await at(10)).toEqual(nine);
  expect(await at(100)).toEqual(nine);
  await act(() => app.cad.set({ draft: partOf("4", 303) }));
  await expect.element(progress.getByText("Your newer changes stay in the draft.")).toBeVisible();
  expect(button("Stop").element().getBoundingClientRect().toJSON()).toEqual(nine[1]);
  await expect.element(button("Send to Onshape and merge")).toBeVisible();
  check();
  await act(() => app.cad.set({ batch: sent }));
  const receipt = button("In Onshape");
  await receipt.click();
  await expect.element(page.getByText("Updating the panel")).toBeVisible();
  await shot(`steady-assembly-${width}-details`);
  check();
  await act(() => app.cad.set({ batch: { ...sent, finishing: "restoring" } }));
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  check();
});
