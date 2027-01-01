import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CadBatchId,
  type CadDraft,
  type CadBatchFailure,
  type CadPlacedCheck,
  type CadBatch,
  type CadBatchState,
  CAD_WS_METHODS,
  CadRequestError,
  CadTargetNotEmptyError,
  OnshapeBlockedError,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeUnavailableError,
  OnshapeWorkspaceId,
  type CadShapeCheck,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { create } from "zustand";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { setAppearanceMode } from "~/hooks/useTheme";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  batchOf,
  BRANCH_CHECKED,
  type CadWorld,
  CHANGES,
  draftOf,
  feature,
  installFakeCad,
  MOVED,
  problem,
  rebuiltHere,
  SYNCED,
} from "../../../test/fakeCad";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  noteAgent,
  streamReply,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { act, render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { CadServerLostError } from "../store/downloadModel";
import { type CadFocus, type CadViewer, CadViewerError } from "../viewer/cadViewerTypes";
import {
  type CadEditSlotProps,
  type CadModelPhase,
  type CadModelSlotProps,
  cadPanelSlots,
} from "./slots";

// Failures these guard against: a state shows nothing or no way on; Onshape is asked for something
// nobody clicked, or by one stray press; Send or Sync acts on a draft the user did not see; merged
// changes look pending; the wrong model passes for the changed one; a refusal goes unexplained; a
// vanished button drops the keyboard's place; a streaming reply renders the panel.

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- a test here takes a picture of 24 states, which CI draws in software: that took over 15 s, none of it a hidden wait.
vi.setConfig({ testTimeout: 60_000 });

/** How far the stand-in for the viewer has come. */
const usePhase = create<{ readonly phase: CadModelPhase; readonly error?: unknown }>(() => ({
  phase: "live",
}));

const renders: Array<string> = [];

/** All that the panel itself asks of a live viewer. */
/** What the panel has asked the model on screen to mark. */
let focus: CadFocus | null = null;
const viewer = {
  canvas: document.createElement("canvas"),
  setPickMode: () => {},
  boundsOf: () => Promise.resolve(null),
  setFocus: (next) => (focus = next),
} as Partial<CadViewer> as CadViewer;

/** Stands where the viewer will be: a plate that says which version it shows. */
function StandInModel({ source, facts, children }: CadModelSlotProps) {
  renders.push(source._tag);
  const { phase, error } = usePhase();
  const drawn = phase === "live" || phase === "still";
  return (
    <>
      {drawn ? (
        <svg
          role="img"
          aria-label={source._tag === "batch" ? "Plate from the branch" : "Synced plate"}
          viewBox="0 0 760 540"
          preserveAspectRatio="xMidYMid slice"
          className="absolute inset-0 size-full bg-card text-muted-foreground"
        >
          <path
            d="M90 300 430 175 Q500 160 510 215 L590 400 Q600 470 530 470 L100 340 Q60 320 90 300Z"
            fill="currentColor"
          />
          <ellipse
            cx="430"
            cy="225"
            rx={source._tag === "batch" ? 56 : 44}
            ry={source._tag === "batch" ? 32 : 25}
            fill={source._tag === "batch" ? "var(--color-info)" : "var(--color-card)"}
          />
        </svg>
      ) : null}
      {children(
        phase,
        phase === "live" ? viewer : null,
        phase === "live" || phase === "still" ? facts : null,
        phase === "failed" ? { error, retry: () => usePhase.setState({ phase: "live" }) } : null,
      )}
    </>
  );
}

/** Stands where the editing controls will be, and says whether they would work. */
const StandInEditLayer = ({ readOnly, toolbar, isBlank }: CadEditSlotProps) => (
  <>
    <p className="sr-only">{readOnly ? "Draft locked" : "Draft open"}</p>
    {toolbar ? <p className="sr-only">Toolbar here</p> : null}
    {isBlank ? <p className="sr-only">Nothing to list</p> : null}
  </>
);

/** The panel as it ships, with the stand-in in the viewer's slot. */
function fillSlots(): Disposable {
  usePhase.setState({ phase: "live", error: undefined });
  const shipped = { ...cadPanelSlots };
  Object.assign(cadPanelSlots, {
    Model: StandInModel,
    EditLayer: StandInEditLayer,
    signIn: () => {},
  });
  return { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, shipped) };
}

const NARROW = 380;
const WIDE = 760;
// The panel's width is kept by thread.
const threads = {
  [NARROW]: threadWithHistory("thread-narrow", 1),
  [WIDE]: threadWithHistory("thread-wide", 1),
};
const thread = threads[WIDE];
const CAD_THREAD = scopeThreadRef(ENVIRONMENT_ID, thread.id);

const socket = installFakeSocket();
/** How many connections there have been. It goes up once the app can send again. */
const connections = () =>
  appAtomRegistry.get(environmentCatalog.sessionGenerationAtom(ENVIRONMENT_ID));

async function openPanel(width: keyof typeof threads) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, threads[width].id);
  localStorage.setItem(`t3code:preview-panel-width:${scopedThreadKey(ref)}`, String(width));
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
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await act(() => useRightPanelStore.getState().open(ref, "cad"));
  return app;
}

const button = (name: string | RegExp) => page.getByRole("button", { name });

/** Cancel has the focus in every dialog. Pressed any sooner, Enter would go to the page behind it. */
async function cancelWithEnter() {
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
}

type Scene = {
  readonly show: Partial<CadWorld>;
  readonly says: string | null;
  readonly next?: string | RegExp;
  /** Live unless named. */
  readonly phase?: CadModelPhase;
};

const signedIn = {
  _tag: "signed-in",
  accountId: draftOf([], 1).manifest!.accountId,
  name: "T",
} as const;
const draft = draftOf(CHANGES, 3);
const synced = draftOf([], 4, MOVED);
const during = (state: CadBatchState, fields = {}): Partial<CadWorld> => ({
  session: signedIn,
  draft,
  batch: batchOf(state, fields),
});
const failed = (failure: CadBatchFailure) => during({ _tag: "failed", failure });
const merge = { mergedInto: SYNCED, microversionId: MOVED, unchecked: false };
const raced = { mergedInto: MOVED, microversionId: MOVED, unchecked: true };
/** Onshape has the merge, but its answer never came. */
const lost = { mergedInto: null, microversionId: MOVED, unchecked: true };
const cleared = { branchWorkspaceId: null };
/** Onshape said no before there was a branch. */
const refusedAtStart = (step: "create-branch" | "check", status: number) =>
  during(
    {
      _tag: "failed",
      failure: { _tag: "rejected", step, operationIndex: null, status, message: null },
    },
    { ...cleared, checkedAgainst: null, checkedBranch: null },
  );

const broken = (id: string, name: string, fields: Parameters<typeof problem>[0] = {}) =>
  problem({ featureId: OnshapeFeatureId.make(id), name, ...fields });
/** Two causes, what they broke, and something that was broken before, as the server sorts them. */
const CAUSES_FIRST = [
  broken("old", "Old sketch", { brokenBefore: true }),
  broken("roller", "Roller", { reason: "The sketch is not closed.", operationIndex: 0 }),
  broken("key", "Shaft key", { reason: "The face it sat on is gone.", operationIndex: 1 }),
  ...Array.from({ length: 29 }, (_, index) =>
    broken(`bolt-${index}`, `Bolt ${index}`, {
      reason: 'Not sent, because it needs "Roller".',
      causedBy: OnshapeFeatureId.make("roller"),
    }),
  ),
  // Onshape allows a feature without a name, and the server asks for reasons of first causes only.
  broken("FNoName", " ", { causedBy: OnshapeFeatureId.make("key"), reason: null }),
  broken("slot", "Slot", { status: "WARNING", reason: "This slot is thin." }),
];

/** What the user reads for each reason the server stopped. */
const STOPPED: Record<Extract<CadBatchFailure, { _tag: "stopped" }>["reason"], string> = {
  "rolled-back": "Move it to the end of the feature list in Onshape",
  "branch-missing": "It was deleted in Onshape.",
  "branch-changed": "It was changed in Onshape",
  "not-confirmed": "Onshape took the changes but does not show them yet",
  "unexpected-result": "not what your draft asked for",
  "picks-unreadable": "This happens now and then.",
  "pick-missing": "pick it again",
  "other-app": "This version cannot continue it.",
  "too-few-bar-moves": "send fewer new features between others at a time",
  "assembly-missing": "open another assembly",
  "placed-part-gone": "Onshape no longer has the part that",
  "placed-part-unclear": "and does not guess",
  "already-placed": "An earlier send may have put it there",
  "maybe-placed": "the assembly has one more of it since",
  "placed-twice": "twice at the same spot",
  "hold-target-gone": "hold it to another part or leave it loose",
};
const MAY_BE_OVER = ["picks-unreadable", "too-few-bar-moves", "not-confirmed"];

/** Two new parts, one of them held to a part that is there. */
const HELD: CadPlacedCheck = {
  count: 2,
  others: 5,
  changedSinceSync: [],
  alsoChanged: [],
  maybeDifferent: [],
  held: { count: 1, moved: [] },
};

/** Bores that Onshape put on the corners of the plate, where the preview has none. */
const CUT_CORNERS = {
  _tag: "differs",
  places: [
    {
      min: [0.1055, 0.03, 0],
      max: [0.1345, 0.0586, 0.006],
      off: 0.0143,
      material: "less",
      faceIds: ["JHD", "JHH"],
      featureIds: [],
    },
    {
      min: [0.01, 0.01, 0.006],
      max: [0.02, 0.02, 0.006],
      off: 0.003,
      material: "more",
      faceIds: [],
      featureIds: [],
    },
  ],
  placeCount: 6,
  parts: { here: 1, onshape: 2 },
} satisfies CadShapeCheck;

/** One entry or more for every state, so a new one must say what the panel shows for it. */
const BATCH_SCENES: Record<CadBatchState["_tag"], ReadonlyArray<Scene & { name?: string }>> = {
  draft: [
    {
      show: during({ _tag: "draft" }, { branchWorkspaceId: null }),
      says: "Create a temporary branch",
    },
  ],
  applying: [
    {
      show: during({ _tag: "applying", appliedOperations: 1 }),
      says: "Edits made to the draft now will not be part of this.",
    },
  ],
  checking: [{ show: during({ _tag: "checking" }), says: "Rebuild every feature" }],
  conflicted: [
    {
      show: during({
        _tag: "conflicted",
        conflicts: [
          {
            _tag: "same-field",
            featureId: OnshapeFeatureId.make("bore"),
            name: "Bearing bore",
            field: "holeDiameterV3",
            base: { expression: "1.125 in" },
            local: { expression: "1.250 in" },
            main: { expression: "1.375 in" },
          },
          {
            _tag: "edit-versus-delete",
            featureId: OnshapeFeatureId.make("plate"),
            name: "Plate",
            deletedBy: "main",
          },
        ],
      }),
      says: "2 conflicts with Onshape",
      next: "Back to draft",
    },
  ],
  "ready-to-merge": [
    {
      show: during({ _tag: "ready-to-merge", problems: [] }),
      says: "Ready to merge",
      next: "Merge 3 changes",
    },
    {
      name: "ready-without-model",
      show: during({ _tag: "ready-to-merge", problems: [] }),
      phase: "empty",
      says: "There is no model of your changes to show. The check still counts.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-on-newer-main",
      show: during({ _tag: "ready-to-merge", problems: [] }, { checkedAgainst: MOVED }),
      says: "your changes were put on a newer version.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-with-warning",
      show: during({
        _tag: "ready-to-merge",
        problems: [problem({ status: "WARNING", reason: "This hole does not reach the part." })],
      }),
      says: "Some features have warnings. Look at them before you merge.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-with-newer-changes",
      show: { ...during({ _tag: "ready-to-merge", problems: [] }), draft: draftOf(CHANGES, 5) },
      says: "Your newer changes stay in the draft.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-with-unreadable-file",
      show: {
        ...during({ _tag: "ready-to-merge", problems: [] }),
        draft: { ...draft, workingFilesProblem: "features[2] has no name." },
      },
      says: "features[2] has no name.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-and-compared",
      show: during({ _tag: "ready-to-merge", problems: [], shape: { _tag: "same" } }),
      says: "Changes",
      next: "Merge 3 changes",
    },
    {
      name: "ready-not-compared",
      show: during({
        _tag: "ready-to-merge",
        problems: [],
        shape: { _tag: "not-compared", reason: "not-built-here" },
      }),
      says: "Weaver could not compare the shape. Look at the model.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-but-another-shape",
      show: during({ _tag: "ready-to-merge", problems: [], shape: CUT_CORNERS }),
      says: "The part on the temporary branch differs from the preview in 6 places.",
      next: "Merge anyway",
    },
    {
      name: "ready-but-thinner",
      show: during({
        _tag: "ready-to-merge",
        problems: [],
        shape: {
          ...CUT_CORNERS,
          places: [{ ...CUT_CORNERS.places[0]!, min: [0, 0, 0], max: [0.0254, 0.00254, 0.0001] }],
        },
      }),
      says: "in an area of 1 × 0.1 × < 0.01 in.",
      next: "Merge anyway",
    },
    {
      name: "ready-and-held",
      show: during({ _tag: "ready-to-merge", problems: [], placed: HELD }),
      says: "1 of the 2 new parts are held together with the part chosen for them, as a group.",
      next: "Merge 3 changes",
    },
    {
      name: "ready-and-moves-others",
      show: during({
        _tag: "ready-to-merge",
        problems: [],
        placed: {
          ...HELD,
          held: {
            count: 1,
            moved: [
              { name: "Wheel <1>", millimeters: 20, degrees: 0 },
              { name: "Arm <1>", millimeters: 0, degrees: 0.0005 },
            ],
          },
        },
      }),
      says: "This also moves Wheel <1> (20 mm), Arm <1> (< 0.001°).",
      next: "Merge 3 changes",
    },
    {
      name: "ready-with-old-problem",
      show: during({ _tag: "ready-to-merge", problems: [problem({ brokenBefore: true })] }),
      says: "Your changes caused no new errors in this Part Studio.",
      next: "Merge 3 changes",
    },
  ],
  merging: [{ show: during({ _tag: "merging" }), says: "This cannot be cancelled." }],
  "merged-unverified": [
    {
      name: "merged-unverified-answer-lost",
      show: during({ _tag: "merged-unverified", ...lost }),
      says: "Your main workspace may have more or less than what was checked.",
      next: "Check what happened",
    },
    {
      name: "merged-unverified-holds",
      show: during({ _tag: "merged-unverified", ...merge, lacksHolds: true }),
      says: "Weaver has not confirmed yet that the assembly there is the one that was checked.",
      next: "Check what happened",
    },
    {
      show: during({ _tag: "merged-unverified", ...merge }),
      says: "Weaver has not confirmed yet that every feature still rebuilds there.",
      next: "Check what happened",
    },
  ],
  merged: [
    {
      show: { ...during({ _tag: "merged", ...merge }, cleared), draft: synced },
      says: "caused no new errors in this Part Studio. Other tabs were not checked.",
    },
    {
      name: "merged-with-other-edits",
      show: during({ _tag: "merged", ...raced }),
      says: "Where you both changed the same thing, only one version was kept.",
      next: "Sync",
    },
    {
      name: "merged-over-their-edit",
      show: during({ _tag: "merged", ...raced, overwritten: ["Fillet 1", "Practice robot"] }),
      says: "this may have overwritten their changes to: Fillet 1, Practice robot.",
      next: "Sync",
    },
    {
      name: "merged-answer-lost",
      show: during({ _tag: "merged", ...lost }),
      says: "Your main workspace may have more or less than what was checked.",
      next: "Sync",
    },
    {
      name: "merged-branch-left",
      show: {
        ...during({ _tag: "merged", ...merge }),
        draft: draftOf(CHANGES.slice(0, 1), 7, MOVED),
      },
      says: "caused no new errors in this Part Studio. Other tabs were not checked.",
      next: "Delete temporary branch",
    },
    {
      name: "merged-replaced-branch-left",
      show: {
        ...during(
          { _tag: "merged", ...merge },
          { ...cleared, replacedBranchIds: [OnshapeWorkspaceId.make("7".repeat(24))] },
        ),
        draft: synced,
      },
      says: "Delete the temporary branch before you send again.",
      next: "Delete temporary branch",
    },
  ],
  "merged-broken": [
    {
      name: "merged-broken-with-other-edits",
      show: during({ _tag: "merged-broken", ...raced, problems: [problem()] }),
      says: "Where you both changed the same thing, only one version was kept.",
      next: "Sync",
    },
    {
      show: {
        ...during({ _tag: "merged-broken", ...merge, problems: [problem()] }),
        draft: synced,
      },
      says: "Merged, but Bore lead-in broke",
      next: "Ask agent",
    },
  ],
  failed: [
    {
      name: "failed-target-not-empty",
      show: failed({ _tag: "target-not-empty", featureCount: 2 }),
      says: "Your part is safe here.",
      next: "Back to draft",
    },
    {
      show: failed({ _tag: "rebuild-failed", problems: [problem()] }),
      says: "Bore lead-in does not work in Onshape",
      next: "Back to draft",
    },
    {
      name: "failed-with-consequences",
      show: failed({ _tag: "rebuild-failed", problems: CAUSES_FIRST }),
      says: "2 problems, 30 more features affected",
      next: "Ask agent",
    },
    {
      name: "failed-without-rights",
      show: refusedAtStart("create-branch", 403),
      says: "Ask its owner to let you edit it, then send again.",
      next: "Back to draft",
    },
    {
      name: "failed-refused",
      show: failed({
        _tag: "rejected",
        step: "operation",
        operationIndex: 1,
        status: 400,
        message: "The expression could not be read.",
      }),
      says: "Onshape refused a change",
      next: "Back to draft",
    },
    {
      name: "failed-unreachable",
      show: failed({
        _tag: "onshape",
        error: new OnshapeUnavailableError({ maybeSent: false }),
        during: "applying",
      }),
      says: "Could not send all changes",
      next: "Try again",
    },
    {
      name: "failed-blocked",
      show: failed({
        _tag: "onshape",
        error: new OnshapeBlockedError({ reason: "blocked" }),
        during: "applying",
      }),
      says: "Open Onshape, then try again.",
      next: "Open Onshape",
    },
    {
      name: "failed-check",
      show: failed({
        _tag: "onshape",
        error: new OnshapeUnavailableError({ maybeSent: false }),
        during: "checking",
      }),
      says: "trying again goes on from there",
      next: "Try again",
    },
    ...Object.entries(STOPPED).map(([reason, says]) => ({
      name: `failed-${reason}`,
      show: failed({ _tag: "stopped", reason: reason as keyof typeof STOPPED }),
      says,
      next: MAY_BE_OVER.includes(reason) ? "Try again" : "Back to draft",
    })),
    {
      name: "failed-holds-change-others",
      show: failed({
        _tag: "holds-change-others",
        parts: ["Motor"],
        moved: [{ name: "Wheel <1>", millimeters: 50, degrees: 0 }],
        changed: [],
        isUnreadable: false,
      }),
      says: "These would move: Wheel <1>.",
      next: "Back to draft",
    },
    {
      name: "failed-too-few-bar-moves-counted",
      show: failed({
        _tag: "stopped",
        reason: "too-few-bar-moves",
        barMoves: { needed: 60, left: 59 },
      }),
      says: "move Onshape's rollback bar 60 more times, and Onshape allows 59 for now.",
      next: "Try again",
    },
    {
      name: "failed-on-newer-main",
      show: during(
        { _tag: "failed", failure: { _tag: "rebuild-failed", problems: [problem()] } },
        { checkedAgainst: MOVED },
      ),
      says: "your changes were put on a newer version.",
      next: "Ask agent",
    },
  ],
  interrupted: [
    {
      show: during({ _tag: "interrupted", during: "applying" }),
      says: "Lost contact while sending",
      next: "Check and continue",
    },
    {
      name: "interrupted-merge",
      show: during({ _tag: "interrupted", during: "merging" }),
      says: "Lost contact while merging",
      next: "Check what happened",
    },
  ],
  discarded: [
    {
      show: during({ _tag: "discarded", mayBeInMain: false }),
      says: "3 changes",
      next: "Send to Onshape and merge",
    },
    {
      name: "discarded-maybe-merged",
      show: during({ _tag: "discarded", mayBeInMain: true }, cleared),
      says: "Some of these changes may be in your main workspace.",
      next: "Sync",
    },
  ],
};

const SCENES: ReadonlyArray<Scene & { readonly name: string; readonly card?: boolean }> = [
  {
    name: "signed-out",
    show: { session: { _tag: "signed-out" }, draft: null, batch: null },
    says: "Sign in to open a Part Studio",
    next: "Sign in to Onshape",
  },
  {
    name: "empty",
    show: { session: signedIn },
    says: "Open a part or an assembly",
    next: "Open",
  },
  { name: "importing", show: { syncing: true }, says: "Opening the link" },
  {
    name: "loading",
    show: { syncing: false, draft: draftOf([], 1) },
    phase: "loading",
    says: "Loading the model",
  },
  {
    name: "loading-last-view",
    show: {},
    phase: "still",
    says: "Loading the model. This is your last view of it.",
  },
  {
    name: "model-failed",
    show: {},
    phase: "failed",
    says: "The model could not be shown. Your draft is safe.",
    next: "Try again",
  },
  {
    name: "viewing",
    show: { syncing: false, draft: draftOf([], 1) },
    // Narrow, the time is left to the button's name.
    says: null,
    next: /^Synced .* Sync$/,
  },
  {
    name: "draft-signed-out",
    show: { draft, session: { _tag: "signed-out" } },
    says: "You are signed out of Onshape.",
    next: "Sign in to Onshape",
  },
  {
    name: "draft-unreadable-file",
    show: {
      session: signedIn,
      draft: { ...draft, workingFilesProblem: "features[2] has no name." },
    },
    says: "Fix them before you send.",
    next: "Ask agent",
  },
  {
    name: "draft-with-changes",
    show: { draft },
    says: "The model does not show your changes yet.",
    next: "Send to Onshape and merge",
  },
  ...Object.entries(BATCH_SCENES).flatMap(([state, scenes]) =>
    scenes.map((scene) => ({ name: state, card: state !== "discarded", ...scene })),
  ),
];

/** Two tests share the states, because one that goes through them all takes too long on CI. */
const HALF = Math.ceil(SCENES.length / 2);

it.each([
  ["narrow", NARROW, 0],
  ["narrow", NARROW, HALF],
  ["wide", WIDE, 0],
  ["wide", WIDE, HALF],
] as const)(
  "says what happened and what to do next, %s, %i px, from state %i",
  async (label, width, first) => {
    using _environment = installFakeEnvironment([threads[width]]);
    using _slots = fillSlots();
    using cad = installFakeCad({ session: { _tag: "signed-out" } });
    await using _app = await openPanel(width);
    const panel = page.getByRole("region", { name: /^CAD/ });
    await expect.element(panel).toBeVisible();
    expect(panel.element().getBoundingClientRect().width).toBeCloseTo(width, -1);

    // Each state only says what changes since the one before.
    for (const { show } of SCENES.slice(0, first)) await act(() => cad.set(show));
    for (const scene of SCENES.slice(first, first + HALF)) {
      const { name, show, says, next, card, phase = "live" } = scene;
      await act(() => {
        usePhase.setState({ phase });
        return cad.set(show);
      });
      // The announcement for screen readers repeats the card's title, so look in the card itself.
      const place = card && phase === "live" ? panel.getByRole("region") : panel;
      if (says === "3 changes") {
        await expect.element(panel.getByRole("button", { name: says })).toHaveTextContent("3");
      } else if (says !== null) {
        await expect.element(place.getByText(says, { exact: false }).first()).toBeVisible();
      }
      if (next !== undefined) {
        await expect
          .element(panel.getByRole("button", { name: next }).first())
          .toBeInViewport({ ratio: 1 });
      }
      expect(panel.element().scrollWidth, `${name} is wider than the panel`).toBeLessThanOrEqual(
        panel.element().clientWidth,
      );
      await panel.screenshot({ path: `__screenshots__/cad-panel/${name}-${label}.png` });
    }
    // Every state came and went, and nobody clicked.
    expect(cad.calls).toEqual([]);
  },
);

it("opens the change list from the keyboard and returns to its button", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using _cad = installFakeCad({ draft });
  await using _app = await openPanel(WIDE);
  const trigger = button("3 changes");
  await expect.element(trigger).toBeVisible();
  trigger.element().focus();
  await userEvent.keyboard("{Enter}");
  const changes = page.getByRole("list", { name: "Changes" });
  await expect.element(changes).toBeVisible();
  expect(document.activeElement?.id).toBe(trigger.element().getAttribute("aria-controls"));
  await userEvent.keyboard("{Escape}");
  await expect.element(changes).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it("sends from the part while only the old shape is loading", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft, syncing: true, readingShapeOnly: true });
  await using _app = await openPanel(WIDE);
  const send = button(/^Send to Onshape/);
  await expect.element(send).toBeEnabled();
  await act(() => cad.set({ readingShapeOnly: false }));
  await expect.element(send).toBeDisabled();
  await act(() => cad.set({ readingShapeOnly: true }));
  await send.click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([
      { method: "apply", input: { revision: draft.revision, mergesWhenClean: true } },
    ]),
  );
});

it("sends the draft on screen, with an agent's edits next to the user's", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: draftOf(CHANGES.slice(0, 1), 2) });
  await using _app = await openPanel(WIDE);
  await button("1 change").click();
  await act(() => cad.set({ draft }));

  const changes = page.getByRole("list", { name: "Changes" });
  await expect.element(changes.getByRole("listitem")).toHaveLength(3);
  await expect.element(changes).toMatchTextContent(/1\.125 in 1\.250 in/);
  await expect.element(button("3 changes")).toBeVisible();

  cad.refuse(new CadRequestError({ reason: "draft-changed" }));
  await button(/^Send to Onshape/).click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/The draft changed a moment ago/);
  expect(cad.calls).toMatchObject([{ method: "apply", input: { revision: 3 } }]);
});

it("asks for a link and offers no Sync for a part Onshape has never seen", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft });
  await using _app = await openPanel(WIDE);
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).toHaveTextContent("Send");
  await expect
    .element(button(/^Send to Onshape/))
    .not.toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  await act(() => cad.set({ draft: { ...draft, manifest: null } }));
  await expect
    .element(button(/^Send to Onshape/))
    .toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  await button("3 changes").click();
  await expect.element(page.getByRole("list", { name: "Changes" })).toBeVisible();
  await expect.element(button(/^Sync/)).not.toBeInTheDocument();
  await expect.element(page.getByRole("region", { name: "CAD", exact: true })).toBeVisible();
  expect(cad.calls).toEqual([]);
});

// A new part. It must not start unasked or before anybody can see it, go anywhere without the click, to
// another link or with edits the panel does not show, or leave a branch behind. A refusal or a lost answer
// says so and keeps the link. A batch of another part stays apart. The keyboard keeps its place.

// The app reads a draft again only for a new revision, so no two scenarios here may share one.
const newPart = (revision: number, operations = CHANGES) => {
  const { baseFeatures, ...rest } = draftOf(operations, revision);
  const workingFeatures = operations.length === 0 ? [] : baseFeatures;
  return { ...rest, manifest: null, baseFeatures: [], workingFeatures };
};
const LINK = "https://cad.onshape.com/documents/1/w/2/e/3";
const linkField = page.getByRole("textbox", { name: "Onshape Part Studio link" });
const openLinkForm = async () => {
  // A linked draft can still be on screen while the panel opens. Its Send acts immediately.
  const send = button(/^Send to Onshape/);
  await expect.element(send).toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  await send.click();
};

it("starts a part signed in or not", async () => {
  const sideChat = { ...threadWithHistory("thread-aside", 1), sideChatOf: thread.id };
  using _environment = installFakeEnvironment([thread, sideChat]);
  using _slots = fillSlots();
  using cad = installFakeCad({ session: { _tag: "signed-out" } });
  await using _app = await openPanel(WIDE);
  await expect.element(button("Sign in to Onshape")).toBeVisible();
  await expect.element(button("New part")).toBeVisible();
  await act(() => cad.set({ session: signedIn }));
  await expect.element(button("Open")).toBeVisible();
  await expect.element(button("New part")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/new-part-start.png" });
  await act(() => cad.set({ session: { _tag: "signed-out" } }));
  await expect.element(button("Sign in to Onshape")).toBeVisible();
  cad.refuse(new CadRequestError({ reason: "storage-failed" }));
  await button("New part").click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/Could not start a new part\. .*could not read or save/);
  // No revision goes along, so the server refuses if there is a part by now.
  expect(cad.calls).toEqual([{ method: "startPart", input: { threadId: thread.id } }]);

  await act(() => cad.set({ draft: newPart(11, []) }));
  usePhase.setState({ phase: "empty" });
  await expect.element(page.getByText(/Nothing built yet/)).toBeVisible();
  // S5: in the middle, and beside no tools that have nothing to work on.
  const panel = page.getByRole("region", { name: /^CAD/ }).element().getBoundingClientRect();
  const said = page
    .getByText(/Nothing built yet/)
    .element()
    .getBoundingClientRect();
  expect(Math.abs(said.y + said.height / 2 - (panel.y + panel.height / 2))).toBeLessThan(60);
  await expect.element(page.getByText("Toolbar here")).not.toBeInTheDocument();
  await expect.element(page.getByText("Nothing to list")).toBeInTheDocument();
  await expect.element(page.getByText("This part is only on this computer.")).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
  await expect.element(button("Sign in to Onshape")).not.toBeInTheDocument();
  await page.screenshot({ path: "__screenshots__/cad-panel/new-part-empty.png" });

  // It has been told already, and would only wonder about a second request.
  await act(() => noteAgent(thread.id, "running"));
  await expect.element(page.getByText(/^The agent is working\./)).toBeVisible();
  await expect.element(page.getByText(/Nothing built yet/)).not.toBeInTheDocument();
  await page.screenshot({ path: "__screenshots__/cad-panel/new-part-agent-working.png" });
  // S12: its shared sizes are in the list.
  const sizes = { elementId: OnshapeElementId.make("c".repeat(24)), name: "Sizes", variables: [] };
  await act(() => cad.set({ draft: { ...newPart(12, []), variableStudios: [sizes] } }));
  await expect.element(page.getByText("Nothing to list")).not.toBeInTheDocument();
  await act(() => cad.set({ draft: newPart(13, []) }));
  await expect.element(page.getByText("Nothing to list")).toBeInTheDocument();
  for (const other of ["user_input", "command", "queued"] as const) {
    await act(() => noteAgent(thread.id, other));
    await expect.element(page.getByText(/Nothing built yet/)).toBeVisible();
    await act(() => noteAgent(thread.id, "running"));
    await expect.element(page.getByText(/^The agent is working\./)).toBeVisible();
  }
  // A side chat at work changes nothing, until the user has to answer there.
  await act(() => noteAgent(sideChat.id, "running"));
  await expect.element(page.getByText(/^The agent is working\./)).toBeVisible();
  await act(() => noteAgent(sideChat.id, "command"));
  await expect.element(page.getByText(/Nothing built yet/)).toBeVisible();
  await act(() => noteAgent(sideChat.id, "running"));
  await expect.element(page.getByText(/^The agent is working\./)).toBeVisible();
});

const WHY_NOT_SHOWN = [
  [new CadViewerError({ reason: "unsupported" }), /3D graphics \(WebGL 2\) did not work/],
  [new CadViewerError({ reason: "invalid-model" }), /Weaver could not read its file\./],
  [new CadViewerError({ reason: "out-of-memory" }), /does not have enough free memory/],
  [new CadViewerError({ reason: "lost" }), /The 3D graphics stopped more than once\./],
  [new CadServerLostError(), /Loading it broke off several times\./],
  [new CadRequestError({ reason: "storage-failed" }), /could not read or save the local copy/],
] as const;

it("says why the model could not be shown, and shows it again on request", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ session: signedIn, draft });
  await using _app = await openPanel(WIDE);
  const note = page.getByRole("alert").filter({ hasText: "The model could not be shown." });
  for (const [error, says] of WHY_NOT_SHOWN) {
    await act(() => usePhase.setState({ phase: "failed", error }));
    await expect.element(note).toMatchTextContent(says);
    await expect.element(note).toMatchTextContent(/Your draft is safe\.$/);
  }
  await page.screenshot({ path: "__screenshots__/cad-panel/model-failed-why.png" });
  // Nobody knows what this one means, so nothing is made up.
  for (const error of [new Error("A bug."), new CadViewerError({ reason: "unexpected" })]) {
    await act(() => usePhase.setState({ error }));
    await expect
      .element(note)
      .toHaveTextContent("The model could not be shown. Your draft is safe.");
  }

  button("Try again").element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(note).not.toBeInTheDocument();
  await expect.element(page.getByRole("img", { name: "Synced plate" })).toBeVisible();
  expect(document.activeElement).not.toBe(document.body);
  expect(cad.calls).toEqual([]);
});

it("sends a new part to the link the user gives, as it is on screen then", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: newPart(13) });
  await using _app = await openPanel(WIDE);
  await openLinkForm();
  await expect.element(button(/^Send to Onshape/)).toBeDisabled();
  await linkField.fill(LINK);
  await button("Cancel").click();
  await openLinkForm();
  await linkField.fill(LINK);
  expect(cad.calls).toEqual([]);

  cad.refuse(new CadTargetNotEmptyError({ featureCount: 14 }));
  await button(/^Send to Onshape/).click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/It already has 14 features\. Nothing was sent/);
  await expect.element(linkField).toHaveValue(LINK);
  await page.screenshot({ path: "__screenshots__/cad-panel/new-part-not-empty.png" });
  expect(cad.calls).toEqual([
    { method: "setTarget", input: { threadId: thread.id, revision: 13, url: LINK } },
  ]);

  // An agent went on meanwhile. What is on screen at the click is what goes.
  await act(() => cad.set({ draft: newPart(17) }));
  cad.refuse(null);
  await linkField.fill(`${LINK}4`);
  await linkField.click();
  await userEvent.keyboard("{Enter}");
  await expect.element(linkField).not.toBeInTheDocument();
  expect(cad.calls.slice(1)).toMatchObject([
    { method: "setTarget", input: { threadId: thread.id, revision: 17, url: `${LINK}4` } },
    { method: "apply", input: { revision: 18, mergesWhenClean: true } },
  ]);
});

it("offers to sign in when a new part is sent while signed out", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: newPart(23), session: { _tag: "signed-out" } });
  await using _app = await openPanel(WIDE);
  await openLinkForm();
  const form = page.getByRole("region", { name: "Where should it go in Onshape?" });
  await expect.element(form.getByRole("button", { name: "Sign in to Onshape" })).toBeVisible();
  await expect.element(linkField).not.toBeInTheDocument();
  await act(() => cad.set({ session: signedIn }));
  await expect.element(linkField).toBeVisible();
  expect(cad.calls).toEqual([]);
});

it("takes a part to another link only after its old branch is gone", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const show = failed({ _tag: "target-not-empty", featureCount: 2 });
  using cad = installFakeCad({ ...show, draft: { ...draft, baseFeatures: [] } });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText("Your part is safe here.", { exact: false })).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/no-longer-empty.png" });
  await button("Use another link").click({ timeout: 4000 });
  await cancelWithEnter();
  await expect.element(linkField).not.toBeInTheDocument();
  expect(cad.calls).toEqual([]);

  cad.refuse(new OnshapeUnavailableError({ maybeSent: false }));
  await button("Use another link").click();
  await button("Delete branch").click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/Could not delete/);
  await expect.element(linkField).not.toBeInTheDocument();

  cad.refuse(null);
  await button("Use another link").click();
  await button("Delete branch").click();
  await expect.element(linkField).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/another-link.png" });
  await expect.element(linkField).toHaveFocus();
  await linkField.fill(`${LINK}9`);
  {
    // The link is saved, and the old batch is of another Part Studio from then on.
    using _refused = answerRpc(CAD_WS_METHODS.apply, () =>
      Effect.fail(new OnshapeUnavailableError({ maybeSent: false })),
    );
    await button(/^Send to Onshape/).click();
    await expect.element(page.getByRole("alert")).toMatchTextContent(/could not reach Onshape/);
    await expect.element(linkField).toHaveValue(`${LINK}9`);
    await expect.element(button(/^Send to Onshape/)).toHaveAttribute("type", "submit");
  }
  await button(/^Send to Onshape/).click();
  await expect.element(linkField).not.toBeInTheDocument();
  expect(cad.calls.map(({ method }) => method)).toEqual([
    "discard",
    "discard",
    "setTarget",
    "setTarget",
    "apply",
  ]);
});

it("sends nothing that the panel does not show yet", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: newPart(33) });
  await using _app = await openPanel(WIDE);
  await openLinkForm();
  await linkField.fill(LINK);
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  {
    using _slow = answerRpc(CAD_WS_METHODS.readDraft, () => Effect.never);
    await act(() => cad.set({ draft: newPart(34) }));
    await expect.element(button(/^Send to Onshape/)).toBeDisabled();
    await linkField.click();
    await userEvent.keyboard("{Enter}");
  }
  await act(() => cad.set({ draft: newPart(35) }));
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  expect(cad.calls).toEqual([]);
});

it("asks for the link when the discard is known, however its answer goes", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const show = {
    ...failed({ _tag: "target-not-empty", featureCount: 2 }),
    // Only a part of which nothing is merged can fail like this.
    draft: { ...draft, revision: 43, baseFeatures: [] },
  };
  using cad = installFakeCad(show);
  await using _app = await openPanel(WIDE);
  {
    // Onshape refused to delete the branch. The server answers with the batch that says so.
    const kept = batchOf({
      _tag: "failed",
      failure: {
        _tag: "rejected",
        step: "discard",
        operationIndex: null,
        status: 403,
        message: null,
      },
    });
    using _kept = answerRpc(CAD_WS_METHODS.discard, () =>
      Effect.promise(() => cad.set({ batch: kept })).pipe(Effect.as(kept)),
    );
    await button("Use another link").click();
    await button("Delete branch").click();
    await expect.element(button("Use another link")).not.toBeInTheDocument();
    await expect.element(linkField).not.toBeInTheDocument();
  }
  // By now the user only wants the branch gone.
  await button("Try again").click();
  await button("Delete branch").click();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect.element(linkField).not.toBeInTheDocument();

  // A wish whose answer got lost ends when the user goes back to the draft instead.
  await act(() => cad.set(show));
  {
    using _lost = answerRpc(CAD_WS_METHODS.discard, () => Effect.never);
    await button("Use another link").click();
    await button("Delete branch").click();
    await expect.element(button("Back to draft")).toBeDisabled();
    const before = connections();
    await act(() => socket.drop());
    await expect.element(button("Back to draft")).toBeEnabled();
    // Without the next connection the panel would only say that it cannot delete the branch now.
    await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(before);
  }
  await button("Back to draft").click();
  await button("Delete branch").click();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect.element(linkField).not.toBeInTheDocument();

  await act(() => cad.set(show));
  cad.loseAnswers(true);
  await button("Use another link").click();
  await button("Delete branch").click();
  await expect.element(linkField).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).toHaveAttribute("type", "submit");
  await act(() => socket.drop());
  await expect.element(linkField).toBeVisible();
});

it("blames the connection only when Onshape gave no answer", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using _cad = installFakeCad({ draft: newPart(53) });
  await using _app = await openPanel(WIDE);
  await openLinkForm();
  await linkField.fill(LINK);
  for (const [answer, text] of [
    [
      { answer: "unreadable" },
      /cannot read yet\. This is not your connection, and your draft stays as it is\./,
    ],
    [{ answer: "failed" }, /answered with an error\. This is not your connection/],
    [{}, /could not reach Onshape\. Check your connection/],
  ] as const) {
    using _refused = answerRpc(CAD_WS_METHODS.apply, () =>
      Effect.fail(new OnshapeUnavailableError({ maybeSent: false, ...answer })),
    );
    await button(/^Send to Onshape/).click();
    await expect.element(page.getByRole("alert")).toMatchTextContent(text);
  }
});

it("sends to the link in the field and to no other", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: newPart(53) });
  await using _app = await openPanel(WIDE);
  await openLinkForm();
  await linkField.fill(LINK);
  {
    using _refused = answerRpc(CAD_WS_METHODS.apply, () =>
      Effect.fail(new OnshapeUnavailableError({ maybeSent: false })),
    );
    await button(/^Send to Onshape/).click();
    await expect.element(page.getByRole("alert")).toMatchTextContent(/could not reach Onshape/);
  }
  // The link is saved by now, so the part could be sent like any other.
  const linked = { ...draftOf(CHANGES, 54), baseFeatures: [] };
  await act(() => cad.set({ draft: linked }));
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  await expect.element(button(/^Send to Onshape/)).toHaveAttribute("type", "submit");
  // Cancelling keeps the saved link, and the way to another one stays.
  await button("Cancel").click();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await button("3 changes").click();
  await button("Use another link").click();
  await expect.element(button(/^Send to Onshape/)).toHaveAttribute("type", "submit");
  await linkField.fill(`${LINK}5`);

  cad.loseAnswers(true);
  await button(/^Send to Onshape/).click();
  await vi.waitFor(() => expect(cad.calls).toHaveLength(2));
  await act(() => socket.drop());
  await expect.element(page.getByRole("alert")).toMatchTextContent(/The connection was lost/);
  await expect.element(linkField).toHaveValue(`${LINK}5`);
  expect(cad.calls).toMatchObject([
    { method: "setTarget", input: { revision: 53, url: LINK } },
    { method: "setTarget", input: { revision: 54, url: `${LINK}5` } },
  ]);
  // It did arrive, and the form makes way for it.
  const { plan } = batchOf({ _tag: "checking" });
  const sent = { plan: { ...plan, draftRevision: 56 } };
  await act(() => cad.set({ batch: batchOf({ _tag: "applying", appliedOperations: 1 }, sent) }));
  await expect.element(page.getByRole("region", { name: "Checking in Onshape" })).toBeVisible();
  await expect.element(linkField).not.toBeInTheDocument();
  await act(() => cad.set({ batch: batchOf({ _tag: "discarded", mayBeInMain: false }, cleared) }));
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect.element(linkField).not.toBeInTheDocument();
});

it("keeps the keyboard's place when the form for the link opens and closes", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: newPart(63) });
  await using _app = await openPanel(WIDE);
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect
    .element(button(/^Send to Onshape/))
    .toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  await expect.element(button(/^Send to Onshape/)).not.toHaveFocus();
  button(/^Send to Onshape/)
    .element()
    .focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(linkField).toHaveFocus();
  button("Cancel").element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button(/^Send to Onshape/)).toHaveFocus();
  await expect.element(page.getByText(/^Send to Onshape\s+Signed in as Test user$/)).toBeVisible();
  await expect
    .element(button(/^Send to Onshape/))
    .toHaveAccessibleDescription(/Choose an empty Part Studio first/);
  expect(cad.calls).toEqual([]);
});

it("speaks of missing rights only where they are the likely reason", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(refusedAtStart("create-branch", 400));
  await using _app = await openPanel(WIDE);
  const rights = page.getByText(/Maybe you can only view the document that your changes go to/);
  await expect.element(page.getByText(/\(code 400\)/)).toBeVisible();
  await expect.element(rights).not.toBeInTheDocument();
  await act(() => cad.set(refusedAtStart("check", 403)));
  await expect.element(page.getByText(/\(code 403\)/)).toBeVisible();
  await expect.element(rights).not.toBeInTheDocument();
  await act(() => cad.set(refusedAtStart("create-branch", 403)));
  await expect.element(rights).toBeVisible();
});

it("knows the part's own batch, whatever news of it comes first", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: newPart(73) });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();
  const { plan } = batchOf({ _tag: "checking" });
  const batch = batchOf({ _tag: "checking" }, { plan: { ...plan, draftRevision: 74 } });
  const isOwn = async () => {
    await expect.element(page.getByText("Draft open")).toBeInTheDocument();
    await expect.element(page.getByText(/are for another Part Studio/)).not.toBeInTheDocument();
  };
  // Before the panel knows of the link, then while the draft is read again.
  await act(() => cad.set({ batch }));
  await isOwn();
  using _slow = answerRpc(CAD_WS_METHODS.readDraft, () => Effect.never);
  await act(() => cad.set({ draft: { ...draftOf(CHANGES, 74), baseFeatures: [] } }));
  await expect.element(page.getByRole("region", { name: "CAD: Gearbox plate" })).toBeVisible();
  await isOwn();
});

it("says that a new part is merged when its copy moved on under the send", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  // Another tab was synced after the send. The draft knows nothing of the merge, and must not look unsent.
  using cad = installFakeCad({
    draft: { ...draftOf(CHANGES, 103, MOVED), baseFeatures: [] },
    // An id of its own, because the panel remembers which batch the user has put away.
    batch: batchOf(
      { _tag: "merged", ...merge },
      { ...cleared, batchId: CadBatchId.make("batch-past-a-sync") },
    ),
  });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByRole("region", { name: "Merged" })).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
  await expect.element(button("Done")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("region", { name: "Merged" }), { timeout: 9000 })
    .not.toBeInTheDocument();
  // Put away, it can still be asked for another place, and the server says why there is none.
  await button("3 changes").click();
  await button("Use another link").click();
  await linkField.fill(LINK);
  cad.refuse(new CadRequestError({ reason: "already-in-onshape" }));
  await button(/^Send to Onshape/).click();
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/already belongs to a Part Studio/);
});

it("closes the form for the link when another window has sent and merged the part", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: { ...draftOf(CHANGES, 113), baseFeatures: [] } });
  await using _app = await openPanel(WIDE);
  await button("3 changes").click();
  await button("Use another link").click();
  await expect.element(linkField).toBeVisible();
  // The news comes all at once, as after a lost connection.
  const batchId = CadBatchId.make("batch-of-another-window");
  await act(() =>
    cad.set({
      draft: draftOf([], 114, MOVED),
      batch: batchOf({ _tag: "merged", ...merge }, { ...cleared, batchId }),
    }),
  );
  await expect.element(page.getByRole("region", { name: "Merged" })).toBeVisible();
  await expect.element(linkField).not.toBeInTheDocument();
});

it("keeps the typed link while a batch of another part is discarded", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using _cad = installFakeCad({
    draft: newPart(83),
    batch: batchOf({ _tag: "ready-to-merge", problems: [] }),
  });
  await using _app = await openPanel(WIDE);
  await openLinkForm();
  await linkField.fill(LINK);
  await button("Discard").click();
  await button("Delete branch").click();
  await expect.element(button("Discard")).not.toBeInTheDocument();
  await expect.element(linkField).toHaveValue(LINK);
});

it("lets the user put away a merge into another workspace of the same document", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const { manifest } = draft;
  const workspaceId = OnshapeWorkspaceId.make("7".repeat(24));
  const elsewhere = { ...manifest!, source: { ...manifest!.source, workspaceId } };
  using _cad = installFakeCad({
    draft: { ...draft, revision: 93, manifest: elsewhere },
    batch: batchOf({ _tag: "merged", ...merge }, cleared),
  });
  await using _app = await openPanel(WIDE);
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await expect.element(button("Done")).not.toBeInTheDocument();
});

it("does not doubt the draft only because it is still being read", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const problems = [problem()];
  using _cad = installFakeCad(failed({ _tag: "rebuild-failed", problems }));
  using _slow = answerRpc(CAD_WS_METHODS.readDraft, () => Effect.never);
  await using _app = await openPanel(WIDE);
  await button("Back to draft").click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent(/Your draft keeps its changes/);
  await expect.element(dialog).not.toMatchTextContent(/the only copy/);
});

it("does not take an unfinished batch of another part for this one's", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ ...during({ _tag: "ready-to-merge", problems: [] }) });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByRole("img", { name: "Plate from the branch" })).toBeVisible();
  await act(() => cad.set({ draft: newPart(24) }));
  await expect.element(page.getByText(/are for another Part Studio/)).toBeVisible();
  await expect.element(page.getByRole("img", { name: "Synced plate" })).toBeVisible();
  await expect.element(page.getByRole("group", { name: "Model to show" })).not.toBeInTheDocument();
  await expect.element(page.getByText(/your next sync/)).not.toBeInTheDocument();
  await expect.element(page.getByText(/cannot be merged from here/)).toBeVisible();
  await expect.element(button("Merge 3 changes")).not.toBeInTheDocument();
  await button("Discard").click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent(/may have the only copy of these changes/);
  await expect.element(dialog).not.toMatchTextContent(/Your draft keeps/);
  await cancelWithEnter();
  await act(() => cad.set({ batch: batchOf({ _tag: "merging" }) }));
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();
  await act(() => cad.set({ draft }));
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();

  // Every workspace of a document has the same element ids.
  const { manifest } = draft;
  const workspaceId = OnshapeWorkspaceId.make("7".repeat(24));
  const source = { ...manifest!.source, workspaceId };
  const problems = [problem()];
  await act(() =>
    cad.set({
      draft: { ...draft, revision: 25, manifest: { ...manifest!, source } },
      batch: batchOf({ _tag: "failed", failure: { _tag: "rebuild-failed", problems } }),
    }),
  );
  await expect.element(page.getByText(/are for another Part Studio/)).toBeVisible();
  await expect.element(button("Discard")).toBeVisible();
  // The agent of this chat cannot fix a part that is not open.
  await expect.element(button("Ask agent")).not.toBeInTheDocument();
  await expect.element(page.getByText("Toolbar here")).toBeInTheDocument();
  expect(cad.calls).toEqual([]);
});

it.each([true, false])("Continue preserves the interrupted send choice (%s)", async (send) => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const batch = batchOf({ _tag: "interrupted", during: "applying" }, send ? { agreed: {} } : {});
  using cad = installFakeCad({ draft, batch });
  await using _app = await openPanel(WIDE);
  await button(send ? "Continue and merge if clean" : "Check and continue").click();
  await vi.waitFor(() => expect(cad.calls).toHaveLength(1));
  expect(cad.calls[0]).toMatchObject({
    method: "apply",
    input: { revision: batch.plan.draftRevision },
  });
  expect(cad.calls[0]!.input).not.toHaveProperty("mergesWhenClean");
  if (send) expect(cad.calls[0]!.input).toMatchObject({ resumeSend: batch.batchId });
  else expect(cad.calls[0]!.input).not.toHaveProperty("resumeSend");
});

it("keeps the only notice of a skipped name after cleanup", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using _cad = installFakeCad({
    draft: synced,
    batch: batchOf(
      { _tag: "merged", ...merge },
      {
        ...cleared,
        batchId: CadBatchId.make("skipped-look"),
        agreed: { missingLooks: ["Bearing"] },
      },
    ),
  });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText("Skipped names or colors for Bearing.")).toBeVisible();
  await button("Done").click();
  await expect
    .element(page.getByText("Skipped names or colors for Bearing."))
    .not.toBeInTheDocument();
});

it("lists every added feature on the checked branch before merging", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const operations = Array.from({ length: 33 }, (_, n) => ({
    _tag: "add-feature" as const,
    feature: feature(`rib-${n}`, "extrude", `Rib ${n + 1}`),
    afterFeatureId: null,
  }));
  const batch = batchOf({ _tag: "ready-to-merge", problems: [] });
  using cad = installFakeCad({
    draft: draftOf(operations, 3),
    batch: { ...batch, plan: { ...batch.plan, operations } },
  });
  await using _app = await openPanel(WIDE);
  const ready = page.getByRole("region", { name: "Ready to merge" });
  await ready.getByText("Changes", { exact: true }).click();
  const changes = ready.getByRole("list", { name: "Changes" });
  await expect.element(changes.getByText("Rib 1", { exact: true })).toBeInViewport();
  expect(changes.getByRole("listitem").elements()).toHaveLength(33);
  await expect.element(changes.getByText("33", { exact: true })).toBeInViewport();
  await ready.screenshot({ path: "__screenshots__/cad-panel/merge-additions.png" });
  changes.element().focus();
  await userEvent.keyboard("{End}");
  await expect.element(changes.getByText("Rib 33")).toBeInViewport();
  await expect.element(changes.getByText("Added", { exact: false })).toBeInViewport();
  await userEvent.keyboard("{Escape}");
  expect(cad.calls).toEqual([]);
});

it("merges in one click and still confirms a discard", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }));
  await using _app = await openPanel(WIDE);
  const merge = page
    .getByRole("region", { name: "Ready to merge" })
    .getByRole("button", { name: "Merge 3 changes" });

  await expect.element(merge).toBeVisible();
  const dialog = page.getByRole("alertdialog");
  const ready = page.getByRole("region", { name: "Ready to merge" });
  await ready.getByText("Changes", { exact: true }).click();
  await expect.element(ready).toMatchTextContent(/Hole 4/);
  await ready.screenshot({ path: "__screenshots__/cad-panel/merge-review.png" });
  await button("Discard").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(cad.calls).toEqual([]);

  merge.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  const { batchId } = batchOf({ _tag: "merging" });
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([
      { method: "merge", input: { batchId, checkedBranch: BRANCH_CHECKED } },
    ]),
  );
  await button("Discard").click();
  await button("Delete branch").click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([
      { method: "merge" },
      {
        method: "discard",
        input: { batchId, seen: { state: "ready-to-merge", checkedBranch: BRANCH_CHECKED } },
      },
    ]),
  );

  await act(() => cad.set({ batch: batchOf({ _tag: "merging" }) }));
  await expect
    .element(page.getByRole("status").filter({ hasText: "Merging into your main workspace" }))
    .toBeInTheDocument();
  const panel = page.getByRole("region", { name: /^CAD/ }).element();
  await vi.waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
});

it("marks where Onshape built something else, and asks before that is merged", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const ready = (shape: CadShapeCheck) => during({ _tag: "ready-to-merge", problems: [], shape });
  using cad = installFakeCad(ready(CUT_CORNERS));
  await using _app = await openPanel(WIDE);
  await expect
    .element(page.getByRole("region", { name: "Ready to merge" }))
    .not.toBeInTheDocument();
  const card = page.getByRole("region", { name: "Onshape's shape is different" });
  await expect
    .element(card)
    .toMatchTextContent(
      /less material around \(4\.72; 1\.74; 0\.12\) in, in an area of 1\.14 × 1\.13 × 0\.24 in\. Orange shows where\./,
    );
  await expect.element(card.getByText("Onshape has 2 parts, and the preview has 1.")).toBeVisible();
  await card.screenshot({ path: "__screenshots__/cad-panel/another-shape.png" });
  expect(focus).toMatchObject({
    clear: "all",
    marked: ["JHD", "JHH"],
    // Nothing of Onshape's own is there to mark, so its place gets a frame.
    boxes: [{ min: [0.01, 0.01, 0.006] }],
  });

  await expect.element(card).toMatchTextContent(/differs from your preview/);
  await act(() => cad.set(ready({ _tag: "same" })));
  await vi.waitFor(() => expect(focus).toBeNull());
  await expect.element(page.getByRole("region", { name: "Ready to merge" })).toBeVisible();
  expect(cad.calls).toEqual([]);
  await act(() => cad.set(ready(CUT_CORNERS)));
  await card.getByRole("button", { name: "Merge anyway" }).click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(cad.calls).toMatchObject([{ method: "merge" }]));
});

it("names its tab after the Part Studio once there is one", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad();
  await using _app = await openPanel(WIDE);

  await expect.element(button("CAD")).toBeVisible();
  await act(() => cad.set({ draft }));
  await expect.element(button("Gearbox plate")).toBeVisible();
  await expect.element(button("CAD")).not.toBeInTheDocument();
});

it("shows which version of the model it is, and compares them", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText("The model does not show your changes yet.")).toBeVisible();
  await expect.element(page.getByRole("img", { name: "Synced plate" })).toBeVisible();

  await act(() => cad.set(during({ _tag: "ready-to-merge", problems: [] })));
  await expect.element(page.getByRole("img", { name: "Plate from the branch" })).toBeVisible();
  await expect.element(page.getByText("Onshape · Temporary branch")).toBeVisible();
  await button("Synced").click();
  await expect.element(page.getByRole("img", { name: "Synced plate" })).toBeVisible();
  await expect.element(page.getByText("Onshape · Temporary branch")).not.toBeInTheDocument();
});

it("keeps the branch's shape after the merge until main's is here", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }));
  await using _app = await openPanel(WIDE);
  const branch = page.getByRole("img", { name: "Plate from the branch" });
  await expect.element(branch).toBeVisible();
  const unread = { _tag: "merged-unverified", ...merge } as const;
  const good = { _tag: "merged", ...merge } as const;
  for (const step of [
    during({ _tag: "merging" }),
    during(unread, { finishing: "checking", hasBranchShape: true }),
    during({ _tag: "merged", ...raced }, { finishing: "updating", hasBranchShape: true }),
  ]) {
    await act(() => cad.set(step));
    await expect.element(branch).toBeVisible();
    await expect.element(page.getByText("Onshape · Temporary branch")).toBeVisible();
  }
  // Cleanup can reach the panel before the copy does. The same checked revision stays on screen.
  for (const step of [
    during(good, { finishing: "updating", hasBranchShape: true, checkedModelId: "plate" }),
    during(good, cleared),
  ]) {
    await act(() => cad.set(step));
    await expect.element(branch).toBeVisible();
    await expect.element(page.getByText("Onshape Main", { exact: true })).toBeVisible();
  }
  // Main's is here, while the assembly is still being read again.
  await act(() => cad.set({ draft: synced }));
  await expect.element(page.getByRole("img", { name: "Synced plate" })).toBeVisible();
  await expect.element(page.getByText("Onshape · Temporary branch")).not.toBeInTheDocument();

  // Nobody brings it any more, the server has let go of it, or main broke and is not what the branch had.
  const broken = { _tag: "merged-broken", ...merge, problems: [problem({})] } as const;
  for (const step of [
    during(good, { hasBranchShape: true }),
    during(good, { finishing: "updating" }),
    during(broken, { finishing: "updating", hasBranchShape: true }),
  ]) {
    await act(() => cad.set(step));
    await expect.element(page.getByRole("img", { name: "Synced plate" })).toBeVisible();
    await expect.element(page.getByText("Onshape · Temporary branch")).not.toBeInTheDocument();
  }
});

it("keeps the model on screen while a send merges without the branch's shape", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "checking" }));
  await using _app = await openPanel(WIDE);
  const model = page.getByRole("img", { name: "Synced plate" });
  await expect.element(model).toBeVisible();
  const isUnseen = { isUnseen: true };
  const good = { _tag: "merged", ...merge } as const;
  for (const step of [
    during({ _tag: "ready-to-merge", problems: [] }, isUnseen),
    during({ _tag: "merging" }, isUnseen),
    during(good, { ...isUnseen, finishing: "updating" }),
  ]) {
    renders.length = 0;
    await act(() => cad.set(step));
    await expect.element(model).toBeVisible();
    expect(renders).not.toContain("batch");
  }
});

// A click with edits must not discard them or ask in advance. A conflict must show both
// answers, leave Cancel safe, and never apply the choice to a later draft or main.
it("syncs with edits in one click and asks only about conflicting values", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: draftOf(CHANGES.slice(0, 1), 2) });
  await using _app = await openPanel(WIDE);
  await button("1 change").click();
  await button(/Sync$/).click();
  const request = { threadId: thread.id, keep: { revision: 2 } };
  await vi.waitFor(() => expect(cad.calls[0]?.input).toEqual(request));
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).not.toBeInTheDocument();
  cad.refuse(
    new CadRequestError({
      reason: "draft-has-edits",
      syncConflict: {
        microversionId: MOVED,
        conflicts: [
          {
            _tag: "same-field",
            featureId: OnshapeFeatureId.make("bore"),
            name: "Bore",
            field: "depth",
            local: { expression: "#width / 2" },
            main: { expression: "10 mm" },
          },
          {
            _tag: "same-field",
            featureId: OnshapeFeatureId.make("bore"),
            name: "Bore",
            field: "endType",
            local: { value: "BLIND" },
            main: { value: "THROUGH_ALL" },
          },
          {
            _tag: "same-field",
            featureId: OnshapeFeatureId.make("bore"),
            name: "Bore",
            field: "suppressed",
            main: true,
          },
          { _tag: "variable-value", table: "Sizes", name: "width", local: "12 mm", main: "14 mm" },
        ],
      },
    }),
  );
  await button(/Sync$/).click();
  await expect
    .element(dialog)
    .toMatchTextContent(/Bore.*depth.*#width \/ 2.*10 mm.*#width.*12 mm.*14 mm/);
  await expect.element(dialog).toMatchTextContent(/BLIND.*THROUGH_ALL.*Not set/);
  await cancelWithEnter();
  expect(cad.calls).toHaveLength(2);
  await button(/Sync$/).click();
  await expect.element(dialog).toBeVisible();
  await act(() => cad.set({ draft }));
  // An incompatible undo state must not turn Keep mine into a request to drop all edits.
  cad.refuse(new CadRequestError({ reason: "draft-has-edits", syncHistoryAt: MOVED }));
  await button("Keep mine").click();
  await vi.waitFor(() =>
    expect(cad.calls.at(-1)?.input).toEqual({
      threadId: thread.id,
      keep: { revision: 2, resolution: { microversionId: MOVED, use: "local" } },
    }),
  );
  await expect.element(dialog).toMatchTextContent(/Drop your earlier versions and sync/);
  cad.refuse(null);
  await button("Start over and sync").click();
  await vi.waitFor(() =>
    expect(cad.calls.at(-1)?.input).toEqual({
      threadId: thread.id,
      keep: {
        revision: 2,
        resolution: { microversionId: MOVED, use: "local" },
        restartHistoryAt: MOVED,
      },
    }),
  );
});

it("does not offer merged changes again before the local copy has caught up", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "merged", ...merge }));
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText(/Your local copy is from before the merge/)).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
  // Someone may have restored Onshape since, and then the draft is the last copy of these changes.
  await button("Sync").click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(/If someone has restored or changed it since/);
  expect(cad.calls).toEqual([]);
  await button("Replace draft and sync").click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([{ method: "sync", input: { discardRevision: 3 } }]),
  );
  await act(() =>
    cad.set({ draft: synced, batch: batchOf({ _tag: "merged", ...merge }, cleared) }),
  );
  await expect.element(button("Done")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("region", { name: "Merged" }), { timeout: 9000 })
    .not.toBeInTheDocument();

  // The server still has the batch, and going away and coming back must not bring its card back.
  await act(() => useRightPanelStore.getState().open(CAD_THREAD, "files"));
  await act(() => useRightPanelStore.getState().open(CAD_THREAD, "cad"));
  await expect.element(button(/Sync$/)).toBeVisible();
  await expect.element(page.getByRole("region", { name: "Merged" })).not.toBeInTheDocument();
});

it("asks before a sync drops what was undone, once the server says that it would", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: draftOf([], 123) });
  await using _app = await openPanel(WIDE);
  cad.refuse(new CadRequestError({ reason: "draft-has-edits" }));
  await button(/Sync$/).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent(/Drop your earlier versions and sync\?/);
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await cancelWithEnter();
  await button(/Sync$/).click();
  cad.refuse(null);
  await button("Start over and sync").click();
  await vi.waitFor(() =>
    expect(cad.calls.map(({ input }) => input)).toEqual([
      { threadId: thread.id, keep: { revision: 123 } },
      { threadId: thread.id, keep: { revision: 123 } },
      { threadId: thread.id, discardRevision: 123 },
    ]),
  );
});

it("still asks before a sync when an agent edits the draft at that moment", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: draftOf([], 143) });
  const refused = Deferred.makeUnsafe<never, CadRequestError>();
  using _refused = answerRpc(CAD_WS_METHODS.sync, () => Deferred.await(refused));
  await using _app = await openPanel(WIDE);
  await button(/Sync$/).click();
  // The button moves into the closed list of changes, and is gone when the answer comes.
  await act(() => cad.set({ draft: draftOf(CHANGES, 144) }));
  await expect.element(button("3 changes")).toBeVisible();
  const wouldDrop = new CadRequestError({ reason: "draft-has-edits" });
  await act(() => Deferred.doneUnsafe(refused, Effect.fail(wouldDrop)));
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
});

it("does not say that a branch has changes which were never sent", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const show = failed({ _tag: "target-not-empty", featureCount: 1 });
  using cad = installFakeCad({ ...show, draft: newPart(133) });
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText(/are for another Part Studio/)).toBeVisible();
  await expect.element(page.getByText(/has them until you discard it/)).not.toBeInTheDocument();
  await act(() => cad.set({ batch: batchOf({ _tag: "ready-to-merge", problems: [] }) }));
  await expect.element(page.getByText(/has them until you discard it/)).toBeVisible();
});

// Failures: an empty Part Studio looks like one whose model is late; one with features is called empty.
it("says that a Part Studio is empty, and what to do", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const nothing = { baseFeatures: [], workingFeatures: [] };
  using cad = installFakeCad({ draft: { ...draftOf([], 1), ...nothing } });
  usePhase.setState({ phase: "empty" });
  await using _app = await openPanel(WIDE);
  const isEmpty = page.getByText("This Part Studio is empty. Tell the agent what to make.");
  await expect.element(isEmpty).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/empty-part-studio.png" });
  // One whose features make no solid, and one whose features are only deleted here.
  for (const fields of [{}, { workingFeatures: [] }]) {
    await act(() => cad.set({ draft: { ...draftOf([], 2), ...nothing } }));
    await expect.element(isEmpty).toBeVisible();
    await act(() => cad.set({ draft: { ...draftOf([], 3), ...fields } }));
    await expect.element(page.getByText("There is no model to show yet.")).toBeVisible();
    await expect.element(isEmpty).not.toBeInTheDocument();
  }
});

it("asks before a sync drops what changed in the draft since the merge", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({
    ...during({ _tag: "merged", ...merge }),
    draft: draftOf(CHANGES, 5),
  });
  await using _app = await openPanel(WIDE);
  await expect
    .element(
      page.getByText("Your draft has newer changes that are not in Onshape. Syncing drops them."),
    )
    .toBeVisible();
  await button("Sync").click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(/Drop your newer changes and sync/);
  expect(cad.calls).toEqual([]);
  await button("Drop changes and sync").click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([{ method: "sync", input: { discardRevision: 5 } }]),
  );
});

it("queues exactly the revision shown after undo, even with no changes from old main", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const batch = batchOf({ _tag: "checking" }, { agreed: {} });
  using cad = installFakeCad({ session: signedIn, draft, batch });
  await using _app = await openPanel(WIDE);
  await expect.element(button("Send to Onshape and merge")).not.toBeInTheDocument();
  await act(() => cad.set({ draft: draftOf([], 4) }));
  await button("Send to Onshape and merge").click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([
      {
        method: "apply",
        input: { revision: 4, queueAfter: batch.batchId, mergesWhenClean: true },
      },
    ]),
  );
  await act(() => cad.set({ batch: { ...batch, queuedRevision: 4 }, draft: draftOf(CHANGES, 5) }));
  await expect.element(page.getByText("Next send queued")).toBeVisible();
  await expect.element(button("Send to Onshape and merge")).not.toBeInTheDocument();
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();
});

it("keeps the draft open through merge, interruption and refresh", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }));
  await using _app = await openPanel(WIDE);
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();
  for (const state of [
    { _tag: "merging" },
    { _tag: "interrupted", during: "merging" },
    { _tag: "merged", ...merge },
  ] as const) {
    await act(() => cad.set({ batch: batchOf({ _tag: "ready-to-merge", problems: [] }) }));
    await expect.element(page.getByText("Draft open")).toBeInTheDocument();
    await act(() => cad.set({ batch: batchOf(state) }));
    await expect.element(page.getByText("Draft open")).toBeInTheDocument();
  }
  await act(() => cad.set({ draft: synced }));
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();
  await expect
    .element(page.getByText("Delete the temporary branch before you send again."))
    .toBeVisible();
});

it("O8 says where the document is as somebody else left it right before the merge", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "merged", ...raced }));
  await using _app = await openPanel(WIDE);
  const where = page.getByText(
    /open Versions and history in Onshape\. The entry right before your merge .* before the first one\./,
  );
  await expect.element(where).toBeVisible();
  const { documentId, workspaceId, elementId } = draft.manifest!.source;
  await expect
    .element(page.getByRole("link", { name: "Open in Onshape" }))
    .toHaveAttribute(
      "href",
      `https://cad.onshape.com/documents/${documentId}/w/${workspaceId}/e/${elementId}`,
    );
  // Nobody is known to have saved.
  for (const state of [lost, { ...merge, unchecked: true }, merge]) {
    await act(() => cad.set(during({ _tag: "merged", ...state })));
    await expect.element(where).not.toBeInTheDocument();
  }
});

it("asks before a sync drops a version that another save may have replaced", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "merged", ...raced }));
  await using _app = await openPanel(WIDE);
  await button("Sync").click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(/their version may have replaced yours/);
  await cancelWithEnter();
  expect(cad.calls).toEqual([]);
});

it("keeps saying that main may hold an earlier merge, in every state until it is settled", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const unsettled = { mayBeInMain: true } as const;
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }, unsettled));
  await using _app = await openPanel(WIDE);
  const warning = /could not confirm what became of an earlier merge/;
  // The first one is the announcement for screen readers.
  const shown = page.getByText(warning).last();
  const states: ReadonlyArray<CadBatchState> = [
    { _tag: "applying", appliedOperations: 1 },
    { _tag: "checking" },
    { _tag: "conflicted", conflicts: [] },
    { _tag: "failed", failure: { _tag: "rebuild-failed", problems: [problem()] } },
    { _tag: "failed", failure: { _tag: "stopped", reason: "branch-changed" } },
    { _tag: "interrupted", during: "applying" },
    { _tag: "ready-to-merge", problems: [] },
  ];
  for (const state of states) {
    await act(() => cad.set({ batch: batchOf(state, unsettled) }));
    await expect.element(shown).toBeVisible();
  }
  await page.getByRole("region", { name: "Ready to merge" }).screenshot({
    path: "__screenshots__/cad-panel/ready-maybe-in-main.png",
  });
  await expect
    .element(page.getByRole("status").filter({ hasText: /^Ready to merge\. Weaver could not/ }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("region", { name: "Ready to merge" }))
    .toMatchTextContent(warning);

  await act(() => cad.set({ batch: batchOf({ _tag: "ready-to-merge", problems: [] }) }));
  await expect.element(shown).not.toBeInTheDocument();
  // A discarded batch has its own words for it.
  await act(() =>
    cad.set({
      batch: batchOf({ _tag: "discarded", mayBeInMain: true }, { ...cleared, ...unsettled }),
    }),
  );
  await expect
    .element(page.getByRole("region", { name: "Discarded, but check Onshape" }))
    .toBeVisible();
  await expect.element(shown).not.toBeInTheDocument();
  expect(cad.calls).toEqual([]);
});

it("says what to fix first, and keeps what broke because of it together", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(failed({ _tag: "rebuild-failed", problems: CAUSES_FIRST }));
  await using _app = await openPanel(WIDE);
  const list = page.getByRole("list", { name: "Features with problems" });
  const top = () =>
    [...list.element().children].map((item) => item.querySelector("span")?.textContent);
  await expect.element(list).toBeVisible();
  expect(top()).toEqual(["Roller", "Shaft key", "Slot", "Old sketch"]);
  await expect.element(list).toMatchTextContent(/Slot Only a warning\. This slot is thin\./);
  await expect.element(list).toMatchTextContent(/Roller The sketch is not closed\./);
  await expect.element(page.getByText("Bolt 28")).not.toBeVisible();
  await page.getByText("29 more broke because of it: Roller").click();
  await expect.element(page.getByText("Bolt 28")).toBeVisible();
  await expect.element(list).toMatchTextContent(/Bolt 28 Not sent, because it needs "Roller"\./);
  await page.getByText("1 more broke because of it: Shaft key").click();
  await expect.element(page.getByText("FNoName")).toBeVisible();

  // The agent gets the causes, not a list of 32 names to start anywhere in.
  await button("Ask agent").click();
  await expect
    .element(page.getByTestId("composer-editor"))
    .toMatchTextContent(
      /after the draft's changes: Roller, Shaft key\..*broke because of them: 30\./,
    );

  // One cause can take many with it, also in main after a merge.
  const roller = CAUSES_FIRST.filter(
    ({ featureId, causedBy }) => featureId === "roller" || causedBy === "roller",
  );
  await act(() => cad.set(failed({ _tag: "rebuild-failed", problems: roller })));
  await expect
    .element(
      page.getByRole("region", {
        name: "Roller does not work in Onshape, 29 more features affected",
      }),
    )
    .toBeVisible();
  await act(() =>
    cad.set({
      ...during({ _tag: "merged-broken", ...merge, problems: roller }, cleared),
      draft: synced,
    }),
  );
  await button("Ask agent").click();
  await expect
    .element(page.getByTestId("composer-editor"))
    .toMatchTextContent(/main workspace: Roller\. .*broke because of them: 29\./);

  // Whatever the server says about causes, no problem may drop out.
  const circle = [
    broken("a", "Loop A", { causedBy: OnshapeFeatureId.make("b") }),
    broken("b", "Loop B", { causedBy: OnshapeFeatureId.make("a") }),
    broken("c", "Lost cause", { causedBy: OnshapeFeatureId.make("old") }),
    broken("old", "Old sketch", { brokenBefore: true }),
  ];
  await act(() => cad.set(failed({ _tag: "rebuild-failed", problems: circle })));
  await expect.poll(top).toEqual(["Loop A", "Loop B", "Lost cause", "Old sketch"]);

  // The contract allows two entries for one feature. It is still one to fix.
  const moved = [
    broken("a", "Moved", { reason: "Not deleted.", operationIndex: 0 }),
    broken("a", "Moved", { reason: "Not added.", operationIndex: 1 }),
    broken("b", "On it", { causedBy: OnshapeFeatureId.make("a"), reason: null }),
  ];
  await act(() => cad.set(failed({ _tag: "rebuild-failed", problems: moved })));
  await expect.poll(top).toEqual(["Moved", "Moved"]);
  await expect
    .element(
      page.getByRole("region", { name: "Moved does not work in Onshape, 1 more feature affected" }),
    )
    .toMatchTextContent(/Not deleted\. *1 more broke because of it.*Not added\./);
  await expect.element(page.getByText("1 more broke because of it: Moved")).toHaveLength(1);
});

it("warns that an assembly loses a part, and still offers the merge", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const ready = (
    lostParts: ReadonlyArray<{ assembly: string; part: string | null; copies: number }>,
    isComplete = true,
  ) => during({ _tag: "ready-to-merge", problems: [], assemblies: { lostParts, isComplete } });
  const spacer = { assembly: "Gearbox", part: "Spacer", copies: 2 };
  using cad = installFakeCad(ready([spacer]));
  await using _app = await openPanel(WIDE);
  const card = page.getByRole("region", { name: "Ready to merge" });
  await expect.element(card.getByText("Gearbox loses a part.")).toBeVisible();
  await expect
    .element(card.getByRole("note"))
    .toMatchTextContent(
      /Your changes remove Spacer\. Its 2 copies in Gearbox stay there without a part\./,
    );
  await expect.element(button("Merge 3 changes")).toBeEnabled();
  await card.screenshot({ path: "__screenshots__/cad-panel/lost-part.png" });

  await act(() => cad.set(ready([spacer, { assembly: "Drive", part: "Shaft", copies: 1 }], false)));
  await expect
    .element(card.getByText("These changes leave copies in assemblies without a part."))
    .toBeVisible();
  await expect.element(card.getByText(/remove Shaft\. Its copy in Drive stays/)).toBeVisible();
  const notChecked = card.getByText("Weaver could not check every assembly for lost parts.");
  await expect.element(notChecked).toBeVisible();
  await act(() => cad.set(ready([], false)));
  await expect.element(notChecked).toBeVisible();
  await expect.element(card.getByRole("note")).not.toBeInTheDocument();
});

it("names parts that a deletion took away beside the picked one, and still offers the merge", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const ready = (names: ReadonlyArray<string>, uncheckedCount: number | null = 0) =>
    during({ _tag: "ready-to-merge", problems: [], otherPartsGone: { names, uncheckedCount } });
  using cad = installFakeCad(ready(["Left rail", "Spacer"]));
  await using _app = await openPanel(WIDE);
  const card = page.getByRole("region", { name: "Ready to merge" });
  const note = card.getByRole("note");
  await expect
    .element(note)
    .toMatchTextContent(
      /^These changes also remove parts you did not delete: Left rail, Spacer\. *Look at the model before you merge, or discard this\.$/,
    );
  await expect.element(button("Merge 3 changes")).toBeEnabled();
  await card.screenshot({ path: "__screenshots__/cad-panel/other-parts-gone.png" });

  await act(() => cad.set(ready(["A", "B", "C", "D", "E"])));
  await expect.element(note).toMatchTextContent(/did not delete: A, B, C and 2 more\./);
  await act(() => cad.set(ready([], 2)));
  await expect
    .element(note)
    .toMatchTextContent(
      /^2 parts that your draft still shows may be missing in Onshape\. Weaver cannot tell which ones\./,
    );
  await card.screenshot({ path: "__screenshots__/cad-panel/other-parts-counted.png" });
  await act(() => cad.set(ready([], null)));
  await expect
    .element(
      card.getByText("Check that only the parts you deleted are gone. Weaver could not check it."),
    )
    .toBeVisible();
  await expect.element(note).not.toBeInTheDocument();
});

it("says that Onshape has fewer parts without calling them deleted", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const ready = (names: ReadonlyArray<string>, uncheckedCount: number) =>
    during({
      _tag: "ready-to-merge",
      problems: [],
      otherPartsGone: { names, uncheckedCount, fewer: true },
    });
  using cad = installFakeCad(ready(["Left rail"], 0));
  await using _app = await openPanel(WIDE);
  const card = page.getByRole("region", { name: "Ready to merge" });
  const note = card.getByRole("note");
  await expect
    .element(note)
    .toMatchTextContent(
      /^Onshape has fewer parts after these changes\. Gone: Left rail\. *Look at the model before you merge, or discard this\.$/,
    );
  await expect.element(button("Merge 3 changes")).toBeEnabled();
  await act(() => cad.set(ready([], 1)));
  await expect
    .element(note)
    .toMatchTextContent(
      /^Onshape has 1 fewer part after these changes\. Weaver cannot tell which one is gone\./,
    );
  await act(() => cad.set(ready([], 2)));
  await expect.element(note).toMatchTextContent(/^Onshape has 2 fewer parts after these changes\./);
});

it("names what else a new value changes, before the merge and when it breaks something", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const ready = (partStudios: ReadonlyArray<string>, notChecked: ReadonlyArray<string>) =>
    during({ _tag: "ready-to-merge", problems: [], alsoChanges: { partStudios, notChecked } });
  using cad = installFakeCad(ready(["Side plate", "Cover"], ["Assembly 1"]));
  await using _app = await openPanel(WIDE);
  const card = page.getByRole("region", { name: "Ready to merge" });
  // A tab nobody checked is said at once, and what went well behind a click.
  await expect.element(card.getByText("Not checked: Assembly 1.")).toBeVisible();
  const names = card.getByText("Also changes Side plate, Cover.");
  await expect.element(names).not.toBeVisible();
  await card.getByText("Also changes 2 other tabs").click();
  await expect.element(names).toBeVisible();
  await expect
    .element(card.getByText(/That caused no new errors there, but Weaver does not show it\./))
    .toBeVisible();
  await expect.element(button("Merge 3 changes")).toBeEnabled();
  await act(() => cad.set(ready(["A", "B", "C", "D", "E", "F"], [])));
  await expect.element(card).toMatchTextContent(/Also changes A, B, C, D and 2 more\./);
  await expect.element(card).not.toMatchTextContent(/Not checked/);

  const name = "Side plate";
  await act(() =>
    cad.set(
      failed({
        _tag: "other-part-studio",
        name,
        problems: [problem({ name: "Slot", reason: "It is too thin." })],
      }),
    ),
  );
  const broken = page.getByRole("region", { name: "Side plate would break in Onshape" });
  await expect
    .element(broken)
    .toMatchTextContent(/It uses the values you changed\..*Slot It is too thin\./);
  await expect.element(broken).not.toMatchTextContent(/Another change/);
  await expect.element(button("Ask agent")).toBeVisible();
  await expect.element(button("Merge 3 changes")).not.toBeInTheDocument();

  await act(() => cad.set(failed({ _tag: "other-part-studio", name, problems: [] })));
  await expect
    .element(page.getByRole("region", { name: "Weaver could not check Side plate" }))
    .toBeVisible();
  await expect.element(button("Try again")).toBeVisible();
});

it("keeps the card short, and orange only for what needs a look", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const alsoChanges = {
    partStudios: ["Part Studio 1", "Detailed plate", "Pulleys", "Spacers"],
    notChecked: [],
    assemblies: ["Assembly 1", "Robot"],
  };
  const same = { _tag: "same" } as const;
  const ready = (fields: object, revision = 5) => ({
    ...during({ _tag: "ready-to-merge", problems: [], shape: same, alsoChanges, ...fields }),
    draft: draftOf(CHANGES, revision),
  });
  using cad = installFakeCad(ready({}));
  await using _app = await openPanel(WIDE);
  const card = page.getByRole("region", { name: "Ready to merge" });
  const toCheck = () => card.element().querySelectorAll(".text-warning-foreground").length;
  const shot = async (name: string) => {
    for (const theme of ["light", "dark"] as const) {
      await act(() => void setAppearanceMode(theme));
      await card.screenshot({ path: `__screenshots__/cad-panel/merge-card-${name}-${theme}.png` });
    }
  };
  try {
    // Newer changes alone are nothing to look at.
    await expect
      .element(card.getByText("Your newer changes stay in the draft.", { exact: true }))
      .toBeVisible();
    expect(toCheck()).toBe(0);
    // It comes while the user does something else.
    expect(card.element().contains(document.activeElement)).toBe(false);
    await shot("clean");
    const rebuilt = card.getByText(/^Every feature rebuilt on the temporary branch\./);
    await expect.element(rebuilt).not.toBeVisible();
    // By keyboard, as with any fold.
    const more = card.getByText("Also changes 4 other tabs, 2 assemblies not checked in detail", {
      exact: true,
    });
    more.element().closest("summary")!.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(rebuilt).toBeVisible();
    await expect.element(rebuilt).toMatchTextContent(/Onshape built the same shape/);
    await expect
      .element(card.getByText("Weaver did not check Assembly 1, Robot in detail."))
      .toBeVisible();
    await expect.element(card.getByRole("list", { name: "Changes" })).toBeVisible();
    await expect.element(button("Merge 3 changes")).toBeInViewport({ ratio: 1 });
    await shot("open");
    await userEvent.keyboard("{Enter}");
    await act(() => (document.activeElement as HTMLElement).blur());

    // What Weaver could not do itself is left to the user, in plain sight.
    await act(() => cad.set(ready({ otherPartsGone: { names: [], uncheckedCount: null } }, 3)));
    await expect
      .element(
        card.getByText(
          "Check that only the parts you deleted are gone. Weaver could not check it.",
        ),
      )
      .toBeVisible();
    await expect.element(card.getByText(/newer changes/)).not.toBeInTheDocument();
    expect(toCheck()).toBe(2);
    await shot("deleted");
    const shape = { _tag: "not-compared", reason: "not-built-here" };
    await act(() => cad.set(ready({ shape })));
    await expect
      .element(card.getByText("Weaver could not compare the shape. Look at the model."))
      .toBeVisible();
    expect(toCheck()).toBe(2);
    await shot("not-compared");
    await act(() =>
      cad.set(ready({ otherPartsGone: { names: ["Left rail", "Spacer"], uncheckedCount: 0 } })),
    );
    await expect.element(card.getByRole("note")).toBeVisible();
    await shot("others-gone");
  } finally {
    await act(() => void setAppearanceMode("dark"));
  }
});

it("shows how far a large send is", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const sending = (count: number, appliedOperations: number) => {
    const batch = batchOf({ _tag: "applying", appliedOperations });
    const operations = Array.from({ length: count }, () => CHANGES[0]!);
    return { draft, batch: { ...batch, plan: { ...batch.plan, operations } } };
  };
  using cad = installFakeCad(sending(318, 214));
  await using _app = await openPanel(WIDE);
  const bar = page.getByRole("progressbar", { name: "Changes sent" });
  await expect.element(bar).toHaveAttribute("aria-valuenow", "214");
  await expect.element(page.getByText("Send changes, 214 of 318")).toBeVisible();
  await page.getByRole("region", { name: "Checking in Onshape" }).screenshot({
    path: "__screenshots__/cad-panel/sending-large.png",
  });
  await act(() => cad.set(sending(318, 318)));
  await expect.element(bar).toHaveAttribute("aria-valuenow", "318");
  // Three changes are through before a bar could say anything.
  await act(() => cad.set(sending(3, 1)));
  await expect.element(bar).not.toBeInTheDocument();
});

it("claims nothing about main that nobody knows, after a merge whose answer was lost", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "merged", ...lost }));
  await using _app = await openPanel(WIDE);
  const dialog = page.getByRole("alertdialog");
  await button("Sync").click();
  await expect
    .element(dialog)
    .toMatchTextContent(/Onshape may not have your version of everything you merged/);
  await expect.element(dialog).not.toMatchTextContent(/Someone saved/);
  await cancelWithEnter();

  await act(() => cad.set({ batch: batchOf({ _tag: "interrupted", during: "merging" }) }));
  await button("Back to draft").click();
  await expect
    .element(dialog)
    .toMatchTextContent(/Weaver first looks whether the merge reached Onshape/);
  await dialog.getByRole("button", { name: "Go back" }).click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([
      { method: "discard", input: { seen: { state: "interrupted" } } },
    ]),
  );

  // The server found no merge and then could not delete the branch. The state changed, the refusal stays.
  await act(() => cad.set({ batch: batchOf({ _tag: "interrupted", during: "merging" }) }));
  cad.refuse(new OnshapeUnavailableError({ maybeSent: false }));
  await button("Back to draft").click();
  await dialog.getByRole("button", { name: "Go back" }).click();
  await act(() => cad.set({ batch: batchOf({ _tag: "ready-to-merge", problems: [] }) }));
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/^Could not delete the temporary branch/);
  // Signing out and in again starts over; the old refusal must not come back with the user.
  const signedOut = button("Sign in to Onshape");
  await act(() => cad.set({ session: { _tag: "signed-out" } }));
  await expect.element(signedOut).toBeVisible();
  await act(() => cad.set({ session: signedIn }));
  await expect.element(signedOut).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await button("Discard").click();
  await dialog.getByRole("button", { name: "Delete branch" }).click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  // Another window deleted it, so there is nothing left that failed.
  await act(() => cad.set({ batch: batchOf({ _tag: "ready-to-merge", problems: [] }, cleared) }));
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  cad.refuse(null);

  await act(() => cad.set({ batch: batchOf({ _tag: "discarded", mayBeInMain: true }, cleared) }));
  await expect
    .element(page.getByRole("region", { name: "Discarded, but check Onshape" }))
    .toBeVisible();
  // The draft may be the only full copy of what was merged, so a sync says what it would drop.
  await button("Sync").click();
  await expect
    .element(dialog)
    .toMatchTextContent(/Onshape may not have your version of everything you merged/);
  await cancelWithEnter();
  await act(() => cad.set({ draft: draftOf(CHANGES, 5) }));
  await button("Sync").click();
  await expect
    .element(dialog)
    .toMatchTextContent(/Changes made to the draft since you sent it are lost too/);
  await cancelWithEnter();
  // The local copy now shows what main holds, so there is nothing left to warn about.
  await act(() => cad.set({ draft: synced }));
  await expect
    .element(page.getByRole("region", { name: "Discarded, but check Onshape" }))
    .not.toBeInTheDocument();
});

it("warns that edits on the temporary branch go with it, and puts a possible merge away", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(failed({ _tag: "stopped", reason: "branch-changed" }));
  await using _app = await openPanel(WIDE);
  await button("Back to draft").click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(/Edits made on the temporary branch in Onshape are deleted with it\./);
  await cancelWithEnter();
  expect(cad.calls).toEqual([]);

  // The server also keeps the branch of a merged batch when someone worked on it.
  await act(() => cad.set({ batch: batchOf({ _tag: "merged", ...merge }), draft: synced }));
  await button("Delete temporary branch").click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(/Edits made on the temporary branch in Onshape are deleted with it\./);
  await cancelWithEnter();
  expect(cad.calls).toEqual([]);

  // An edited draft cannot go on from where the check stopped, so nothing may suggest it.
  const unreadable = batchOf({
    _tag: "failed",
    failure: { _tag: "stopped", reason: "picks-unreadable" },
  });
  await act(() => cad.set({ batch: unreadable, draft: draftOf(CHANGES, 9) }));
  await expect.element(page.getByText(/so this cannot continue/)).toBeVisible();
  await expect.element(button("Try again")).not.toBeInTheDocument();

  await act(() =>
    cad.set({ batch: batchOf({ _tag: "discarded", mayBeInMain: true }, cleared), draft }),
  );
  await button("Done").click();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
});

it("offers to open Onshape only when that is what ends the wait", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const openOnshape = vi.fn();
  Object.assign(cadPanelSlots, { signIn: openOnshape });
  using cad = installFakeCad({ draft });
  await using _app = await openPanel(WIDE);
  const alert = page.getByRole("alert");

  cad.refuse(new OnshapeBlockedError({ reason: "limited", retryAfterSeconds: 120 }));
  await button(/^Send to Onshape/).click();
  await expect.element(alert).toMatchTextContent(/Try again in 2 min\./);
  await expect.element(button("Open Onshape")).not.toBeInTheDocument();

  for (const refusal of [
    new OnshapeBlockedError({ reason: "limited" }),
    // The apply route says how long it rests after a block, which is not when the block ends.
    new OnshapeBlockedError({ reason: "blocked", retryAfterSeconds: 60 }),
  ]) {
    cad.refuse(refusal);
    await button(/^Send to Onshape/).click();
    await expect.element(alert).toMatchTextContent(/Open Onshape, then try again\./);
    openOnshape.mockClear();
    await button("Open Onshape").click();
    expect(openOnshape).toHaveBeenCalledOnce();
  }

  // A card that already offers it does not offer it twice when a click is refused for the same reason.
  const blocked = new OnshapeBlockedError({ reason: "blocked" });
  await act(() => cad.set(failed({ _tag: "onshape", error: blocked, during: "applying" })));
  await expect.element(button("Open Onshape")).toHaveLength(1);
  cad.refuse(blocked);
  await button("Back to draft").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete branch" }).click();
  await expect.element(alert).toMatchTextContent(/^Could not delete the temporary branch/);
  await expect.element(button("Open Onshape")).toHaveLength(1);
  await act(() => cad.set({ batch: null }));

  // Only the desktop app can end the wait, so a browser says so and offers no button.
  Object.assign(cadPanelSlots, { signIn: null });
  await button(/^Send to Onshape/).click();
  await expect.element(alert).toMatchTextContent(/Open Onshape from Weaver's desktop app/);
  await expect.element(button("Open Onshape")).not.toBeInTheDocument();
});

it("counts only unreadable edits as lost when everything else was merged", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using _cad = installFakeCad({
    ...during({ _tag: "merged", ...merge }),
    draft: { ...draft, workingFilesProblem: "features[2] has no name." },
  });
  await using _app = await openPanel(WIDE);
  await button("Sync").click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(
      /Your changes were merged into Onshape\..* Edits to the working files that could not be read are lost\./,
    );
});

it("merges the checked branch at the click, even if a newer one passes its check meanwhile", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }));
  await using _app = await openPanel(WIDE);
  await button("Merge 3 changes").click();
  await act(() =>
    cad.set({ batch: batchOf({ _tag: "ready-to-merge", problems: [] }, { checkedBranch: MOVED }) }),
  );
  // The server refuses it, because this branch is no longer the checked one.
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([
      { method: "merge", input: { checkedBranch: BRANCH_CHECKED } },
    ]),
  );
});

it("finds out what became of a merge, and shows a worse result even after Done", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({
    ...during({ _tag: "merged-unverified", ...merge }, cleared),
    draft: draftOf([], 8, MOVED),
  });
  await using _app = await openPanel(WIDE);
  await button("Check what happened").click();
  await vi.waitFor(() => expect(cad.calls).toMatchObject([{ method: "checkMerge" }]));
  cad.refuse(new OnshapeUnavailableError({ maybeSent: false }));
  await button("Check what happened").click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/^Could not check the merge/);
  await button("Done").click();
  await expect.element(button(/Sync$/)).toBeVisible();
  await act(() =>
    cad.set({
      batch: batchOf({ _tag: "merged-broken", ...merge, problems: [problem()] }, cleared),
    }),
  );
  await expect
    .element(page.getByRole("region", { name: "Merged, but Bore lead-in broke" }))
    .toBeVisible();
});

it("lets the user agree to lose edits the draft does not have", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({
    draft: { ...draftOf([], 1), workingFilesProblem: "features[2] has no name." },
  });
  await using _app = await openPanel(WIDE);
  await button(/Sync$/).click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(/Edits to the working files that could not be read are lost too/);
  expect(cad.calls).toEqual([]);
  await button("Drop changes and sync").click();
  await vi.waitFor(() =>
    expect(cad.calls).toMatchObject([{ method: "sync", input: { discardRevision: 1 } }]),
  );
});

it("says so when the draft can no longer be read, and tries again", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad({ draft: draftOf(CHANGES.slice(0, 1), 2) });
  await using _app = await openPanel(WIDE);
  await expect.element(button("1 change")).toBeVisible();
  {
    using _broken = answerRpc(CAD_WS_METHODS.readDraft, () => Effect.die(new Error("disk")));
    await act(() => cad.set({ draft }));
    await expect.element(page.getByRole("alert")).toMatchTextContent(/Something went wrong/);
  }
  await button("Try again").click();
  await expect.element(button("3 changes")).toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("P6 counts, lists and sends a new value for a shared size like any other change", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const elementId = OnshapeElementId.make("b".repeat(24));
  const variableChanges = [{ elementId, name: "width", expression: "100 mm" }];
  const variables = [{ name: "width", type: "LENGTH", expression: "80 mm", value: "0.08 meter" }];
  const variableStudios = [{ elementId, name: "Sizes", variables }];
  // Numbers of its own, because the app keeps the drafts of the tests before.
  const only = { ...draftOf([], 21), variableStudios, variableChanges };
  using cad = installFakeCad({ draft: only });
  await using _app = await openPanel(WIDE);
  await expect.element(button("1 change")).toBeVisible();
  await button("1 change").click();
  const list = page.getByRole("list", { name: "Changes" });
  await expect
    .element(list.getByRole("listitem"))
    .toMatchTextContent(/#width\s*Sizes.*80 mm 100 mm/);
  await button(/^Send to Onshape/).click();
  await expect
    .poll(() => cad.calls)
    .toMatchObject([{ method: "apply", input: { revision: 21, mergesWhenClean: true } }]);

  // Together with a change of a feature, in the question before the merge too.
  const operations = CHANGES.slice(0, 1);
  const both = { ...draftOf(operations, 22), variableStudios, variableChanges };
  const { plan } = batchOf({ _tag: "merging" });
  await act(() =>
    cad.set({
      ...during(
        { _tag: "ready-to-merge", problems: [] },
        { plan: { ...plan, draftRevision: 22, operations, variableChanges } },
      ),
      draft: both,
    }),
  );
  const question = page.getByRole("region", { name: "Ready to merge" });
  await question.getByText("Changes", { exact: true }).click();
  await expect.element(question.getByRole("listitem")).toHaveLength(2);
  await expect.element(question).toMatchTextContent(/#width/);
});

it("lists everything a change does", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const [thicker] = CHANGES;
  if (thicker?._tag !== "update-feature") throw new Error("The first change edits the plate.");
  using _cad = installFakeCad({
    draft: draftOf(
      [{ ...thicker, feature: { ...thicker.feature, suppressed: true, direction: "up" } }],
      6,
    ),
  });
  await using _app = await openPanel(WIDE);
  await button("1 change").click();
  await expect
    .element(page.getByRole("list", { name: "Changes" }))
    .toMatchTextContent(/0\.250 in.*Suppressed.*Other settings changed/);
});

it("does not render while a reply streams", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using _cad = installFakeCad({ draft });
  await using _app = await openPanel(WIDE);
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await act(() => streamReply(thread.id, "Starting"));
  await expect.element(page.getByText("Starting")).toBeVisible();

  const before = renders.length;
  expect(before).toBeGreaterThan(0);
  for (let step = 1; step <= 20; step++) {
    await act(() => streamReply(thread.id, `Starting and at step ${step}`));
  }
  await expect.element(page.getByText("Starting and at step 20")).toBeVisible();
  expect(renders.length - before).toBe(0);
});

// Last, because the app waits before it connects again.
it("says that it merges from the click on, and gives the button back when that is refused", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }));
  // The server waits for the call to Onshape before this one, and says nothing meanwhile.
  const answers = [
    Deferred.makeUnsafe<CadBatch, CadRequestError>(),
    Deferred.makeUnsafe<CadBatch, CadRequestError>(),
  ] as const;
  let asked = 0;
  using _slow = answerRpc(CAD_WS_METHODS.merge, () => Deferred.await(answers[asked++]!));
  await using _app = await openPanel(WIDE);
  const ready = page.getByRole("region", { name: "Ready to merge" });
  const merging = page.getByRole("region", { name: "Merging into your main workspace" });
  const merge = button("Merge 3 changes");
  await ready.getByText("Changes", { exact: true }).click();
  const list = ready.getByRole("list", { name: "Changes" });
  await expect.element(list).toBeVisible();
  await merge.click();
  await expect.element(merging).toBeVisible();
  await expect.element(ready).not.toBeInTheDocument();
  await expect.element(button("Discard")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Merging into your main workspace" }))
    .toBeInTheDocument();
  await merging.screenshot({ path: "__screenshots__/cad-panel/merging-from-the-click.png" });

  await act(() =>
    Deferred.doneUnsafe(answers[0], Effect.fail(new CadRequestError({ reason: "batch-changed" }))),
  );
  await expect.element(merge).toBeEnabled();
  await expect.element(ready.getByText(/Could not merge/)).toBeVisible();
  // As the user left it.
  await expect.element(list).toBeVisible();
  await expect.element(merging).not.toBeInTheDocument();

  // It can also answer without having merged, when main may have an earlier merge already.
  await merge.click();
  await expect.element(merging).toBeVisible();
  await expect.element(page.getByText(/Could not merge/)).not.toBeInTheDocument();
  const unsure = batchOf({ _tag: "ready-to-merge", problems: [] }, { mayBeInMain: true });
  await act(() => cad.set({ batch: unsure }));
  await expect.element(merging).toBeVisible();
  await act(() => Deferred.doneUnsafe(answers[1], Effect.succeed(unsure)));
  await expect.element(merge).toBeEnabled();
  await expect
    .element(ready.getByText(/Weaver could not confirm what became of an earlier merge/))
    .toBeVisible();
});

it("does not call a merge failed when only its answer was lost", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  using cad = installFakeCad(during({ _tag: "ready-to-merge", problems: [] }));
  using _unanswered = answerRpc(CAD_WS_METHODS.merge, () => Effect.never);
  await using _app = await openPanel(WIDE);
  await button("Merge 3 changes").click();
  await expect
    .element(page.getByRole("region", { name: "Merging into your main workspace" }))
    .toBeVisible();
  await expect.element(page.getByText("Draft open")).toBeInTheDocument();
  await act(() => socket.drop());
  await expect.element(button("Merge 3 changes")).toBeEnabled();
  await expect.element(page.getByText(/Could not merge/)).not.toBeInTheDocument();

  await act(() => cad.set({ batch: batchOf({ _tag: "merging" }) }));
  await expect.element(page.getByText("This cannot be cancelled.")).toBeVisible();
});

it("lists, counts and sends names and colors of parts, and says which one goes to none", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
  const color = [110, 115, 120] as const;
  const partLooks: CadDraft["partLooks"] = [
    { madeBy: OnshapeFeatureId.make("plate"), nth: 0, name: "Side plate", color, given },
    { madeBy: OnshapeFeatureId.make("bore"), nth: 0, color: [1, 2, 3], given },
  ];
  const looked = { ...draftOf([], 903), partLooks };
  using cad = installFakeCad({ session: signedIn, draft: looked });
  await using _app = await openPanel(WIDE);
  await button("2 changes").click();
  const changes = page.getByRole("list", { name: "Changes" });
  await expect.element(changes.getByText("Side plate")).toBeVisible();
  await expect.element(changes.getByText("New name and color")).toBeVisible();
  // One without a name of its own goes by the feature that makes it.
  await expect.element(changes.getByText("Bearing bore")).toBeVisible();
  await expect.element(changes.getByText("New color")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/names-and-colors.png" });
  await button(/^Send to Onshape/).click();
  await vi.waitFor(() => expect(cad.calls).toMatchObject([{ method: "apply" }]));

  const { plan } = batchOf({ _tag: "checking" });
  const lost = { madeBy: OnshapeFeatureId.make("bore"), nth: 0, name: "Bearing bore" };
  const looks = { count: 1, missing: [lost] };
  const ready = batchOf(
    { _tag: "ready-to-merge", problems: [], looks },
    {
      batchId: CadBatchId.make("batch-names"),
      plan: { ...plan, draftRevision: 903, operations: [], partLooks },
    },
  );
  await act(() => cad.set({ batch: ready }));
  await expect.element(page.getByText(/could not tell which: Bearing bore\./)).toBeVisible();
  const readyCard = page.getByRole("region", { name: "Ready to merge" });
  await readyCard.getByText("Changes", { exact: true }).click();
  const list = readyCard.getByRole("list", { name: "Changes" });
  await expect.element(list.getByText("Side plate")).toBeVisible();
  await expect.element(list.getByText("Bearing bore")).not.toBeInTheDocument();
  const question = page.getByRole("alertdialog");

  // The merge left one behind. Whoever syncs then has to know that it goes from the draft as well.
  const unverified = { _tag: "merged-unverified", ...merge, lacksLooks: true } as const;
  await act(() => cad.set({ batch: { ...ready, state: unverified } }));
  await expect.element(page.getByText(/has not seen every name and color/)).toBeVisible();
  await button("Sync").click();
  await expect
    .element(question.getByText(/Your draft still has it, and syncing drops it\./))
    .toBeVisible();
});

// At the end, because after two losses in a row the app waits before it connects again, and a click
// in a scenario after this one would come too soon.
it("does not say that the agent works while nobody knows", async () => {
  using _environment = installFakeEnvironment([{ ...thread, agent: "running" }]);
  using _slots = fillSlots();
  using _cad = installFakeCad({ session: signedIn, draft: newPart(11, []) });
  usePhase.setState({ phase: "empty" });
  await using _app = await openPanel(WIDE);
  const working = page.getByText(/^The agent is working\./);
  await expect.element(working).toBeVisible();
  socket.drop();
  await expect.element(working).not.toBeInTheDocument();
  await expect.element(working).toBeVisible();
});

// What the panel says while Weaver still finishes a merge. The failures (F1 to F18) are in the lane's list.
it("F1 to F7 F12 F15 leaves everybody in peace while a merge is being finished, and warns once that has stopped", async () => {
  using _environment = installFakeEnvironment([thread]);
  using _slots = fillSlots();
  const agreed = { agreed: {} };
  using cad = installFakeCad(during({ _tag: "merging" }, agreed));
  await using _app = await openPanel(WIDE);
  const isQuiet = async () => {
    for (const name of [/^Check what happened$/, /^Delete temporary branch$/, /Sync$/, /^Stop$/])
      await expect.element(button(name)).not.toBeInTheDocument();
    await expect.element(page.getByText(/^Your local copy is from before/)).not.toBeInTheDocument();
    await expect.element(page.getByText(/^Delete the temporary branch/)).not.toBeInTheDocument();
  };
  await expect.element(page.getByText("Merging into your main workspace").last()).toBeVisible();
  const unread = { _tag: "merged-unverified", ...merge } as const;
  await act(() => cad.set(during(unread, { ...agreed, finishing: "checking" })));
  expect(button("In Onshape").query()).toBeNull();
  await expect.element(page.getByText("Checking your main workspace").last()).toBeVisible();
  await expect
    .element(page.getByText(/rebuilt everything without new errors/))
    .not.toBeInTheDocument();
  await isQuiet();
  await page.screenshot({ path: "__screenshots__/cad-panel/finishing-checking.png" });
  // F20: what somebody else saved during the merge is known already.
  const mixed = { _tag: "merged-unverified", ...raced } as const;
  await act(() => cad.set(during(mixed, { ...agreed, finishing: "checking" })));
  await expect
    .element(page.getByText(/^Someone saved to Onshape just before the merge/))
    .toBeVisible();
  await expect.element(page.getByText("Checking your main workspace").last()).toBeVisible();
  // What was sent is in main, which is said at once.
  const good = { _tag: "merged", ...merge } as const;
  await act(() => cad.set(during(good, { ...agreed, finishing: "updating" })));
  await expect.element(page.getByRole("heading", { name: "In Onshape" })).toBeVisible();
  await expect.element(page.getByText("Updating the panel")).not.toBeInTheDocument();
  await button("In Onshape").click();
  await expect.element(page.getByText("Updating the panel")).toBeVisible();
  await isQuiet();
  await page.screenshot({ path: "__screenshots__/cad-panel/finishing-updating.png" });

  // What is wrong is said at once too, and only what Weaver does itself is not asked for.
  const broken = { _tag: "merged-broken", ...merge, problems: [problem({})] } as const;
  await act(() => cad.set(during(broken, { ...agreed, finishing: "updating" })));
  await expect.element(page.getByRole("heading", { name: /^Merged, but .* broke$/ })).toBeVisible();
  await isQuiet();

  // It has stopped before it was through.
  await act(() => cad.set(during(unread, agreed)));
  await expect.element(button("Check what happened")).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: "Merged, not checked yet" }))
    .toBeVisible();
  await act(() => cad.set(during(good, agreed)));
  await expect.element(button(/Sync$/)).toBeVisible();
});

it.each(["features", "solids"])(
  "keeps the engine picture and its missing %s until Main arrives",
  async (missing) => {
    using _environment = installFakeEnvironment([thread]);
    using _slots = fillSlots();
    const result = rebuiltHere(
      3,
      "lead-in",
      missing === "features"
        ? {}
        : {
            modelId: null,
            partly: {
              modelId: "partial",
              features: rebuiltHere(3).features,
              made: [],
              leftOut: [],
              doubtful: [],
              missesParts: true,
            },
          },
    );
    using cad = installFakeCad({ draft, rebuild: { result, rebuilding: null } });
    await using _app = await openPanel(WIDE);
    const warning = page
      .getByText(
        missing === "features" ? /features? not shown/ : "Some of your changes are not shown",
      )
      .first();
    await expect.element(warning).toBeVisible();
    await act(() =>
      cad.set(
        during({ _tag: "merged", ...merge }, { agreed: {}, finishing: "updating", isUnseen: true }),
      ),
    );
    await act(() => cad.set({ rebuild: { rebuilding: null, result: null } }));
    await expect.element(warning).toBeVisible();
    expect(renders.at(-1)).toBe("local");
    await act(() => cad.set({ draft: synced }));
    await expect.poll(() => renders.at(-1)).toBe("synced");
    await expect.element(warning).not.toBeInTheDocument();
  },
);
