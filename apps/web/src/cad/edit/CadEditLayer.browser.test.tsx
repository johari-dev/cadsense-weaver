import {
  type CadAssembly,
  CadBatch,
  CadBatchId,
  CadContextRecord,
  CadDraft,
  type CadDraftVersionSummary,
  type CadLocalResult,
  type CadOperation,
  CadRequestError,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeVersionId,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts";
import { formatCadSelection } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState, useSyncExternalStore } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { drawAround as drawOnScreen } from "../../../test/drawAround";
import { act, fakeTimers, render } from "../../../test/render";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { toastManager } from "~/components/ui/toast";
import { ComposerHandleContext } from "~/composerHandleContext";

import type {
  CadBounds,
  CadEditFound,
  CadEditPick,
  CadEditSpot,
  CadEditViewer,
  CadHintVolume,
  ScreenPoint,
  UpdateDraft,
} from "./cadEditing";
import { CadEditLayer, type CadEditLayerProps } from "./CadEditLayer";
import { CadModelArea } from "../CadToolRail";
import { PanelKeysContext, usePanelKeysIn } from "../panelKeys";
import { CadChangeList } from "../panel/CadChangeList";
import { draftOperations, setSize } from "./cadFeatures";
import { newExtrude } from "./newFeatures";
import { valueChanges } from "./sharedSizes";
import recordedBracket from "./fixtures/bracket-features.json";
import { type RebuiltModel, useBatchChecks } from "./useBatchChecks";

const bracket = Schema.decodeSync(Schema.Array(OnshapeFeature))(recordedBracket);
const BORE = "FXEi5JvwYdi27Gf_1";
const BOSS = "FY8eGwEqn96FmJ0_1";
const BASE = "Fu0xCdVJqnUeu0z_0";

const NEW = OnshapeFeatureId.make("New1");

type Features = ReadonlyArray<OnshapeFeature>;
type Author = "user" | "agent";
type Values = CadDraft["variableChanges"];
type Looks = NonNullable<CadDraft["partLooks"]>;

const id = "0123456789abcdef01234567";
const savedAt = "2026-12-23T06:00:00.000Z";
const makeDraft = Schema.decodeUnknownSync(CadDraft);
const decodeCadContext = Schema.decodeUnknownSync(CadContextRecord);

/** The server's side of the draft: one list, a revision that goes up, and every version kept. */
class StandInServer {
  readonly #listeners = new Set<() => void>();
  readonly #versions: Array<{ features: Features; values: Values; looks: Looks; author: Author }> =
    [{ features: bracket, values: [], looks: [], author: "user" }];
  #tables: Partial<Pick<CadDraft, "variableStudios" | "variableTables">> = {};
  #historyStart = 1;
  /** The server drops old versions, except the synced one. */
  oldestKept = 1;
  /** Set to hold saves until the test lets them through. */
  gate: Promise<void> | null = null;
  /** Set to keep the screen behind until `deliver`, as separate reads after a save do. */
  late = false;
  /** False for a part that was started here. */
  inOnshape = true;
  /** What Onshape made of the features at the last sync. */
  statuses: NonNullable<CadDraft["manifest"]>["featureStatuses"] = {};
  /** What Onshape calls the tables that cannot be changed from here. */
  tableNames: Record<string, string> = {};
  state = this.#read();

  #read() {
    const { features, values, looks } = this.#versions.at(-1)!;
    return {
      draft: makeDraft({
        manifest: !this.inOnshape
          ? null
          : {
              formatVersion: 1,
              name: "Bracket",
              source: { documentId: id, workspaceId: id, elementId: id, microversionId: id },
              accountId: id,
              apiVersion: "v17",
              serializationVersion: "1.2.26",
              libraryVersion: 3149,
              featureStatuses: this.statuses,
              fixedStudioNames: this.tableNames,
              syncedAt: savedAt,
            },
        baseFeatures: bracket,
        workingFeatures: features,
        variableTables: [],
        variableStudios: [],
        ...this.#tables,
        variableChanges: values,
        partLooks: looks,
        revision: this.#versions.length,
        operations: this.seesNoChange ? [] : draftOperations(bracket, features),
        historySince: 1,
        workingFilesProblem: null,
      }),
      history: this.#history(),
    };
  }

  /** As when only something changed that Onshape sets itself, like the numbers of a sketch's lines. */
  seesNoChange = false;

  /** Undo pointers by the server's own rule: each follows from the entry before. */
  #history(): ReadonlyArray<CadDraftVersionSummary> {
    const entries: Array<CadDraftVersionSummary> = [];
    const at = (revision: number | null) => entries.find((entry) => entry.revision === revision);
    for (const [index, { features, values, looks, author }] of this.#versions.entries()) {
      const revision = index + 1;
      if (revision < this.#historyStart) continue;
      const contentId = JSON.stringify([features, values, looks]);
      const last = entries.at(-1);
      const undone = at(last?.undoTo ?? null);
      const redone = at(last?.redoTo ?? null);
      const pointers =
        last === undefined
          ? { undoTo: null, redoTo: null }
          : contentId === last.contentId
            ? { undoTo: last.undoTo, redoTo: last.redoTo }
            : contentId === undone?.contentId
              ? { undoTo: undone.undoTo, redoTo: last.revision }
              : contentId === redone?.contentId
                ? { undoTo: last.revision, redoTo: redone.redoTo }
                : { undoTo: last.revision, redoTo: null };
      entries.push({ revision, author, savedAt, contentId, ...pointers });
    }
    const isKept = (revision: number | null) =>
      revision === this.#historyStart || (revision ?? 0) >= this.oldestKept;
    return entries
      .filter(({ revision }) => isKept(revision))
      .map((entry) => ({
        ...entry,
        undoTo: isKept(entry.undoTo) ? entry.undoTo : null,
        redoTo: isKept(entry.redoTo) ? entry.redoTo : null,
      }))
      .toReversed();
  }

  save(author: Author, features: Features, values = this.values, looks = this.looks) {
    this.#versions.push({ author, features, values, looks });
    if (!this.late) this.deliver("draft", "history");
  }

  deliver(...parts: ReadonlyArray<"draft" | "history">) {
    const { draft, history } = this.#read();
    this.state = {
      draft: parts.includes("draft") ? draft : this.state.draft,
      history: parts.includes("history") ? history : this.state.history,
    };
    for (const listener of this.#listeners) listener();
  }

  /** As before the list was read for the first time. */
  forgetHistory() {
    this.state = { ...this.state, history: [] };
    for (const listener of this.#listeners) listener();
  }

  get revision() {
    return this.#versions.length;
  }

  /** The history starts over, and the revision does not. */
  sync(features: Features) {
    this.#versions.push({ author: "user", features, values: [], looks: [] });
    this.#historyStart = this.#versions.length;
  }

  /** What the part gets from Variable Studios, as of the last sync. */
  useTables(tables: Pick<CadDraft, "variableStudios" | "variableTables">) {
    this.#tables = tables;
    this.deliver("draft");
  }

  get values(): Values {
    return this.#versions.at(-1)!.values;
  }

  get looks(): Looks {
    return this.#versions.at(-1)!.looks;
  }

  /** A fresh page: nothing is left but what the server saved. */
  get features(): Features {
    return this.#versions.at(-1)!.features;
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly readVersion = async (revision: number) => {
    const version = this.#versions[revision - 1];
    if (version === undefined) return null;
    const { features, values, looks } = version;
    return { workingFeatures: features, variableChanges: values, partLooks: looks };
  };

  readonly updateDraft: UpdateDraft = async ({
    revision,
    operations,
    variableChanges,
    partLooks,
  }) => {
    await this.gate;
    if (revision !== this.revision) {
      return AsyncResult.failure(Cause.fail(new CadRequestError({ reason: "draft-changed" })));
    }
    const synced = this.#tables.variableStudios ?? [];
    // One that is what the table has is no change.
    const values = variableChanges?.filter(({ elementId, name, expression }) =>
      synced.some(
        (studio) =>
          studio.elementId === elementId &&
          studio.variables.some((row) => row.name === name && row.expression !== expression),
      ),
    );
    this.save("user", operations.reduce(applyOne, this.features), values, partLooks);
    return AsyncResult.success({ revision: this.revision });
  };
}

const applyOne = (features: Features, operation: CadOperation): Features => {
  if (operation._tag === "delete-feature") {
    return features.filter(({ featureId }) => featureId !== operation.featureId);
  }
  const { feature } = operation;
  if (operation._tag === "update-feature") {
    return features.map((old) => (old.featureId === feature.featureId ? feature : old));
  }
  const after = features.findIndex(({ featureId }) => featureId === operation.afterFeatureId);
  return features.toSpliced(after + 1, 0, feature);
};

/** The viewer's side: reports clicks and says where a point is on screen. */
class StandInViewer implements CadEditViewer {
  readonly #select = new Set<(pick: CadEditPick | null) => void>();
  readonly #view = new Set<() => void>();
  selected: ReadonlyArray<string> = [];
  screen: { x: number; y: number } | null = { x: 300, y: 200 };

  readonly select = (ids: ReadonlyArray<string>) => {
    this.selected = ids;
  };
  readonly onSelect = (listener: (pick: CadEditPick | null) => void) => {
    this.#select.add(listener);
    return () => void this.#select.delete(listener);
  };
  readonly onViewChange = (listener: () => void) => {
    this.#view.add(listener);
    return () => void this.#view.delete(listener);
  };
  /** `screen` is where the origin is. A millimeter is three pixels. */
  readonly project = ([x, y]: CadEditPick["point"]) =>
    this.screen && { x: this.screen.x + x * 3000, y: this.screen.y - y * 3000 };
  /** What the model on screen holds, by Onshape's feature id. */
  boxes: Readonly<Record<string, CadBounds>> = {};
  readonly boundsOf = async (featureId: string) =>
    this.boxes[featureId] ? { ...this.boxes[featureId], partIds: ["JHD"] } : null;
  /** The bracket's plate, with every answer kept until the test lets it go. */
  waitForModel: Promise<void> | null = null;
  readonly crossings: CadEditViewer["crossings"] = async (_partId, rays) => {
    await this.waitForModel;
    return rays.map(({ from, toward }) => {
      // Only straight up or down here, and the bore in the middle is empty.
      if (Math.hypot(from[0], from[1]) < 0.004) return [];
      const [top, bottom] = [0.012, 0].map((level) => (level - from[2]) / toward[2]);
      return [
        { at: Math.min(top!, bottom!), enters: true },
        { at: Math.max(top!, bottom!), enters: false },
      ];
    });
  };
  readonly outlineOf = async () => null;
  hint: ReadonlyArray<CadHintVolume> | null = null;
  readonly setHint = (volumes: ReadonlyArray<CadHintVolume> | null) => {
    this.hint = volumes;
  };

  /** Outlines asked about, each answered when the test does. */
  readonly areas: Array<{
    readonly outline: ReadonlyArray<ScreenPoint>;
    /** Without spots, their call fails. */
    readonly answer: (
      found: ReadonlyArray<CadEditFound>,
      spots?: ReadonlyArray<CadEditSpot>,
    ) => void;
    readonly fail: () => void;
  }> = [];
  readonly #spots = new Map<
    ReadonlyArray<ScreenPoint>,
    PromiseWithResolvers<ReadonlyArray<CadEditSpot>>
  >();
  readonly pickInside = (outline: ReadonlyArray<ScreenPoint>) =>
    new Promise<ReadonlyArray<CadEditFound>>((answer, reject) => {
      // Not everybody who asks what is inside asks where it is.
      const spots = () => this.#spots.get(outline);
      this.areas.push({
        outline,
        answer: (found, where) => {
          answer(found);
          if (where === undefined) spots()?.reject(new Error("lost"));
          else spots()?.resolve(where);
        },
        fail: () => {
          reject(new Error("lost"));
          spots()?.reject(new Error("lost"));
        },
      });
    });
  readonly spotsInside = (outline: ReadonlyArray<ScreenPoint>) => {
    const spots = Promise.withResolvers<ReadonlyArray<CadEditSpot>>();
    this.#spots.set(outline, spots);
    return spots.promise;
  };

  /** Lights up what was clicked, or nothing, before it reports the click, as the real one does. */
  click(pick: Partial<CadEditPick> | null) {
    const full =
      pick && ({ kind: "face", id: "JXK", partId: "JHD", point: [0, 0, 0], ...pick } as const);
    this.selected = full === null ? [] : [full.id];
    return act(() => this.#select.forEach((listener) => listener(full)));
  }
  clickFace(featureIds?: ReadonlyArray<string>) {
    return this.click({ id: "JUC", ...(featureIds && { featureIds }) });
  }
  turnTo(screen: StandInViewer["screen"]) {
    this.screen = screen;
    for (const listener of this.#view) listener();
  }
}

function Panel(props: {
  server: StandInServer;
  viewer: StandInViewer | null;
  readOnly?: boolean;
  measuring?: boolean;
  onHoldModel?: CadEditLayerProps["onHoldModel"];
  batch?: CadBatch | null;
  shows?: CadEditLayerProps["shows"];
  thread?: string;
  robot?: CadAssembly;
  built?: CadLocalResult | null;
  canBuild?: boolean;
  newestRevision?: number;
  /** This computer's shape, for when the user or a tool goes to it. Its model takes until `isLoaded`. */
  now?: CadLocalResult;
  isLoaded?: boolean;
  /** The chat box. Without one there is nowhere to ask. */
  composer?: Pick<ChatComposerHandle, "addContextAtEnd">;
}) {
  const { server, viewer, composer } = props;
  const state = useSyncExternalStore(server.subscribe, () => server.state);
  const [chat, setChat] = useState("");
  const [isNow, setNow] = useState(false);
  const [wordsPlace, setWordsPlace] = useState<HTMLElement | null>(null);
  const section = useRef<HTMLElement>(null);
  const { keys, noteFocus, notePress } = usePanelKeysIn(section);
  return (
    <PanelKeysContext value={keys}>
      <section
        aria-label="CAD"
        className="relative h-125 w-190"
        onFocus={noteFocus}
        onPointerDownCapture={notePress}
        ref={section}
      >
        <CadModelArea>
          <button type="button" className="absolute inset-0">
            Model
          </button>
          <div
            ref={setWordsPlace}
            className="pointer-events-none absolute inset-x-2.5 bottom-2.5 z-20"
          />
          <ComposerHandleContext
            value={composer === undefined ? null : { current: composer as ChatComposerHandle }}
          >
            <CadEditLayer
              {...state}
              threadRef={{
                environmentId: EnvironmentId.make("environment-1"),
                threadId: ThreadId.make(props.thread ?? "thread-1"),
              }}
              batch={props.batch ?? null}
              measuring={props.measuring ?? false}
              shows={isNow && props.now ? props.now : (props.shows ?? "synced")}
              onHoldModel={props.onHoldModel ?? (() => {})}
              onTyping={() => () => {}}
              onStopMeasuring={() => {}}
              readOnly={props.readOnly ?? false}
              readVersion={server.readVersion}
              robot={props.robot ?? null}
              built={props.built ?? null}
              canBuild={props.canBuild ?? false}
              newestRevision={props.newestRevision ?? state.draft.revision}
              onShowNow={props.now === undefined || isNow ? null : () => setNow(true)}
              toolbar
              isBlank={false}
              wordsPlace={wordsPlace}
              updateDraft={server.updateDraft}
              viewer={isNow && props.isLoaded === false ? null : viewer}
              viewTools={null}
            />
          </ComposerHandleContext>
        </CadModelArea>
      </section>
      {props.now ? (
        <button type="button" aria-pressed={!isNow} onClick={() => setNow(false)}>
          Main
        </button>
      ) : null}
      <textarea aria-label="Chat" onChange={(event) => setChat(event.target.value)} value={chat} />
    </PanelKeysContext>
  );
}

const expressionIn = (features: Features, featureId: string, parameterId: string) =>
  JSON.stringify(features.find((feature) => feature.featureId === featureId)).match(
    new RegExp(`"expression":"([^"]*)"[^{}]*"parameterId":"${parameterId}"`),
  )?.[1];
const change = (features: Features, featureId: string, key: string, expression: string) =>
  features.map((feature) =>
    feature.featureId === featureId ? setSize(feature, key, expression) : feature,
  );

const open = async (readOnly = false) => {
  await page.viewport(900, 700);
  const server = new StandInServer();
  const viewer = new StandInViewer();
  const screen = await render(<Panel readOnly={readOnly} server={server} viewer={viewer} />);
  return { server, viewer, screen, [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose]() };
};

it("promises nothing after sending when the server sees no change", async () => {
  await using panel = await open();
  const { screen, server, viewer } = panel;
  server.seesNoChange = true;
  await act(() => server.save("user", change(bracket, BORE, "holeDiameterV3", "9.5 mm")));
  await viewer.clickFace([BORE]);
  await expect
    .element(screen.getByRole("textbox", { name: "Bore Diameter" }))
    .toHaveValue("9.5 mm");
  await expect.element(screen.getByText(/still shows the old shape/)).not.toBeInTheDocument();
});

it("types a size on the clicked face and keeps its unit without promising a send", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await expect.element(size).toHaveFocus();
  // All of it is selected, so typing replaces it. A bare number gets the unit back.
  await userEvent.keyboard("9.5{Enter}");
  await expect.element(size).toHaveValue("9.5 mm");
  expect(expressionIn(panel.server.features, BORE, "holeDiameterV3")).toBe("9.5 mm");
  await expect.element(panel.screen.getByText("Before: 8 mm")).toBeVisible();
  await expect
    .element(
      panel.screen.getByText("The model still shows the old shape. It updates after you send."),
    )
    .not.toBeInTheDocument();
  expect(panel.viewer.selected).toEqual(["JUC"]);
});

it("leaves an expression alone until it is retyped, and never guesses a unit", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BOSS]);
  const size = panel.screen.getByRole("textbox", { name: "Boss Depth" });
  await expect.element(size).toHaveValue("#thk + 15 mm");
  await userEvent.keyboard("{Enter}");
  expect(panel.server.features).toEqual(bracket);

  await userEvent.fill(size, "20");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(panel.screen.getByRole("alert"))
    .toHaveTextContent("Add a unit, such as 6 mm or 0.25 in.");
  await expect.element(size).toHaveValue("20");
  expect(panel.server.features).toEqual(bracket);

  await userEvent.fill(size, "#thk + #lip");
  await expect.element(panel.screen.getByText(/#lip is not defined above/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(size).toHaveValue("#thk + 15 mm");
});

it("saves exactly the size that was typed or pasted over the old one", async () => {
  await using panel = await open();
  const saved = () => expressionIn(panel.server.features, BORE, "holeDiameterV3");
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  const cases = [
    ["8 mm", "9", "9 mm"],
    ["8 mm", "9 mm", "9 mm"],
    ["8 mm", "0.25 in", "0.25 in"],
    ["8mm", "9mm", "9mm"],
    ["0.25 in", "3/8", "(3/8) in"],
    ["45 deg", "30 deg", "30 deg"],
    ["45 deg", "30", "30 deg"],
    ["8 mm", "#thk", "#thk"],
    ["8 mm", "#thk + 9 mm", "#thk + 9 mm"],
    ["#thk + 1 mm", "9 mm", "9 mm"],
    // Copied from a page, with a space that Onshape does not know.
    ["8 mm", "9\u00a0mm", "9 mm"],
  ] as const;
  for (const by of ["model", "mouse", "paste"] as const) {
    for (const [old, typed, expected] of cases) {
      await act(() =>
        panel.server.save("user", change(panel.server.features, BORE, "holeDiameterV3", old)),
      );
      await panel.viewer.clickFace([BORE]);
      await expect.element(size).toHaveFocus();
      if (by === "mouse") {
        await panel.screen.getByRole("textbox", { name: "Chat" }).click();
        await size.click();
      }
      if (by === "paste") await act(() => document.execCommand("insertText", false, typed));
      else await userEvent.keyboard(typed);
      await userEvent.keyboard("{Enter}");
      await expect.poll(() => [by, old, typed, saved()]).toEqual([by, old, typed, expected]);
      await panel.viewer.click(null);
    }
  }
});

it("asks before it saves something that does not read as a size", async () => {
  await using panel = await open();
  const saved = () => expressionIn(panel.server.features, BORE, "holeDiameterV3");
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  const doubt = (text: string) =>
    panel.screen.getByText(`Onshape may not understand ${text}. Press Enter to save it anyway.`);
  for (const text of ["9 mm mm", "(9 mm", "9 mm +", "9 bananas"]) {
    const before = saved();
    await panel.viewer.clickFace([BORE]);
    await userEvent.keyboard(text);
    // Leaving the field asks too, and is no answer.
    await panel.screen.getByRole("textbox", { name: "Chat" }).click();
    await expect.element(doubt(text)).toBeVisible();
    await size.click();
    await panel.screen.getByRole("textbox", { name: "Chat" }).click();
    expect(saved()).toBe(before);
    await size.click();
    await userEvent.keyboard("{Enter}");
    await expect.poll(saved).toBe(text);
    await panel.viewer.click(null);
  }

  // A new feature asks the same way.
  await panel.screen.getByRole("button", { name: "Add fillet" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWRB" });
  await panel.screen.getByRole("textbox", { name: "Radius" }).fill("3 mm mm");
  await userEvent.keyboard("{Enter}");
  await expect.element(doubt("3 mm mm")).toBeVisible();
  expect(addedNames(panel.server)).toEqual([]);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(panel.server)).toEqual(["Fillet 1"]);
});

it("keeps its question about a doubtful size until an Enter answers it", async () => {
  using toast = vi.spyOn(toastManager, "add");
  await using panel = await open();
  const saved = () => expressionIn(panel.server.features, BORE, "holeDiameterV3");
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  const doubt = panel.screen.getByText(/^Onshape may not understand/);
  // A save from before that finishes now is no answer.
  const letThrough = holdSaves(panel.server);
  await panel.viewer.clickFace([BORE]);
  await userEvent.keyboard("9 mm{Enter}");
  await userEvent.keyboard("{Control>}a{/Control}9 mm mm{Enter}");
  await expect.element(doubt).toBeVisible();
  letThrough();
  await expect.poll(saved).toBe("9 mm");
  await expect
    .element(panel.screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" }))
    .toBeVisible();
  await expect.element(doubt).toBeVisible();
  // Nor is an answer kept for the same text typed anew.
  await userEvent.keyboard("{Escape}");
  await expect.element(doubt).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}a{/Control}9 mm mm{Enter}");
  await expect.element(doubt).toBeVisible();
  expect(saved()).toBe("9 mm");
  // Once the field is gone, there is no Enter to press.
  await panel.viewer.click(null);
  await expect.element(size).not.toBeInTheDocument();
  expect(toast.mock.calls.map(([{ title }]) => title)).toEqual([
    "Bore Diameter was not saved. The field closed before you pressed Enter.",
  ]);
});

it("asks about every doubtful size of a new feature, and about no ordinary one", async () => {
  await using panel = await open();
  const { screen, server, viewer } = panel;
  await screen.getByRole("button", { name: "Add hole" }).click();
  await viewer.click({ normal: [0, 0, 1] });
  await screen.getByRole("button", { name: "Blind" }).click();
  await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm mm");
  await screen.getByRole("textbox", { name: "Depth" }).fill("4 in in");
  // Holding Enter must not answer the question it just raised.
  await userEvent.keyboard("{Enter>3/}");
  const doubt = "Onshape may not understand 5 mm mm, 4 in in. Press Enter to save it anyway.";
  await expect.element(screen.getByText(doubt)).toBeVisible();
  expect(server.features).toEqual(bracket);
  await userEvent.keyboard("{Escape}");

  await screen.getByRole("button", { name: "Add fillet" }).click();
  await viewer.click({ kind: "edge", id: "KWRB" });
  const radius = screen.getByRole("textbox", { name: "Radius" });
  await radius.fill("1,500 mm");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/without a comma/);
  await radius.fill("1,5 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(server)).toEqual(["Fillet 1"]);
  expect(JSON.stringify(server.features.at(-1))).toContain('"1.5 mm"');
});

it("takes no click for an answer about a doubtful size, only a new Enter", async () => {
  await using panel = await open();
  const { screen, server, viewer } = panel;
  const add = screen.getByRole("form").getByRole("button", { name: "Add fillet" });
  const doubt = screen.getByText(/^Onshape may not understand 3 mm mm/);
  await screen.getByRole("button", { name: "Add fillet" }).click();
  await viewer.click({ kind: "edge", id: "KWRB" });
  await screen.getByRole("textbox", { name: "Radius" }).fill("3 mm mm");
  // The second click comes before anyone could read the question that the first one raised.
  await add.dblClick();
  await expect.element(doubt).toBeVisible();
  await add.click();
  await userEvent.keyboard(" ");
  await expect.element(doubt).toBeVisible();
  expect(server.features).toEqual(bracket);
  // The clicks left the focus on the button, and Enter answers from there too.
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(server)).toEqual(["Fillet 1"]);
});

it("adds a feature by a click when nothing about it is in doubt", async () => {
  await using panel = await open();
  const { screen, server, viewer } = panel;
  await screen.getByRole("button", { name: "Add fillet" }).click();
  await viewer.click({ kind: "edge", id: "KWRB" });
  await screen.getByRole("form").getByRole("button", { name: "Add fillet" }).dblClick();
  await expect.poll(() => addedNames(server)).toEqual(["Fillet 1"]);
  expect(server.revision).toBe(2);
});

it("replaces a size the agent changed only after Enter confirms it", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  const chat = panel.screen.getByRole("textbox", { name: "Chat" });
  const saved = () => expressionIn(panel.server.features, BORE, "holeDiameterV3");
  await userEvent.fill(size, "9 mm");
  await act(() => panel.server.save("agent", change(bracket, BORE, "holeDiameterV3", "12 mm")));
  await userEvent.keyboard("{Enter}");
  await expect
    .element(panel.screen.getByRole("alert"))
    .toHaveTextContent("This changed to 12 mm while you were typing. Press Enter to replace it.");
  // Leaving the field is no answer to that, however often.
  await chat.click();
  await size.click();
  await chat.click();
  await expect.element(size).toHaveValue("9 mm");
  expect(saved()).toBe("12 mm");
  expect(panel.server.revision).toBe(2);
  await size.click();
  await userEvent.keyboard("{Enter}");
  await expect.poll(saved).toBe("9 mm");
});

it("reports each size truthfully when its field closes during a save", async () => {
  using toast = vi.spyOn(toastManager, "add");
  const lost = () => toast.mock.calls.map(([{ title }]) => title);
  await using panel = await open();
  const saved = () => expressionIn(panel.server.features, BORE, "holeDiameterV3");
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  const hold = () => {
    let letThrough = () => {};
    panel.server.gate = new Promise((resolve) => {
      letThrough = resolve;
    });
    return () => letThrough();
  };

  // A replacement confirmed after the warning is saved, so nothing is lost.
  await panel.viewer.clickFace([BORE]);
  await userEvent.fill(size, "9 mm");
  await act(() => panel.server.save("agent", change(bracket, BORE, "holeDiameterV3", "12 mm")));
  await userEvent.keyboard("{Enter}");
  const letReplacement = hold();
  await userEvent.keyboard("{Enter}");
  await panel.viewer.clickFace([BASE]);
  letReplacement();
  await expect.poll(saved).toBe("9 mm");
  expect(lost()).toEqual([]);

  // The old value typed back while a new one is being saved is a change too.
  await panel.viewer.clickFace([BORE]);
  await expect.element(size).toHaveValue("9 mm");
  const letSize = hold();
  await userEvent.fill(size, "10 mm");
  await userEvent.keyboard("{Enter}");
  await userEvent.fill(size, "9 mm");
  await panel.viewer.clickFace([BASE]);
  letSize();
  await expect.poll(saved).toBe("10 mm");
  expect(lost()).toEqual([
    "Bore Diameter was not saved. The field closed before you pressed Enter.",
  ]);
});

it("keeps a refusal on screen when an earlier edit finishes after it", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  panel.server.late = true;
  await panel.screen.getByRole("button", { name: "Suppress Bore" }).click();
  await expect.poll(() => panel.server.revision).toBe(2);
  panel.server.save("agent", change(panel.server.features, BASE, "depth", "14 mm"));
  await panel.screen.getByRole("button", { name: "Suppress Bore" }).click();
  const refusal = panel.screen.getByText(
    "The draft just changed somewhere else. Check it, then try again.",
  );
  await expect.element(refusal).toBeVisible();
  await act(() => panel.server.deliver("draft", "history"));
  await expect.element(panel.screen.getByRole("button", { name: "Unsuppress Bore" })).toBeVisible();
  await expect.element(refusal).toBeVisible();
});

it("does not restore a version from before a sync that just arrived", async () => {
  await using panel = await open();
  await act(() => panel.server.save("user", change(bracket, BASE, "depth", "14 mm")));
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  await panel.screen.getByRole("button", { name: "Versions" }).click();
  await expect.element(panel.screen.getByText("Base Depth = 14 mm", { exact: true })).toBeVisible();
  // The synced draft is on screen before its new history is.
  panel.server.late = true;
  const synced = change(bracket, BASE, "depth", "99 mm");
  panel.server.sync(synced);
  await act(() => panel.server.deliver("draft"));
  await panel.screen.getByRole("button", { name: "Restore" }).click();
  await act(() => panel.server.deliver("history"));
  await expect
    .element(panel.screen.getByText("That version is no longer in the history."))
    .toBeVisible();
  expect(panel.server.features).toEqual(synced);
});

it("keeps what was typed when the draft changes while it is being saved", async () => {
  await using panel = await open();
  let letThrough = () => {};
  panel.server.gate = new Promise((resolve) => {
    letThrough = resolve;
  });
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await userEvent.fill(size, "9 mm");
  await userEvent.keyboard("{Enter}");
  await act(() => panel.server.save("agent", change(bracket, BASE, "depth", "14 mm")));
  letThrough();
  await expect
    .element(panel.screen.getByRole("alert"))
    .toHaveTextContent("The draft just changed somewhere else. Check it, then try again.");
  await expect.element(size).toHaveValue("9 mm");
  expect(expressionIn(panel.server.features, BASE, "depth")).toBe("14 mm");
});

it("undoes and redoes the names and colors that an agent gave", async () => {
  await page.viewport(900, 700);
  const server = new StandInServer();
  const looks: Looks = [
    {
      madeBy: OnshapeFeatureId.make(BASE),
      nth: 0,
      name: "Tower bracket",
      color: [1, 2, 3],
      given: { count: 1, min: [0, 0, 0], max: [1, 1, 1] },
    },
  ];
  await act(() => server.save("agent", server.features, server.values, looks));
  await using screen = await render(<Panel server={server} viewer={new StandInViewer()} />);
  await screen.getByRole("button", { name: "Undo: Names and colors of parts" }).click();
  await expect.poll(() => server.looks).toEqual([]);
  await screen.getByRole("button", { name: "Redo: Names and colors of parts" }).click();
  await expect.poll(() => server.looks).toEqual(looks);
  expect(server.features).toEqual(bracket);
});

it("undoes your edit and the agent's by name, also after a reload", async () => {
  await page.viewport(900, 700);
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await act(() => {
    server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm"));
    server.save("agent", change(server.features, BASE, "depth", "14 mm"));
  });
  {
    await using screen = await render(<Panel server={server} viewer={viewer} />);
    await screen.getByRole("button", { name: "Undo: Base Depth = 14 mm" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" }))
      .toBeEnabled();
    expect(expressionIn(server.features, BASE, "depth")).toBe("#thk");
  }
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await expect
    .element(screen.getByRole("button", { name: "Redo: Base Depth = 14 mm" }))
    .toBeEnabled();
  await screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Undo", exact: true }))
    .toHaveAttribute("aria-disabled", "true");
  expect(server.features).toEqual(bracket);

  // Two quick presses are two steps.
  await screen
    .getByRole("button", { name: "Model", exact: true })
    .click({ position: { x: 700, y: 60 } });
  await userEvent.keyboard(
    "{Control>}{Shift>}z{/Shift}{/Control}{Control>}{Shift>}z{/Shift}{/Control}",
  );
  await expect.poll(() => expressionIn(server.features, BASE, "depth")).toBe("14 mm");
  expect(expressionIn(server.features, BORE, "holeDiameterV3")).toBe("9 mm");
});

it("T8 undoes and redoes nothing by key while the draft is locked", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await act(() => {
    server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm"));
    server.save("agent", change(server.features, BASE, "depth", "14 mm"));
  });
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: "Undo: Base Depth = 14 mm" }).click();
  const undo = screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" });
  const redo = screen.getByRole("button", { name: "Redo: Base Depth = 14 mm" });
  await expect.element(undo).toBeEnabled();
  await expect.element(redo).toBeEnabled();
  const { features } = server;

  await screen.rerender(<Panel readOnly server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: "Model", exact: true }).click();
  await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(server.features).toBe(features);
  // Both were there to be used, and are again.
  await screen.rerender(<Panel server={server} viewer={viewer} />);
  await expect.element(undo).toBeEnabled();
  await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  await expect.poll(() => expressionIn(server.features, BASE, "depth")).toBe("14 mm");
});

it("stops undo where the kept history ends, and still offers the synced version", async () => {
  await using panel = await open();
  panel.server.oldestKept = 4;
  await act(() => {
    for (const size of ["9 mm", "10 mm", "11 mm", "12 mm"]) {
      panel.server.save("user", change(bracket, BORE, "holeDiameterV3", size));
    }
  });
  const undo = panel.screen.getByRole("button", { name: /^Undo/ });
  await expect.element(undo).toHaveTextContent("Undo: Bore Diameter = 12 mm");
  await undo.click();
  await expect.element(undo).toHaveAttribute("aria-disabled", "true");
  expect(expressionIn(panel.server.features, BORE, "holeDiameterV3")).toBe("11 mm");
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  await panel.screen.getByRole("button", { name: "Versions" }).click();
  await expect.element(panel.screen.getByText("Earlier edits")).toBeVisible();
  await panel.screen.getByRole("button", { name: "Restore" }).last().click();
  await expect.poll(() => panel.server.features).toEqual(bracket);
});

it("follows the server's undo pointer where the kept versions alone would mislead", async () => {
  await using panel = await open();
  panel.server.oldestKept = 4;
  await act(() => {
    for (const size of ["9 mm", "10 mm", "9 mm"]) {
      panel.server.save("user", change(bracket, BORE, "holeDiameterV3", size));
    }
  });
  // Only versions 4 and 1 are left, and 4 was an undo back to the first edit after 1.
  await expect
    .poll(() => panel.server.state.history.map(({ revision }) => revision))
    .toEqual([4, 1]);
  await panel.screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" }).click();
  await expect.poll(() => panel.server.features).toEqual(bracket);
});

it("leaves undo in a text box to the text box", async () => {
  await using panel = await open();
  await act(() => panel.server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm")));
  await expect.element(panel.screen.getByRole("button", { name: /^Undo: Bore/ })).toBeEnabled();
  const { features } = panel.server;
  await panel.screen.getByRole("textbox", { name: "Chat" }).click();
  await userEvent.keyboard("a{Control>}z{/Control}");
  await panel.viewer.clickFace([BORE]);
  await userEvent.keyboard("7{Control>}z{/Control}{Escape}");
  expect(panel.server.features).toBe(features);
});

it("undoes a size that was just saved while its field still has focus", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  await userEvent.keyboard("9{Enter}");
  await expect.element(panel.screen.getByRole("button", { name: /^Undo: Bore/ })).toBeEnabled();
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.poll(() => panel.server.features).toEqual(bracket);
});

it("lets go of what is picked on Escape, one thing at a time, and then gives Escape away", async () => {
  await using panel = await open();
  const used: Array<boolean> = [];
  const listen = (event: KeyboardEvent) => used.push(event.defaultPrevented);
  window.addEventListener("keydown", listen);
  onTestFinished(() => window.removeEventListener("keydown", listen));
  const bore = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await panel.viewer.clickFace([BORE]);
  // What is typed goes first.
  await bore.fill("7");
  await userEvent.keyboard("{Escape}");
  await expect.element(bore).toHaveValue("8 mm");
  used.length = 0;
  await userEvent.keyboard("{Escape}");
  await expect.element(bore).not.toBeInTheDocument();
  expect(panel.viewer.selected).toEqual([]);

  // From the list, which stays open.
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  const row = panel.screen.getByRole("button", { name: /^Bore ⌀/ });
  await row.click();
  await expect.element(row).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(row).toHaveAttribute("aria-expanded", "false");
  expect(panel.viewer.selected).toEqual([]);
  // Nothing is left to close, so the rest of the app can have it.
  await userEvent.keyboard("{Escape}");
  await expect.element(row).toBeVisible();
  expect(used).toEqual([true, true, false]);
  expect(panel.server.features).toEqual(bracket);

  // A feature that was deleted is no pick any more.
  const fillet = panel.screen.getByRole("button", { name: /^Root fillet/ });
  await fillet.click();
  expect(panel.viewer.selected).not.toEqual([]);
  await panel.screen.getByRole("button", { name: "Delete Root fillet" }).click();
  await expect.element(fillet).not.toBeInTheDocument();
  expect(panel.viewer.selected).toEqual([]);
  await userEvent.keyboard("{Escape}");
  expect(used).toEqual([true, true, false, false]);

  // With a tool open, its own picks are lit again.
  await panel.screen.getByRole("button", { name: "Add fillet" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWFB" });
  const pattern = panel.screen.getByRole("button", { name: /^Drill pattern/ });
  await pattern.click();
  expect(panel.viewer.selected).not.toEqual(["KWFB"]);
  await panel.screen.getByRole("button", { name: "Delete Drill pattern" }).click();
  await expect.element(pattern).not.toBeInTheDocument();
  await expect.poll(() => panel.viewer.selected).toEqual(["KWFB"]);
});

it("says what was not saved when its field goes away", async () => {
  using toast = vi.spyOn(toastManager, "add");
  const lost = () => toast.mock.calls.map(([{ title }]) => title);
  await using panel = await open();
  await panel.viewer.clickFace([BASE]);
  await userEvent.keyboard("{Control>}a{/Control}12{Enter}");
  await panel.viewer.clickFace([BORE]);
  await expect
    .poll(lost)
    .toEqual(["Base Depth was not saved. Add a unit, such as 6 mm or 0.25 in."]);

  // The agent deletes the feature under a half-typed size.
  await userEvent.keyboard("9");
  await act(() =>
    panel.server.save(
      "agent",
      bracket.filter(({ featureId }) => featureId !== BORE),
    ),
  );
  await expect
    .poll(() => lost().at(-1))
    .toBe("Bore Diameter was not saved. The field closed before you pressed Enter.");

  // The same, while an earlier size is still being saved.
  await act(() => panel.server.save("user", bracket));
  await panel.viewer.clickFace([BORE]);
  panel.server.gate = new Promise(() => {});
  await userEvent.keyboard("9{Enter}");
  await userEvent.keyboard("{Control>}a{/Control}11 mm");
  const before = lost().length;
  await act(() =>
    panel.server.save(
      "agent",
      bracket.filter(({ featureId }) => featureId !== BORE),
    ),
  );
  await expect.poll(() => lost().length).toBe(before + 1);
});

it("says what was not saved when the server refuses it after its field is gone", async () => {
  using toast = vi.spyOn(toastManager, "add");
  const lost = () => toast.mock.calls.map(([{ title }]) => title);
  await using panel = await open();
  await panel.viewer.clickFace([BASE]);
  let letThrough = () => {};
  panel.server.gate = new Promise((resolve) => {
    letThrough = resolve;
  });
  await userEvent.keyboard("{Control>}a{/Control}9 mm{Enter}");
  await panel.viewer.clickFace([BOSS]);
  await act(() =>
    panel.server.save("agent", change(panel.server.features, BASE, "depth", "14 mm")),
  );
  letThrough();
  await expect
    .poll(() => lost().at(-1))
    .toBe(
      "Base Depth was not saved. The draft just changed somewhere else. Check it, then try again.",
    );
});

it("keeps a picked feature selected when its exact preview replaces the local model", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await viewer.clickFace([BORE]);
  const bore = screen.getByRole("textbox", { name: "Bore Diameter" });
  await expect.element(bore).toBeVisible();
  const preview = {
    _tag: "ready",
    draftRevision: 1,
    batchId: batchOf(server, { _tag: "ready-to-merge", problems: [] }, {}).batchId,
    modelId: "exact",
    featureIds: {},
  } as const;
  await screen.rerender(<Panel server={server} viewer={null} shows={preview} />);
  await screen.rerender(<Panel server={server} viewer={viewer} shows={preview} />);
  await expect.element(bore).toBeVisible();
  expect(viewer.selected).toEqual([BORE]);
  await viewer.clickFace([BORE]);
  const local = rebuiltHere(server);
  await screen.rerender(<Panel server={server} viewer={null} shows={local} />);
  await screen.rerender(<Panel server={server} viewer={viewer} shows={local} />);
  await expect.element(bore).toBeVisible();
  expect(viewer.selected).toEqual([BORE]);
});

it("takes focus only for a click on the model", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await using screen = await render(<Panel readOnly server={server} viewer={viewer} />);
  await viewer.clickFace([BORE]);
  const chat = screen.getByRole("textbox", { name: "Chat" });
  await chat.click();
  await userEvent.keyboard("make it ");
  await screen.rerender(<Panel server={server} viewer={viewer} />);
  await expect.element(screen.getByRole("textbox", { name: "Bore Diameter" })).toBeVisible();
  await userEvent.keyboard("25 wide");
  // The model reloads.
  await screen.rerender(<Panel server={server} viewer={null} />);
  await screen.rerender(<Panel server={server} viewer={viewer} />);
  await userEvent.keyboard(", then stop");
  await expect.element(chat).toHaveValue("make it 25 wide, then stop");
  expect(server.features).toEqual(bracket);
});

it("saves a second size typed while the first is still being saved", async () => {
  await using panel = await open();
  let letThrough = () => {};
  panel.server.gate = new Promise((resolve) => {
    letThrough = resolve;
  });
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await userEvent.fill(size, "9 mm");
  await userEvent.keyboard("{Enter}");
  await userEvent.fill(size, "12 mm");
  await panel.screen.getByRole("textbox", { name: "Chat" }).click();
  letThrough();
  await expect
    .poll(() => expressionIn(panel.server.features, BORE, "holeDiameterV3"))
    .toBe("12 mm");
  expect(panel.server.revision).toBe(3);
  await expect.element(size).toHaveValue("12 mm");
  await expect.element(panel.screen.getByRole("alert")).not.toBeInTheDocument();
});

it("builds on its own last save while the screen is still behind", async () => {
  await using panel = await open();
  panel.server.late = true;
  await panel.viewer.clickFace([BORE]);
  await userEvent.keyboard("9{Enter}");
  await expect.poll(() => panel.server.revision).toBe(2);
  // Nothing has been delivered. Saving a size and then deleting is still two edits that both land.
  await panel.screen.getByRole("button", { name: "Suppress Bore" }).click();
  await expect.poll(() => panel.server.revision).toBe(3);
  const bore = panel.server.features.find(({ featureId }) => featureId === BORE);
  expect(bore?.suppressed).toBe(true);
  expect(expressionIn(panel.server.features, BORE, "holeDiameterV3")).toBe("9 mm");
});

it("does not name a face on its own last change while the screen is still behind", async () => {
  await using panel = await openWithChat();
  const { screen, server, viewer } = panel;
  server.late = true;
  await viewer.clickFace([BORE]);
  await screen.getByRole("button", { name: "Suppress Bore" }).click();
  await expect.poll(() => server.revision).toBe(2);
  // The rebuild of it is here before the draft is.
  const name = { face: "the top", part: "the plate" };
  const built: CadLocalResult = {
    ...rebuiltHere(server),
    draftRevision: 2,
    syncedFaces: [{ faceId: "JXK", ...name }],
  };
  await screen.rerender(panel.panel({ built }));
  await screen.getByRole("button", { name: "Add hole" }).click();
  await viewer.click({ id: "JXK", normal: [0, 0, 1], point: [0.02, 0.01, 0.012] });
  await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.revision).toBe(3);
  const saved = JSON.stringify(server.features.slice(-2));
  expect(saved).toContain('"deterministicIds":["JXK"]');
  expect(saved).not.toContain(name.face);
});

it("undoes only once the version list has caught up, then keeps focus for the next undo", async () => {
  await using panel = await open();
  await act(() => {
    panel.server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm"));
    panel.server.save("agent", change(panel.server.features, BASE, "depth", "14 mm"));
  });
  panel.server.late = true;
  const undo = panel.screen.getByRole("button", { name: /^Undo/ });
  await expect.element(undo).toHaveTextContent("Undo: Base Depth = 14 mm");
  (undo.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => panel.server.revision).toBe(4);
  await act(() => panel.server.deliver("draft"));
  await userEvent.keyboard("{Enter}");
  expect(panel.server.revision).toBe(4);
  await act(() => panel.server.deliver("history"));
  await expect.poll(() => panel.server.revision).toBe(5);
  expect(panel.server.features).toEqual(bracket);
  await expect.element(undo).toHaveFocus();
});

it("never undoes into another thread's version", async () => {
  await page.viewport(900, 700);
  const [first, second] = [new StandInServer(), new StandInServer()];
  const viewer = new StandInViewer();
  await act(() => {
    first.save("user", bracket.slice(0, 3));
    first.save("user", bracket.slice(0, 2));
    second.save("user", bracket.slice(0, 9));
    second.save("user", bracket.slice(0, 8));
  });
  await using screen = await render(<Panel server={first} thread="thread-1" viewer={viewer} />);
  await expect.element(screen.getByRole("button", { name: /^Undo: Delete/ })).toBeEnabled();
  await screen.rerender(<Panel server={second} thread="thread-2" viewer={viewer} />);
  await screen.getByRole("button", { name: /^Undo: Delete/ }).click();
  await expect.poll(() => second.features).toEqual(bracket.slice(0, 9));
});

it("lights nothing up in the next thread, and its own selection again when the model returns", async () => {
  await page.viewport(900, 700);
  const [first, second] = [new StandInServer(), new StandInServer()];
  const viewer = new StandInViewer();
  await using screen = await render(<Panel server={first} thread="thread-1" viewer={viewer} />);
  await viewer.clickFace([BORE]);
  expect(viewer.selected).toEqual(["JUC"]);
  await screen.rerender(<Panel server={second} thread="thread-2" viewer={viewer} />);
  expect(viewer.selected).toEqual([]);

  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Bore ⌀/ }).click();
  expect(viewer.selected).toEqual([BORE]);
  await screen.rerender(<Panel server={second} thread="thread-2" viewer={null} />);
  expect(viewer.selected).toEqual([]);
  await screen.rerender(<Panel server={second} thread="thread-2" viewer={viewer} />);
  expect(viewer.selected).toEqual([BORE]);
});

it("restores an earlier version as a step of its own", async () => {
  await using panel = await open();
  await act(() => {
    panel.server.save("agent", bracket.slice(0, -3));
    panel.server.save("user", bracket.slice(0, -4));
  });
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  await panel.screen.getByRole("button", { name: "Versions" }).click();
  await expect.element(panel.screen.getByText("Synced from Onshape")).toBeVisible();
  const changes = panel.screen.getByRole("img", { name: "3 changes" });
  await expect.element(changes).toHaveTextContent("3");
  await userEvent.keyboard("{Tab}{Tab}");
  await expect.element(changes).toHaveFocus();
  await expect.element(page.getByText("3 changes", { exact: true })).toBeVisible();
  await panel.screen.getByRole("button", { name: "Restore" }).last().click();
  await expect.poll(() => panel.server.features).toEqual(bracket);
  await expect.element(panel.screen.getByRole("button", { name: "Undo: 4 changes" })).toBeEnabled();
});

it("navigates the feature, variable and version controls from the keyboard", async () => {
  await using panel = await openVariables();
  const list = panel.screen.getByRole("region", { name: "Features and variables" });
  const tab = (name: string) => list.getByRole("button", { name, exact: true });
  await expect.element(tab("Variables")).toHaveAttribute("aria-pressed", "true");
  await list.screenshot({ path: "__screenshots__/cad-panel/variables.png" });
  await userEvent.keyboard("{ArrowLeft}{Enter}");
  await expect.element(tab("Features")).toHaveAttribute("aria-pressed", "true");
  await list.getByRole("button", { name: /^Boss\b(?! sketch)/ }).click();
  await expect.element(tab("Delete Boss").getByText("Delete", { exact: true })).toBeVisible();
  await list.screenshot({ path: "__screenshots__/cad-panel/features.png" });
  await tab("Versions").click();
  await expect.element(tab("Versions")).toHaveAttribute("aria-pressed", "true");
  await tab("Close").click();
  await expect.element(list).not.toBeInTheDocument();
});

it("keeps all three lists and Close in reach on touch screens", async ({ onTestFinished }) => {
  await using panel = await openVariables();
  const touch = (enabled: boolean) =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  await touch(true);
  onTestFinished(async () => {
    await touch(false);
  });
  const list = panel.screen.getByRole("region", { name: "Features and variables" });
  for (const name of ["Versions", "Variables", "Features", "Close"]) {
    const control = list.getByRole("button", { name, exact: true });
    await expect.element(control).toBeInViewport({ ratio: 1 });
    await vi.waitFor(() => {
      const { width, height } = control.element().getBoundingClientRect();
      expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
    });
    await control.click();
    if (name !== "Close") await expect.element(control).toHaveAttribute("aria-pressed", "true");
  }
  await expect.element(list).not.toBeInTheDocument();
});

it("warns before deleting a feature others use, and deletes a free one at once", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  await panel.screen.getByRole("button", { name: /^Boss\b(?! sketch)/ }).click();
  await panel.screen.getByRole("button", { name: "Delete Boss" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByText(/rebuild: Bore point, Bore, Root fillet\./)).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(panel.server.features).toEqual(bracket);

  await panel.screen.getByRole("button", { name: /^Root fillet/ }).click();
  await panel.screen.getByRole("button", { name: "Delete Root fillet" }).click();
  await expect.poll(() => panel.server.features.length).toBe(bracket.length - 1);
});

it("says when nobody knows who made a face, and offers both makers of a merged one", async () => {
  await using panel = await open();
  await panel.viewer.clickFace();
  await expect
    .element(panel.screen.getByText("Not known which feature made this face"))
    .toBeVisible();
  await expect
    .element(panel.screen.getByRole("textbox", { name: /Diameter|Depth/ }))
    .not.toBeInTheDocument();

  await panel.viewer.clickFace([BASE, BOSS]);
  await expect.element(panel.screen.getByRole("textbox", { name: "Base Depth" })).toBeVisible();
  await panel.screen.getByRole("button", { name: "Boss", exact: true }).click();
  await expect.element(panel.screen.getByRole("textbox", { name: "Boss Depth" })).toBeVisible();
});

it("moves a size with the model and hides it behind the camera without losing it", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await userEvent.fill(size, "9 mm");
  const field = size.element();
  const left = () => field.getBoundingClientRect().left;
  const before = left();
  panel.viewer.turnTo({ x: 360, y: 200 });
  expect(left() - before).toBeCloseTo(60, 0);
  panel.viewer.turnTo(null);
  expect(getComputedStyle(field).visibility).toBe("hidden");
  panel.viewer.turnTo({ x: 300, y: 200 });
  await expect.element(size).toHaveValue("9 mm");
});

it("says where to change what a configuration sets, beside the sizes to type", async () => {
  await using panel = await open();
  /** The input anywhere in the feature, as Onshape sends it when the configuration sets it. */
  const configured = (
    feature: (typeof bracket)[number],
    parameterId: string,
  ): (typeof bracket)[number] =>
    JSON.parse(JSON.stringify(feature), (_, value) =>
      value?.parameterId !== parameterId
        ? value
        : {
            btType: "BTMParameterConfigured-2222",
            parameterId,
            configurationParameterId: "List_size",
            values: [{ enumValue: "Default", value }],
          },
    );
  const inputs: Record<string, string> = {
    "Corner fillet": "radius",
    Bore: "tappedDepthV3",
    "Drill sketch": "length",
  };
  const note = panel.screen.getByText(
    "The configuration sets part of this feature. Change that in Onshape.",
  );
  const none = panel.screen.getByText("This feature has no sizes to type.");
  const row = (name: RegExp) => panel.screen.getByRole("button", { name });
  await row(/\d+ features/).click();
  await row(/^Corner fillet/).click();
  await expect.element(panel.screen.getByRole("textbox", { name: /^Corner fillet/ })).toBeVisible();
  await expect.element(note).not.toBeInTheDocument();
  await act(() =>
    panel.server.save(
      "user",
      bracket.map((feature) => {
        const input = inputs[feature.name];
        return input === undefined ? feature : configured(feature, input);
      }),
    ),
  );
  await expect.element(note).toBeVisible();
  await expect.element(none).not.toBeInTheDocument();
  await expect
    .element(panel.screen.getByRole("textbox", { name: /^Corner fillet/ }))
    .not.toBeInTheDocument();
  // A dimension of a sketch is further inside.
  await row(/^Drill sketch/).click();
  await expect.element(note).toBeVisible();
  // One without a configuration, and one that has both.
  await row(/^Bore point/).click();
  await expect.element(none).toBeVisible();
  await expect.element(note).not.toBeInTheDocument();
  await row(/^Bore ⌀/).click();
  await expect.element(panel.screen.getByRole("textbox", { name: "Bore Diameter" })).toBeVisible();
  await expect.element(note).toBeVisible();
});

it("allows no edits while a batch is running", async () => {
  await using panel = await open(true);
  await act(() => panel.server.save("agent", change(bracket, BORE, "holeDiameterV3", "9 mm")));
  await panel.viewer.clickFace([BORE]);
  await expect.element(panel.screen.getByText("9 mm", { exact: true })).toBeVisible();
  await expect.element(panel.screen.getByRole("button", { name: "Delete Bore" })).toBeDisabled();
  await expect
    .element(panel.screen.getByRole("button", { name: /^Undo/ }))
    .toHaveAttribute("aria-disabled", "true");
  expect(panel.screen.container.querySelector("input")).toBeNull();
});

const addedNames = (server: StandInServer) =>
  server.features.slice(bracket.length).map(({ name }) => name);

it("adds a hole where the face was clicked, as one step, once nothing is missing", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: "Add hole" }).click();
  await expect
    .element(panel.screen.getByText("Click a flat face where the hole goes."))
    .toBeVisible();
  await panel.viewer.click({ point: [0.02, 0.01, 0.012], normal: [0, 0, 1] });
  const form = panel.screen.getByRole("form", { name: "Add hole" });
  // It starts from the last hole's size, ready to type over.
  await expect.element(form.getByRole("textbox", { name: "Diameter" })).toHaveFocus();
  await expect.element(form.getByRole("textbox", { name: "Diameter" })).toHaveValue("8 mm");
  await form.getByRole("button", { name: "Blind" }).click();
  await form.getByRole("textbox", { name: "Diameter" }).fill("5 mm");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(form.getByRole("alert"))
    .toHaveTextContent("Type a depth, or drill through.");
  expect(panel.server.features).toEqual(bracket);

  await form.getByRole("textbox", { name: "Depth" }).fill("4 mm");
  // Key by key, as a person types.
  const across = form.getByRole("textbox", { name: "Across, from the origin" });
  await across.click();
  await userEvent.keyboard("25 mm");
  await expect.element(across).toHaveValue("25 mm");
  // On the way to `12 mm` the text reads `12 m`, which is nowhere near the screen.
  await userEvent.keyboard("{Control>}a{/Control}12 mm");
  await expect.element(across).toHaveFocus();
  await expect.element(across).toHaveValue("12 mm");
  await userEvent.keyboard("{Control>}a{/Control}25 mm");
  await expect.element(form.getByRole("textbox", { name: "Diameter" })).toHaveValue("5 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(panel.server)).toEqual(["Hole 1 point", "Hole 1"]);
  expect(panel.server.revision).toBe(2);
  expect(JSON.stringify(panel.server.features.at(-2))).toContain('"x":0.025,"y":0.01');
  await expect.element(form).not.toBeInTheDocument();
  // The list shows it, because the model cannot yet.
  await expect.element(panel.screen.getByRole("button", { name: /^Hole 1 ⌀/ })).toHaveFocus();
  await expect
    .element(panel.screen.getByText("Not on the model yet. It appears after you send."))
    .not.toBeInTheDocument();
  await expect
    .element(panel.screen.getByRole("button", { name: "Undo: Add Hole 1" }))
    .toBeVisible();
  // The hole and its point go together too, which is the version before, so it counts as an undo.
  await panel.screen.getByRole("button", { name: "Delete Hole 1", exact: true }).click();
  await expect.poll(() => addedNames(panel.server)).toEqual([]);
  await expect
    .element(panel.screen.getByRole("button", { name: "Redo: Add Hole 1" }))
    .toBeVisible();
});

it("collects edges for a fillet instead of opening their sizes, and drops them on Escape", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: "Add fillet" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWFB" });
  await panel.viewer.click({ kind: "edge", id: "KWRB" });
  await panel.viewer.click({ id: "JUC", featureIds: [BORE] });
  await panel.viewer.click({ kind: "edge", id: "KWFB" });
  expect(panel.viewer.selected).toEqual(["KWRB", "JUC"]);
  await expect.element(panel.screen.getByText(/^2 picked\./)).toBeVisible();
  // A click on nothing changes nothing, so both stay lit.
  await panel.viewer.click(null);
  expect(panel.viewer.selected).toEqual(["KWRB", "JUC"]);
  await expect
    .element(panel.screen.getByRole("textbox", { name: "Bore Diameter" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(panel.viewer.selected).toEqual([]);
  expect(panel.server.features).toEqual(bracket);

  // The face already picked is the tool's first pick.
  await panel.viewer.click({ id: "JUC", featureIds: [BORE] });
  await panel.screen.getByRole("button", { name: "Add chamfer" }).click();
  await panel.screen.getByRole("textbox", { name: "Distance" }).fill("1 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(panel.server)).toEqual(["Chamfer 1"]);
  expect(JSON.stringify(panel.server.features.at(-1))).toContain('"deterministicIds":["JUC"]');
});

it("refuses a slanted face for a hole and keeps the tool on", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: "Add hole" }).click();
  await panel.viewer.click({ normal: [0, 0.6, 0.8] });
  await expect.element(panel.screen.getByText(/This one is slanted\./)).toBeVisible();
  await panel.viewer.click({ normal: [0, -1, 0] });
  await expect.element(panel.screen.getByRole("form", { name: "Add hole" })).toBeVisible();
});

it("saves the position it shows after a refused save", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: "Add hole" }).click();
  await panel.viewer.click({ point: [0.02, 0.01, 0.012], normal: [0, 0, 1] });
  // A curved face is refused, and the flat one stays the pick.
  await panel.viewer.click({ id: "CURVED", normal: null });
  expect(panel.viewer.selected).toEqual(["JXK"]);
  const letThrough = holdSaves(panel.server);
  const across = panel.screen.getByRole("textbox", { name: "Across, from the origin" });
  await across.click();
  await userEvent.keyboard("{Enter}30 mm");
  await act(() => panel.server.save("agent", change(bracket, BASE, "depth", "14 mm")));
  letThrough();
  await expect
    .element(panel.screen.getByRole("alert"))
    .toHaveTextContent("The draft just changed somewhere else. Check it, then try again.");
  await expect.element(across).toHaveValue("20 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(panel.server)).toEqual(["Hole 1 point", "Hole 1"]);
  expect(JSON.stringify(panel.server.features.at(-2))).toContain('"x":0.02,"y":0.01');
});

it("deletes one of two new holes without asking about the other", async () => {
  await using panel = await open();
  for (const point of [[0.02, 0.01, 0.012] as const, [-0.02, 0.01, 0.012] as const]) {
    await panel.screen.getByRole("button", { name: "Add hole" }).click();
    await panel.viewer.click({ point, normal: [0, 0, 1] });
    const count = addedNames(panel.server).length;
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => addedNames(panel.server).length).toBe(count + 2);
    await expect.element(panel.screen.getByRole("form")).not.toBeInTheDocument();
  }
  await panel.screen.getByRole("button", { name: /^Hole 1 ⌀/ }).click();
  await panel.screen.getByRole("button", { name: "Delete Hole 1", exact: true }).click();
  await expect.poll(() => addedNames(panel.server)).toEqual(["Hole 2 point", "Hole 2"]);
});

it("keeps the inputs of a refused feature, so it can be tried again", async () => {
  await using panel = await open();
  let letThrough = () => {};
  panel.server.gate = new Promise((resolve) => {
    letThrough = resolve;
  });
  await panel.screen.getByRole("button", { name: "Add fillet" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWRB" });
  const radius = panel.screen.getByRole("textbox", { name: "Radius" });
  await radius.fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await act(() => panel.server.save("agent", change(bracket, BASE, "depth", "14 mm")));
  letThrough();
  await expect
    .element(panel.screen.getByRole("alert"))
    .toHaveTextContent("The draft just changed somewhere else. Check it, then try again.");
  await expect.element(radius).toHaveValue("3 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(panel.server)).toEqual(["Fillet 1"]);
  expect(expressionIn(panel.server.features, BASE, "depth")).toBe("14 mm");
});

it("leaves the model to the measure tool while it is on", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: "Add fillet" }).click();
  await screen.rerender(<Panel measuring server={server} viewer={viewer} />);
  await viewer.click({ kind: "edge", id: "KWRB" });
  await viewer.click({ id: "JUC", featureIds: [BORE] });
  // A face picked before measuring is let go as well.
  await screen.rerender(<Panel server={server} viewer={viewer} />);
  await viewer.click({ id: "JUC", featureIds: [BORE] });
  await expect.element(screen.getByRole("textbox", { name: "Bore Diameter" })).toBeVisible();
  await screen.rerender(<Panel measuring server={server} viewer={viewer} />);
  await expect
    .element(screen.getByRole("button", { name: "Add fillet" }))
    .toHaveAttribute("aria-pressed", "false");
  expect(screen.container.querySelector("input")).toBeNull();
});

const makeBatch = Schema.decodeUnknownSync(CadBatch);
const batchOf = (server: StandInServer, state: unknown, featureIds: Record<string, string>) =>
  makeBatch({
    batchId: "batch-1",
    plan: {
      source: { documentId: id, workspaceId: id, elementId: id, microversionId: id },
      draftRevision: server.revision,
      operations: server.features
        .slice(bracket.length)
        .map((feature) => ({ _tag: "add-feature", feature, afterFeatureId: null })),
    },
    state,
    branchWorkspaceId: id,
    checkedAgainst: id,
    checkedBranch: null,
    replacedBranchIds: [],
    featureIds,
    createdAt: savedAt,
  });

function Checks(props: { batch: CadBatch; model: RebuiltModel; longestWaitMs?: number }) {
  const { finished, warning } = useBatchChecks(props.batch, props.model, props.longestWaitMs);
  return (
    <>
      <output>{finished ? "Can merge" : "Waiting"}</output>
      {warning}
    </>
  );
}

it("warns about a hole that Onshape reports as fine but built somewhere else", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: "Add hole" }).click();
  // The front side of the recorded bracket, in meters.
  await viewer.click({ point: [0.01, -0.025, 0.006], normal: [0, -1, 0] });
  await screen.getByRole("textbox", { name: "Diameter" }).fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(server)).toEqual(["Hole 1 point", "Hole 1"]);
  const ready = batchOf(
    server,
    { _tag: "ready-to-merge", problems: [] },
    { [server.features.at(-1)!.featureId]: "FBuiltHole" },
  );

  const measured = vi.spyOn(viewer, "boundsOf");
  // Where a hole from the front belongs, then the sealed pocket Onshape once made and called fine.
  viewer.boxes = { FBuiltHole: { min: [0.0086, -0.025, 0.0045], max: [0.0114, -0.019, 0.0075] } };
  await screen.rerender(<Checks batch={ready} model={viewer} />);
  await expect.poll(() => measured.mock.settledResults.length).toBe(1);
  await act(() => {});
  expect(screen.container.querySelector("[role=alert]")).toBeNull();
  viewer.boxes = { FBuiltHole: { min: [0.0086, 0, 0.0045], max: [0.0114, 0.0069, 0.0075] } };
  await screen.rerender(<Checks batch={{ ...ready }} model={viewer} />);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Not where you clicked: Hole 1. Check before merging.");
  // Onshape would not say what the hole made, which does not mean that it is misplaced.
  viewer.boxes = {};
  await screen.rerender(
    <Checks batch={{ ...ready, batchId: CadBatchId.make("batch-2") }} model={viewer} />,
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Weaver could not check where the new holes landed. Look before merging.");

  // A model that never loads, and one that never answers, hold the merge back only for so long.
  const waiting = screen.getByText("Waiting", { exact: true });
  const canMerge = screen.getByText("Can merge", { exact: true });
  const silent = { boundsOf: () => new Promise<null>(() => {}) };
  for (const [batchId, model] of [
    ["batch-3", null],
    ["batch-4", silent],
  ] as const) {
    const batch = { ...ready, batchId: CadBatchId.make(batchId) };
    await screen.rerender(<Checks batch={batch} model={model} longestWaitMs={2_000} />);
    await expect.element(waiting).toBeVisible();
    await expect.element(canMerge).toBeVisible();
    await expect.element(screen.getByRole("alert")).toMatchTextContent(/could not check/);
  }
  // Without a new hole there is nothing that could not be checked.
  const plan = { ...ready.plan, operations: [] };
  const plain = { ...ready, batchId: CadBatchId.make("batch-5"), plan };
  await screen.rerender(<Checks batch={plain} model={null} longestWaitMs={2_000} />);
  await expect.element(waiting).toBeVisible();
  await expect.element(canMerge).toBeVisible();
  expect(screen.container.querySelector("[role=alert]")).toBeNull();
});

it("avoids a second progress note when a size goes back to what main has", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  server.save("user", change(bracket, BORE, "holeDiameterV3", "9.5 mm"));
  const plan = { operations: draftOperations(bracket, server.features) };
  const built = batchOf(server, { _tag: "ready-to-merge", problems: [] }, {});
  const batch = { ...built, plan: { ...built.plan, ...plan } };
  await using screen = await render(
    <Panel server={server} viewer={viewer} batch={batch} shows="batch" />,
  );
  await viewer.clickFace([BORE]);
  const old = screen.getByText(/still shows the old shape/);
  await expect
    .element(screen.getByRole("textbox", { name: "Bore Diameter" }))
    .toHaveValue("9.5 mm");
  await expect.element(old).not.toBeInTheDocument();
  await act(() => server.save("user", bracket));
  await expect.element(old).not.toBeInTheDocument();
});

it("knows a new hole by a click on the rebuilt model, before and after the next sync", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: "Add hole" }).click();
  await viewer.click({ point: [0.01, -0.025, 0.006], normal: [0, -1, 0] });
  await screen.getByRole("textbox", { name: "Diameter" }).fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => addedNames(server)).toEqual(["Hole 1 point", "Hole 1"]);
  const placeholder = server.features.at(-1)!.featureId;
  const ready = { _tag: "ready-to-merge", problems: [] };
  const draftWithHole = server.features;
  const wrong = screen.getByText(/which the draft deletes/);

  // Onshape calls it by an id of its own, which the draft has never heard of.
  const batch = batchOf(server, ready, { [placeholder]: "FBuiltHole" });
  const preview = {
    _tag: "ready",
    draftRevision: 1,
    batchId: batch.batchId,
    modelId: "exact",
    featureIds: batch.featureIds,
  } as const;
  await screen.rerender(<Panel server={server} viewer={viewer} shows={preview} />);
  await viewer.clickFace(["FBuiltHole"]);
  await expect.element(screen.getByRole("textbox", { name: "Hole 1 Diameter" })).toBeVisible();
  await screen.rerender(<Panel server={server} viewer={viewer} batch={batch} shows="batch" />);
  await viewer.clickFace(["FBuiltHole"]);
  await expect.element(screen.getByText("Hole 1", { exact: true }).first()).toBeVisible();
  await expect.element(wrong).not.toBeInTheDocument();
  // The user is looking at it. After another edit the model is behind again.
  await expect.element(screen.getByText(/Not on the model yet/)).not.toBeInTheDocument();
  await expect.element(screen.getByText(/still shows the old shape/)).not.toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Hole 1 Diameter" }).fill("4 mm");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText(/still shows the old shape/)).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Delete Hole 1" }).click();
  await expect.element(screen.getByText("Made by Hole 1, which the draft deletes")).toBeVisible();
  await act(() => server.save("user", draftWithHole));

  // Once synced, the draft uses Onshape's id too. Here that is the id it already has.
  const synced = batchOf(server, ready, { "an older placeholder": placeholder });
  await screen.rerender(<Panel server={server} viewer={viewer} batch={synced} />);
  await viewer.clickFace([placeholder]);
  await expect.element(screen.getByText("Hole 1", { exact: true }).first()).toBeVisible();
  await expect.element(wrong).not.toBeInTheDocument();
});

it("shows what Onshape found wrong on the feature itself, until the draft changes", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await act(() =>
    server.save("user", [...bracket, { ...bracket.at(-1)!, featureId: NEW, name: "Fillet 9" }]),
  );
  const failed = batchOf(
    server,
    {
      _tag: "failed",
      failure: {
        _tag: "rebuild-failed",
        problems: [
          {
            featureId: "FBuiltFillet",
            name: "Fillet 9",
            featureType: "fillet",
            status: "ERROR",
            reason: "A pick is gone.",
            parameterId: "entities",
            operationIndex: 0,
            brokenBefore: false,
          },
        ],
      },
    },
    { [NEW]: "FBuiltFillet" },
  );
  await using screen = await render(<Panel batch={failed} server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Fillet 9 Has a problem/ }).click();
  await expect.element(screen.getByText("A pick is gone.")).toBeVisible();
  await screen.getByRole("textbox", { name: "Fillet 9 Radius" }).fill("1 mm");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("A pick is gone.")).not.toBeInTheDocument();
});

// Failures: no sign on a feature that fails in Onshape; one on a feature that is fine, or that the user has
// changed since; the sign goes when another feature changes; the reason from a send is hidden behind it.
it("marks a feature that already fails in Onshape, until the user changes it", async () => {
  const server = new StandInServer();
  await page.viewport(900, 700);
  const [root, corner, base] = [bracket.at(-1)!, bracket.at(-2)!, bracket[3]!];
  server.statuses = {
    [root.featureId]: "ERROR",
    [corner.featureId]: "WARNING",
    [base.featureId]: "OK",
  };
  await act(() => server.deliver("draft"));
  await using screen = await render(<Panel server={server} viewer={new StandInViewer()} />);
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  const signs = screen.getByText("Has a problem");
  const row = screen.getByRole("button", { name: /^Root fillet Has a problem/ });
  await expect.element(row).toBeVisible();
  await expect.element(signs).toHaveLength(1);
  const why = screen.getByText(
    "At the last sync, this feature failed in Onshape and was not in the shape.",
  );
  await signs.element().parentElement!.scrollIntoView();
  await userEvent.hover(signs.element().parentElement!);
  await expect.element(why).toBeVisible();
  await userEvent.hover(screen.getByRole("button", { name: "Close" }));
  await expect.element(why).not.toBeInTheDocument();

  // Another feature says nothing about this one.
  await screen.getByRole("button", { name: /^Corner fillet/ }).click();
  await screen.getByRole("textbox", { name: "Corner fillet Radius" }).fill("4 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.revision).toBe(2);
  await row.click();
  await expect.element(why).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/feature-fails-in-onshape.png" });

  await screen.getByRole("textbox", { name: "Root fillet Radius" }).fill("1 mm");
  await userEvent.keyboard("{Enter}");
  await expect.element(why).not.toBeInTheDocument();
  await expect.element(signs).not.toBeInTheDocument();
});

it("goes by what Onshape said of the draft that was sent, as long as that is the draft", async () => {
  const server = new StandInServer();
  await page.viewport(900, 700);
  const [root, corner] = [bracket.at(-1)!, bracket.at(-2)!];
  server.statuses = { [root.featureId]: "ERROR", [corner.featureId]: "ERROR" };
  await act(() => server.deliver("draft"));
  const problem = {
    name: root.name,
    featureId: root.featureId,
    featureType: root.featureType,
    status: "ERROR",
    reason: "The edge is gone.",
    parameterId: null,
    operationIndex: null,
    brokenBefore: true,
  } as const;
  // Something else of the draft has mended the corner.
  const states = [
    { _tag: "failed", failure: { _tag: "rebuild-failed", problems: [problem] } },
    { _tag: "ready-to-merge", problems: [problem] },
  ] as const;
  const viewer = new StandInViewer();
  const shown = (batch: ReturnType<typeof batchOf>) => (
    <Panel batch={batch} server={server} viewer={viewer} />
  );
  await using screen = await render(shown(batchOf(server, states[0], {})));
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Root fillet Has a problem/ }).click();
  const signs = screen.getByText("Has a problem");
  const why = screen.getByText("The edge is gone.");
  // A send can fail before anybody has looked at the corner.
  await expect.element(why).toBeVisible();
  await expect.element(signs).toHaveLength(2);
  await screen.rerender(shown(batchOf(server, states[1], {})));
  await expect.element(signs).toHaveLength(1);
  await expect.element(why).toBeVisible();
  // One that it only warns of may fail as before.
  const warned = {
    ...problem,
    featureId: corner.featureId,
    name: corner.name,
    status: "WARNING",
    brokenBefore: false,
  };
  const warns = { _tag: "ready-to-merge", problems: [problem, warned] };
  await screen.rerender(shown(batchOf(server, warns, {})));
  await expect.element(signs).toHaveLength(2);
  // Onshape has not looked at the next draft.
  await act(() => server.save("agent", [{ ...bracket[0]!, name: "#wide" }, ...bracket.slice(1)]));
  await expect.element(signs).toHaveLength(2);
  await expect.element(screen.getByText(/^At the last sync, this feature failed/)).toBeVisible();
});

const holdSaves = (server: StandInServer) => {
  let letThrough = () => {};
  server.gate = new Promise((resolve) => {
    letThrough = resolve;
  });
  return () => letThrough();
};

it("adds a feature once however often Enter is pressed", async () => {
  await using panel = await open();
  const letThrough = holdSaves(panel.server);
  await panel.screen.getByRole("button", { name: "Extrude a face" }).click();
  await panel.viewer.click({ normal: [0, 0, 1] });
  await panel.screen.getByRole("textbox", { name: "Depth" }).fill("5 mm");
  await userEvent.keyboard("{Enter}{Enter}");
  // A click now cannot be part of what is being saved, so it is not shown as if it were.
  await panel.viewer.click({ id: "JUG", normal: [0, 0, 1] });
  expect(panel.viewer.selected).toEqual(["JXK"]);
  // The screen stays behind after the save, and the form with it.
  panel.server.late = true;
  letThrough();
  await expect.poll(() => panel.server.revision).toBe(2);
  await userEvent.keyboard("{Enter}");
  await act(() => panel.server.deliver("draft", "history"));
  await expect.element(panel.screen.getByRole("button", { name: /^Extrude 1/ })).toBeVisible();
  expect(addedNames(panel.server)).toEqual(["Extrude 1"]);
});

it("leaves the next tool alone when an earlier one finishes saving", async () => {
  await using panel = await open();
  const letThrough = holdSaves(panel.server);
  await panel.screen.getByRole("button", { name: "Add fillet" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWRB" });
  await panel.screen.getByRole("textbox", { name: "Radius" }).fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await panel.screen.getByRole("button", { name: "Add chamfer" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWFB" });
  const distance = panel.screen.getByRole("textbox", { name: "Distance" });
  await distance.fill("1 mm");
  letThrough();
  await expect.poll(() => addedNames(panel.server)).toEqual(["Fillet 1"]);
  await expect
    .element(panel.screen.getByRole("button", { name: "Undo: Add Fillet 1" }))
    .toBeVisible();
  await expect.element(distance).toHaveValue("1 mm");
  await expect.element(distance).toHaveFocus();
});

it("leaves the next thread's picks lit when a save from the last one finishes", async () => {
  await page.viewport(900, 700);
  const [first, second] = [new StandInServer(), new StandInServer()];
  const viewer = new StandInViewer();
  await using screen = await render(<Panel server={first} thread="thread-1" viewer={viewer} />);
  const letThrough = holdSaves(first);
  await screen.getByRole("button", { name: "Add fillet" }).click();
  await viewer.click({ kind: "edge", id: "KWRB" });
  await screen.getByRole("textbox", { name: "Radius" }).fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await screen.rerender(<Panel server={second} thread="thread-2" viewer={viewer} />);
  await screen.getByRole("button", { name: "Add chamfer" }).click();
  await viewer.click({ kind: "edge", id: "KWFB" });
  // The first thread is gone, so its edit stops waiting for the screen only when time runs out.
  {
    using _timers = fakeTimers();
    letThrough();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
  }
  expect(addedNames(first)).toEqual(["Fillet 1"]);
  expect(viewer.selected).toEqual(["KWFB"]);
});

it("keeps a feature picked until its deletion is saved, and when that is refused", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  const fillet = panel.screen.getByRole("button", { name: /^Root fillet/ });
  await fillet.click();
  const lit = panel.viewer.selected;
  const letThrough = holdSaves(panel.server);
  await panel.screen.getByRole("button", { name: "Delete Root fillet" }).click();
  await act(() => panel.server.save("agent", change(bracket, BASE, "depth", "14 mm")));
  letThrough();
  await expect.element(panel.screen.getByText(/The draft just changed somewhere/)).toBeVisible();
  await expect.element(fillet).toHaveAttribute("aria-expanded", "true");
  expect(panel.viewer.selected).toEqual(lit);
});

it("leaves the next thread's picks lit when a deletion from the last one finishes", async () => {
  await page.viewport(900, 700);
  const [first, second] = [new StandInServer(), new StandInServer()];
  const viewer = new StandInViewer();
  await using screen = await render(<Panel server={first} thread="thread-1" viewer={viewer} />);
  const letThrough = holdSaves(first);
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Root fillet/ }).click();
  await screen.getByRole("button", { name: "Delete Root fillet" }).click();
  await screen.rerender(<Panel server={second} thread="thread-2" viewer={viewer} />);
  await viewer.click({ kind: "edge", id: "KWFB" });
  {
    using _timers = fakeTimers();
    letThrough();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
  }
  expect(first.features).toHaveLength(bracket.length - 1);
  expect(viewer.selected).toEqual(["KWFB"]);
});

it("says that a new feature was refused after its thread was left", async () => {
  using toast = vi.spyOn(toastManager, "add");
  await page.viewport(900, 700);
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await using screen = await render(<Panel server={server} thread="thread-1" viewer={viewer} />);
  const letThrough = holdSaves(server);
  await screen.getByRole("button", { name: "Add fillet" }).click();
  await viewer.click({ kind: "edge", id: "KWRB" });
  await screen.getByRole("textbox", { name: "Radius" }).fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await screen.rerender(<Panel server={new StandInServer()} thread="thread-2" viewer={viewer} />);
  server.save("agent", change(bracket, BASE, "depth", "14 mm"));
  letThrough();
  await expect
    .poll(() => toast.mock.calls.map(([{ title }]) => title))
    .toEqual([
      "The new feature was not saved. The draft just changed somewhere else. Check it, then try again.",
    ]);
});

it("keeps the feature chosen in the list lit when a tool is cancelled", async () => {
  await using panel = await open();
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  await panel.screen.getByRole("button", { name: "Add fillet" }).click();
  await panel.viewer.click({ kind: "edge", id: "KWRB" });
  await panel.screen.getByRole("button", { name: /^Bore ⌀/ }).click();
  await panel.screen.getByRole("button", { name: "Cancel" }).click();
  await expect
    .element(panel.screen.getByRole("form", { name: "Add fillet" }))
    .not.toBeInTheDocument();
  expect(panel.viewer.selected).toEqual([BORE]);
});

it("closes a tool for good when a batch starts", async () => {
  const server = new StandInServer();
  const viewer = new StandInViewer();
  await page.viewport(900, 700);
  await using screen = await render(<Panel server={server} viewer={viewer} />);
  await screen.getByRole("button", { name: "Add hole" }).click();
  await viewer.click({ normal: [0, 0, 1] });
  await expect.element(screen.getByRole("form", { name: "Add hole" })).toBeVisible();
  await screen.rerender(<Panel readOnly server={server} viewer={viewer} />);
  expect(viewer.selected).toEqual([]);
  const chat = screen.getByRole("textbox", { name: "Chat" });
  await chat.click();
  await screen.rerender(<Panel server={server} viewer={viewer} />);
  await userEvent.keyboard("7 mm");
  await expect.element(chat).toHaveValue("7 mm");
  await expect.element(screen.getByRole("form", { name: "Add hole" })).not.toBeInTheDocument();
  expect(server.features).toEqual(bracket);
});

const faceInside = (id: string, ...featureIds: ReadonlyArray<string>): CadEditFound => ({
  kind: "face",
  id,
  partId: "JHD",
  featureIds,
});

/** The layer beside a chat box that keeps what it is given. */
const openWithChat = async () => {
  await page.viewport(900, 700);
  const server = new StandInServer();
  const viewer = new StandInViewer();
  const asked: Array<{ record: CadContextRecord; text: string }> = [];
  const chat = { busy: false };
  const composer: Pick<ChatComposerHandle, "addContextAtEnd"> = {
    addContextAtEnd: (record, text) => {
      if (chat.busy) return false;
      // A record outside the schema would make the server refuse the whole message.
      asked.push({ record: decodeCadContext(record), text });
      return true;
    },
  };
  const panel = (props?: Partial<Parameters<typeof Panel>[0]>) => (
    <Panel composer={composer} server={server} viewer={viewer} {...props} />
  );
  const screen = await render(panel());
  return {
    asked,
    chat,
    server,
    viewer,
    screen,
    panel,
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
};

/** Points in these tests are relative to the viewer, including the area under the tools. */
function drawAround(from: ScreenPoint, to: ScreenPoint) {
  const box = page.getByTestId("cad-circle").element().getBoundingClientRect();
  const at = ({ x, y }: ScreenPoint) => ({ x: box.left + x, y: box.top + y });
  return drawOnScreen(at(from), at(to));
}

const AREA = [
  { x: 200, y: 200 },
  { x: 320, y: 300 },
] as const;
const drawnPath = () =>
  document.querySelector("[data-testid=cad-circle] path")?.getAttribute("d") ?? null;

it("puts a circled area and its request in the chat box, with ids and names", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await expect.element(screen.getByText("Draw around part of the model.")).toBeVisible();
  await drawAround(...AREA);
  expect(viewer.areas).toHaveLength(1);
  expect(viewer.areas[0]!.outline).toEqual([
    { x: 200, y: 200 },
    { x: 320, y: 200 },
    { x: 320, y: 300 },
    { x: 200, y: 300 },
  ]);
  const add = screen.getByRole("button", { name: "Add to chat" });
  await expect.element(add).toBeDisabled();
  await act(() =>
    viewer.areas[0]!.answer([
      faceInside("JUC", BORE),
      // Nobody knows who made this one, and its id still counts.
      faceInside("JXK"),
      faceInside("JXO", BOSS, BASE),
      { kind: "edge", id: "KWRB", partId: "JHD", featureIds: [] },
    ]),
  );
  expect(viewer.selected).toEqual(["JUC", "JXK", "JXO", "KWRB"]);
  await expect.element(screen.getByText("Faces: 3, edges: 1")).toBeVisible();
  // The request takes what is typed right after drawing. Shift and Enter start a new line.
  await userEvent.keyboard("Lighten this{Shift>}{Enter}{/Shift}Keep the walls{Enter}");
  expect(asked).toHaveLength(1);
  expect(asked[0]!.text).toBe("Lighten this\nKeep the walls");
  expect(asked[0]!.record).toMatchObject({
    kind: "cad",
    label: "Circled area",
    // Whoever reads the ids later can tell which model they are from.
    source: panel.server.state.draft.manifest!.source,
    features: [
      { featureId: BASE, name: "Base" },
      { featureId: BOSS, name: "Boss" },
      { featureId: BORE, name: "Bore" },
    ],
    faceIds: ["JUC", "JXK", "JXO"],
    edgeIds: ["KWRB"],
    leftOut: 0,
  });
  // The tool is done, and the model takes clicks again.
  await expect.element(add).not.toBeInTheDocument();
  expect(drawnPath()).toBeNull();
  expect(viewer.selected).toEqual([]);
});

/** A flat spot of 20 by 10 mm, in meters as the viewer has it. */
const spotOn = (faceId: string | null, x: number): CadEditSpot => ({
  partId: "JHD",
  faceId,
  isSeeThrough: false,
  middle: [x, 0.0200004, 0.006],
  isMiddleOnIt: true,
  min: [x - 0.01, 0.015, 0.006],
  max: [x + 0.01, 0.025, 0.006],
});

it("tells where an area was circled, in millimeters, and only of the newest one", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  const circle = screen.getByRole("button", { name: "Circle an area to ask about" });
  await circle.click();
  await drawAround(...AREA);
  await drawAround({ x: 400, y: 200 }, { x: 460, y: 260 });
  const cut: CadEditSpot = {
    ...spotOn(null, 0.05),
    isMiddleOnIt: false,
    min: [0.04, 0.015, null],
    max: [0.06, 0.025, null],
  };
  await act(() => viewer.areas[1]!.answer([faceInside("JXO", BOSS)], [spotOn("JXO", 0.03), cut]));
  await act(() => viewer.areas[0]!.answer([faceInside("JUC", BORE)], [spotOn("JUC", 0.01)]));
  await userEvent.keyboard("Too bulky here{Enter}");
  const onIt = { partId: "JHD", isSeeThrough: false, onRobot: [], moreOnRobot: 0 };
  expect(asked[0]!.record.spots).toEqual([
    {
      ...onIt,
      faceId: "JXO",
      middle: [30, 20, 6],
      isMiddleOnIt: true,
      min: [20, 15, 6],
      max: [40, 25, 6],
    },
    {
      ...onIt,
      faceId: null,
      middle: [50, 20, 6],
      isMiddleOnIt: false,
      min: [40, 15, null],
      max: [60, 25, null],
    },
  ]);

  // Without a place the request still goes out, and so it does with more than the message can carry.
  await circle.click();
  await drawAround(...AREA);
  await act(() => viewer.areas[2]!.answer([faceInside("JUC", BORE)]));
  await userEvent.keyboard("{Enter}");
  expect(asked[1]!.record).toMatchObject({ faceIds: ["JUC"] });
  expect(asked[1]!.record).not.toHaveProperty("spots");
  await circle.click();
  await drawAround(...AREA);
  const many = ["F".repeat(65), ..."ABCDEFGH"].map((id) => spotOn(id, 0));
  await act(() => viewer.areas[3]!.answer([faceInside("JUC", BORE)], many));
  await userEvent.keyboard("{Enter}");
  expect(asked[2]!.record.spots!.map(({ faceId }) => faceId)).toEqual([..."ABCDE"]);

  // A click has no outline, so there is no size to tell.
  await viewer.clickFace([BORE]);
  await screen.getByRole("button", { name: "Ask about this" }).click();
  expect(asked[3]!.record).not.toHaveProperty("spots");
});

it("tells where a circled area is on the robot, once for each copy of that very part", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  const { source } = panel.server.state.draft.manifest!;
  const own = { ...source, versionId: null, configuration: "default" };
  /** Turned a quarter around Z, then moved. Column by column. */
  const turned = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0.1, 0.2, 0.3, 1];
  const piece = (id: string, change: Partial<CadAssembly["pieces"][number]> = {}) => ({
    path: ["arm", id],
    name: `Plate <${id}>`,
    kind: "part" as const,
    state: "shown" as const,
    isHidden: false,
    transform: turned,
    shape: { source: 0, partId: "JHD" },
    ...change,
  });
  const robot: CadAssembly = {
    formatVersion: 1,
    name: "Practice robot",
    ref: { ...source, elementId: OnshapeElementId.make("f".repeat(24)) },
    sources: [
      own,
      { ...own, elementId: OnshapeElementId.make("e".repeat(24)) },
      { ...own, versionId: OnshapeVersionId.make("d".repeat(24)) },
      { ...own, configuration: "Length=20" },
    ],
    pieces: [
      piece("other part", { shape: { source: 0, partId: "JKD" } }),
      piece("other tab", { shape: { source: 1, partId: "JHD" } }),
      piece("fixed version", { shape: { source: 2, partId: "JHD" } }),
      piece("other size", { shape: { source: 3, partId: "JHD" } }),
      piece("lost", { state: "lost", shape: null }),
      piece("suppressed", { state: "suppressed" }),
      piece("no place", { transform: null }),
      piece("1"),
      piece("2", { state: "hidden", transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }),
      ...["3", "4", "5"].map((id) => piece(id)),
    ],
  };
  await screen.rerender(panel.panel({ robot }));
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() => viewer.areas[0]!.answer([faceInside("JUC", BORE)], [spotOn("JUC", 0.03)]));
  await userEvent.keyboard("{Enter}");
  expect(asked[0]!.record.spots).toMatchObject([
    {
      middle: [30, 20, 6],
      onRobot: [
        // 30 along X points along Y now, and 20 along Y against X.
        { pieceId: "arm 1", middle: [80, 230, 306] },
        { pieceId: "arm 2", middle: [30, 20, 6] },
        { pieceId: "arm 3", middle: [80, 230, 306] },
      ],
      moreOnRobot: 2,
    },
  ]);
});

it("keeps the request when the chat box is busy", async () => {
  using toast = vi.spyOn(toastManager, "add");
  await using panel = await openWithChat();
  const { asked, chat, screen, viewer } = panel;
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() => viewer.areas[0]!.answer([faceInside("JUC", BORE)]));
  chat.busy = true;
  await userEvent.keyboard("Thicker{Enter}");
  expect(toast.mock.calls.map(([{ title }]) => title)).toEqual(["Unable to add to chat"]);
  await expect.element(screen.getByRole("textbox", { name: "Request" })).toHaveValue("Thicker");
  chat.busy = false;
  await userEvent.keyboard("{Enter}");
  expect(asked.map(({ text }) => text)).toEqual(["Thicker"]);
});

it("uses only the newest area, keeps the request between areas, and ignores a slip", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  // A click is no area.
  await drawAround({ x: 250, y: 250 }, { x: 254, y: 254 });
  expect(viewer.areas).toHaveLength(0);

  await drawAround(...AREA);
  await userEvent.keyboard("Thicker");
  await drawAround({ x: 400, y: 200 }, { x: 460, y: 260 });
  await act(() => viewer.areas[1]!.answer([faceInside("JXO", BOSS)]));
  await act(() => viewer.areas[0]!.answer([faceInside("JUC", BORE)]));
  expect(viewer.selected).toEqual(["JXO"]);
  await drawAround({ x: 250, y: 250 }, { x: 254, y: 254 });
  await userEvent.keyboard(" walls{Enter}");
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ text: "Thicker walls", record: { faceIds: ["JXO"] } });
});

it("does not add an area with nothing in it, or one that could not be read", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() => viewer.areas[0]!.answer([]));
  await expect
    .element(screen.getByText("Nothing in here. Draw around part of the model."))
    .toBeVisible();
  await userEvent.keyboard("Thicker{Enter}");
  await drawAround(...AREA);
  await act(() => viewer.areas[1]!.fail());
  await expect
    .element(screen.getByText("This area could not be read. Draw it again."))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(asked).toEqual([]);
});

it("removes the outline once the model has turned, not when something lights up", async () => {
  await using panel = await openWithChat();
  const { screen, viewer } = panel;
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() => viewer.areas[0]!.answer([faceInside("JUC", BORE)]));
  await act(() => viewer.turnTo(viewer.screen));
  expect(drawnPath()).not.toBe("");
  await act(() => viewer.turnTo({ x: 320, y: 200 }));
  expect(drawnPath()).toBe("");
  // What it found is still what the request is about.
  expect(viewer.selected).toEqual(["JUC"]);
});

it("closes the circle tool, and what it lit up, whenever something else takes the model", async () => {
  await using panel = await openWithChat();
  const { screen, viewer } = panel;
  const circle = screen.getByRole("button", { name: "Circle an area to ask about" });
  const start = async () => {
    await circle.click();
    await drawAround(...AREA);
    await act(() => viewer.areas.at(-1)!.answer([faceInside("JUC", BORE)]));
    expect(viewer.selected).toEqual(["JUC"]);
  };
  const isClosed = async () => {
    await expect.poll(drawnPath).toBeNull();
    expect(viewer.selected).toEqual([]);
  };
  await start();
  await userEvent.keyboard("{Escape}");
  await isClosed();
  await start();
  await circle.click();
  await isClosed();
  await start();
  await screen.getByRole("button", { name: "Add fillet" }).click();
  await isClosed();
  await expect.element(screen.getByText("Click the edges or faces to round.")).toBeVisible();
  await start();
  await screen.rerender(panel.panel({ measuring: true }));
  await isClosed();
  await screen.rerender(panel.panel());

  // Another thread's model must not light up, nor take the late answer.
  await circle.click();
  await drawAround(...AREA);
  await screen.rerender(panel.panel({ server: new StandInServer(), thread: "thread-2" }));
  await act(() => viewer.areas.at(-1)!.answer([faceInside("JUC", BORE)]));
  await isClosed();
  expect(panel.asked).toEqual([]);
  await screen.rerender(panel.panel());

  await start();
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Bore ⌀/ }).click();
  await expect.poll(drawnPath).toBeNull();
  expect(viewer.selected).toEqual([BORE]);
});

it("asks about a picked face, an edge, and a feature in the list", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  const ask = screen.getByRole("button", { name: "Ask about this" });
  await viewer.clickFace([BORE]);
  await ask.click();
  // Nobody knows who made this face.
  await viewer.clickFace([]);
  await ask.click();
  await viewer.click({ kind: "edge", id: "KWRB" });
  await ask.click();
  await viewer.click(null);
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Bore ⌀/ }).click();
  await ask.click();
  const bore = [{ featureId: BORE, name: "Bore" }];
  expect(asked.map(({ record }) => record)).toMatchObject([
    { label: "Face of Bore", features: bore, faceIds: ["JUC"], edgeIds: [] },
    { label: "Face", features: [], faceIds: ["JUC"], edgeIds: [] },
    { label: "Edge", features: [], faceIds: [], edgeIds: ["KWRB"] },
    { label: "Bore", features: bore, faceIds: [], edgeIds: [] },
  ]);
  expect(new Set(asked.map(({ record }) => record.contextId)).size).toBe(4);
});

it("says how much of a large area was left out, and cuts long names", async () => {
  await using panel = await openWithChat();
  const { asked, screen, server, viewer } = panel;
  await act(() =>
    server.save(
      "agent",
      bracket.map((feature) =>
        feature.featureId === BORE ? { ...feature, name: `Bore [${"x".repeat(400)}]` } : feature,
      ),
    ),
  );
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() =>
    viewer.areas[0]!.answer([
      faceInside("JUC", BORE),
      ...Array.from({ length: 149 }, (_, index) => faceInside(`F${index}`, `Gone${index}`)),
    ]),
  );
  await userEvent.keyboard("{Enter}");
  // 150 features and 150 faces, of which 50 and 100 fit.
  expect(asked[0]!.record).toMatchObject({ leftOut: 150 });
  expect(asked[0]!.record.features).toHaveLength(50);
  expect(asked[0]!.record.faceIds).toHaveLength(100);
});

it("leaves out an id the message could not carry, and counts it", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() =>
    viewer.areas[0]!.answer([faceInside("JUC", BORE), faceInside(""), faceInside("F".repeat(65))]),
  );
  await userEvent.keyboard("{Enter}");
  expect(asked[0]!.record).toMatchObject({ faceIds: ["JUC"], leftOut: 2 });
});

it("reads an area drawn faster than the screen follows", async () => {
  await using panel = await openWithChat();
  await panel.screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  const area = document.querySelector<HTMLElement>("[data-testid=cad-circle]")!;
  // Made-up pointers cannot be captured.
  area.setPointerCapture = () => {};
  const at = (type: string, x: number, y: number) =>
    area.dispatchEvent(
      new PointerEvent(type, { bubbles: true, isPrimary: true, clientX: x, clientY: y }),
    );
  await act(() => {
    at("pointerdown", 200, 200);
    at("pointermove", 320, 200);
    at("pointermove", 320, 300);
    at("pointerup", 320, 300);
  });
  expect(panel.viewer.areas.map(({ outline }) => outline.length)).toEqual([3]);
});

it("asks about faces and edges of the synced model only, not of a batch's", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  const circle = screen.getByRole("button", { name: "Circle an area to ask about" });
  const ask = screen.getByRole("button", { name: "Ask about this" });
  await circle.click();
  await screen.rerender(panel.panel({ shows: "batch" }));
  await expect.poll(drawnPath).toBeNull();
  await expect.element(circle).toBeDisabled();
  await viewer.clickFace([BORE]);
  await expect.element(screen.getByRole("textbox", { name: "Bore Diameter" })).toBeVisible();
  await expect.element(ask).not.toBeInTheDocument();
  // A feature is the draft's own, whichever model is on screen.
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Bore ⌀/ }).click();
  await ask.click();
  expect(asked.map(({ record }) => record.label)).toEqual(["Bore"]);
});

it("asks about features only on a part Onshape has never seen", async () => {
  await using panel = await openWithChat();
  const { asked, screen, server, viewer } = panel;
  server.inOnshape = false;
  await act(() => server.deliver("draft"));
  await viewer.clickFace([BORE]);
  await screen.getByRole("button", { name: "Ask about this" }).click();
  expect(asked[0]!.record).toMatchObject({
    source: null,
    features: [{ featureId: BORE }],
    faceIds: [],
    edgeIds: [],
    leftOut: 0,
  });
  await screen.rerender(panel.panel({ shows: rebuiltHere(server) }));
  // There is no Main to choose.
  await screen.getByRole("button", { name: "Add fillet" }).click({ force: true });
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/once this part has been merged there/);
});

const isBore = ({ featureId }: OnshapeFeature) => featureId === BORE;

/** The bracket as this computer rebuilt it, up to and with the bore. */
const rebuiltHere = (server: StandInServer): CadLocalResult => ({
  draftRevision: server.state.draft.revision,
  features: server.features.map(({ featureId }, index, all) => ({
    featureId,
    status: index > all.findIndex(isBore) ? "NOT_BUILT" : "OK",
    message: null,
    parameterId: null,
  })),
  stop: { featureId: null, reason: "not-supported", message: "Not supported." },
  leftOut: [],
  modelId: "rebuilt-here",
});

it("S9 S13 says why a tool is gray, also while there is no shape at all", async () => {
  await using panel = await openWithChat();
  const { screen, server } = panel;
  const tooltip = () => document.querySelector('[data-slot="tooltip-popup"]')?.textContent;
  const hole = screen.getByRole("button", { name: "Add hole" });
  const fillet = screen.getByRole("button", { name: "Add fillet" });
  await screen.rerender(panel.panel({ shows: rebuiltHere(server) }));
  await fillet.hover({ force: true });
  await expect.poll(tooltip).toMatch(/^Add fillet.*Choose Main in the row of shapes/);
  await screen.rerender(<Panel server={server} viewer={null} />);
  await hole.hover({ force: true });
  await expect.poll(tooltip).toMatch(/^Add hole.*There is no shape to use this on yet/);
  await hole.click({ force: true });
  await expect.element(hole).toHaveAttribute("aria-pressed", "false");
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/no shape to use this on/);
});

it("edits sizes on this computer's shape, and lets none of its ids out", async () => {
  await using panel = await openWithChat();
  const { asked, screen, server, viewer } = panel;
  await screen.rerender(panel.panel({ shows: rebuiltHere(server) }));
  for (const name of ["Add fillet", "Add chamfer"]) {
    const off = screen.getByRole("button", { name });
    await expect.element(off).toHaveAttribute("aria-disabled", "true");
    // Forced, because a click otherwise waits until the button is no longer off.
    await off.click({ force: true });
    await expect.element(off).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(screen.getByRole("alert"))
      .toMatchTextContent(/needs a shape from Onshape\. Choose Main in the row of shapes/);
    await screen.getByRole("button", { name: "Dismiss" }).click();
  }

  const ask = screen.getByRole("button", { name: "Ask about this" });
  await viewer.clickFace([BORE]);
  await ask.click();
  expect(asked.map(({ record }) => record)).toMatchObject([
    { features: [{ featureId: BORE, name: "Bore" }], faceIds: [], edgeIds: [] },
  ]);
  // Without this the agent would take the pick for one on Onshape's model.
  const missing = server.features.length - 1 - server.features.findIndex(isBore);
  expect(missing).toBeGreaterThan(0);
  const told = formatCadSelection(asked[0]!.record, "Face of Bore");
  expect(told).toMatch(
    /rebuilt on the user's computer from draft revision \d+, not checked by Onshape/,
  );
  expect(told).toContain(`not in this shape: ${missing} of the draft's features`);
  expect(told).not.toContain("later edits");

  // A face of this shape is no pick for a tool on Onshape's.
  await screen.rerender(panel.panel());
  await screen.getByRole("button", { name: "Add hole" }).click();
  await expect.element(screen.getByText(/^Click a flat face/)).toBeVisible();
  await screen.getByRole("button", { name: "Select" }).click();
  await screen.rerender(panel.panel({ shows: rebuiltHere(server) }));
  await viewer.clickFace([BORE]);

  await expect
    .element(screen.getByText(/appears after you send|updates after you send/))
    .not.toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Bore Diameter" }).fill("9 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => expressionIn(server.features, BORE, "holeDiameterV3")).toBe("9 mm");
  await expect.element(screen.getByText(/may be from before your latest changes/)).toBeVisible();
  await ask.click();
  expect(formatCadSelection(asked[1]!.record, "Face")).toContain("later edits");
});

/** No id of the shape that this computer built, wherever it could be told. */
const expectNoLocalIds = (record: CadContextRecord) => {
  expect(record).toMatchObject({ faceIds: [], edgeIds: [] });
  expect(formatCadSelection(record, "it")).not.toMatch(/JUC|JXK|JXO|KWRB|JHD/);
};

it.each(["in Onshape", "a new part"])(
  "asks about a circled area on this computer's shape, %s",
  async (which) => {
    await using panel = await openWithChat();
    const { asked, screen, server, viewer } = panel;
    server.inOnshape = which === "in Onshape";
    await act(() => server.deliver("draft"));
    const shape = rebuiltHere(server);
    await screen.rerender(panel.panel({ shows: shape }));
    const circle = screen.getByRole("button", { name: "Circle an area to ask about" });
    await circle.click();
    await expect.element(circle).toHaveAttribute("aria-pressed", "true");
    await drawAround(...AREA);
    await act(() =>
      viewer.areas[0]!.answer(
        [faceInside("JUC", BOSS, BORE), faceInside("JXK", "gone"), faceInside("JXO", BASE)],
        [spotOn("JUC", 0.03), spotOn("JXK", 0.01), spotOn("unlisted", 0), spotOn(null, 0.05)],
      ),
    );
    // The draft moves on while the request is typed, and the shape on screen does not.
    await act(() =>
      server.save("agent", change(server.features, BORE, "holeDiameterV3", "9.5 mm")),
    );
    await expect.element(circle).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("Too bulky here{Enter}");
    const [{ record, text }] = asked as [(typeof asked)[number]];
    expect(text).toBe("Too bulky here");
    expectNoLocalIds(record);
    const [boss, bore, base] = [
      { featureId: BOSS, name: "Boss" },
      { featureId: BORE, name: "Bore" },
      { featureId: BASE, name: "Base" },
    ];
    expect(record.features).toEqual([base, boss, bore]);
    expect(record.spots).toMatchObject([
      { partId: null, faceId: null, madeBy: [boss, bore], middle: [30, 20, 6], min: [20, 15, 6] },
      // Its feature has left the draft, and of the next one the viewer said nothing.
      { madeBy: [] },
      { madeBy: [] },
      { partId: null, faceId: null, middle: [50, 20, 6] },
    ]);
    expect(record.spots![3]).not.toHaveProperty("madeBy");
    expect(record.localShape).toMatchObject({ draftRevision: shape.draftRevision, isOlder: true });
    const told = formatCadSelection(record, "Circled area");
    expect(told).toContain(`on a face made by Boss (${BOSS}) and Bore (${BORE}): middle 30, 20, 6`);
    expect(told).toContain("on a cut through the part that the user's section view made");
    expect(told).toContain("The draft had later edits that this shape does not show.");
    expect(told).toMatch(/not in this shape: \d+ of the draft's features/);
    expect(told).toContain("on the shape above.");
    expect(told).not.toMatch(/without the draft's changes|null|undefined/);
  },
);

it("tells where a face or edge of this computer's shape was clicked, and what made it", async () => {
  await using panel = await openWithChat();
  const { asked, screen, server, viewer } = panel;
  await screen.rerender(panel.panel({ shows: rebuiltHere(server) }));
  const ask = screen.getByRole("button", { name: "Ask about this" });
  // One of several equal holes is known by its place only.
  await viewer.click({ id: "JUC", featureIds: [BORE], point: [0.0123, -0, 0.006] });
  await ask.click();
  // Made by a feature that has left the draft since.
  await viewer.clickFace(["gone"]);
  await expect.element(screen.getByText("Not known which feature made this face")).toBeVisible();
  await ask.click();
  // An edge is known by the faces beside it, on its own part.
  await viewer.click({ kind: "edge", id: "KWRB", point: [0.01, 0.01, 0.012] });
  expect(viewer.areas).toHaveLength(1);
  const { x, y } = viewer.project([0.01, 0.01, 0.012])!;
  const { outline } = viewer.areas[0]!;
  expect(Math.min(...outline.map((point) => point.x))).toBeCloseTo(x - 6);
  expect(Math.max(...outline.map((point) => point.y))).toBeCloseTo(y + 6);
  await act(() =>
    viewer.areas[0]!.answer([
      faceInside("JUC", BOSS),
      faceInside("JXO", BASE),
      { ...faceInside("JXK", BORE), partId: "other" },
    ]),
  );
  await ask.click();
  expect(asked.map(({ record }) => record)).toMatchObject([
    { features: [{ featureId: BORE }], clicked: { kind: "face", at: [12.3, 0, 6] } },
    { features: [], clicked: { kind: "face", at: [0, 0, 0] } },
    {
      features: [{ featureId: BASE }, { featureId: BOSS }],
      clicked: { kind: "edge", at: [10, 10, 12] },
    },
  ]);
  for (const { record } of asked) expectNoLocalIds(record);
  expect(formatCadSelection(asked[0]!.record, "Face")).toContain("clicked: a face at 12.3, 0, 6");
  expect(formatCadSelection(asked[2]!.record, "Edge")).toContain(
    "clicked: an edge at 10, 10, 12 in mm in the Part Studio's coordinates. The features above made the faces that the user could see right around it",
  );

  // An answer about the last edge is not about this one, and without any there is still the place.
  await viewer.click({ kind: "edge", id: "KWRB", point: [0, 0, 0] });
  await viewer.click({ kind: "edge", id: "KWRC", point: [0.02, 0, 0] });
  await act(() => viewer.areas[1]!.answer([faceInside("JUC", BORE)]));
  await act(() => viewer.areas[2]!.fail());
  await ask.click();
  expect(asked[3]!.record).toMatchObject({ features: [], clicked: { at: [20, 0, 0] } });

  // While the view turns, something else is there by the time of the answer.
  await viewer.click({ kind: "edge", id: "KWRD", point: [0, 0.01, 0] });
  await act(() => viewer.turnTo({ x: 320, y: 200 }));
  await act(() => viewer.areas[3]!.answer([faceInside("JUC", BORE)]));
  await ask.click();
  expect(asked[4]!.record).toMatchObject({ features: [], clicked: { at: [0, 10, 0] } });

  // Onshape's own shape has ids, and nothing changes there.
  await screen.rerender(panel.panel());
  await viewer.click({ kind: "edge", id: "KWRB" });
  await ask.click();
  expect(asked[5]!.record).toMatchObject({ edgeIds: ["KWRB"] });
  expect(asked[5]!.record).not.toHaveProperty("clicked");
});

it.each(["synced", "local"])("asks about a cut face alone, on a %s shape", async (which) => {
  await using panel = await openWithChat();
  const { asked, screen, server, viewer } = panel;
  if (which === "local") await screen.rerender(panel.panel({ shows: rebuiltHere(server) }));
  await screen.getByRole("button", { name: "Circle an area to ask about" }).click();
  await drawAround(...AREA);
  await act(() => viewer.areas[0]!.answer([], [spotOn(null, 0.03)]));
  await expect.element(screen.getByText("A cut through the part")).toBeVisible();
  await userEvent.keyboard("Hollow this out{Enter}");
  const [{ record }] = asked as [(typeof asked)[number]];
  expect(record).toMatchObject({ features: [], faceIds: [], spots: [{ middle: [30, 20, 6] }] });
  expect(record.localShape === undefined).toBe(which === "synced");
  expect(formatCadSelection(record, "Circled area")).toContain("on a cut through");
});

it("tells of a feature that nobody has a name for by its id, cut to fit", async () => {
  await using panel = await openWithChat();
  const { asked, screen, viewer } = panel;
  await viewer.clickFace(["F".repeat(300)]);
  await screen.getByRole("button", { name: "Ask about this" }).click();
  expect(asked[0]!.record.features).toEqual([
    { featureId: "F".repeat(300), name: "F".repeat(200) },
  ]);
});

it("adds a hole on this computer's shape by the face's name, and only where that is certain", async () => {
  await using panel = await openWithChat();
  const { screen, server, viewer } = panel;
  const whole: CadLocalResult = {
    ...rebuiltHere(server),
    features: server.features.map(({ featureId }) => ({
      featureId,
      status: "OK",
      message: null,
      parameterId: null,
    })),
    stop: null,
    namedFaces: [
      {
        faceId: "T65",
        face: `qCapEntity(makeId("${BASE}"), CapType.END, EntityType.FACE)`,
        part: `qCreatedBy(makeId("${BASE}"), EntityType.BODY)`,
      },
    ],
  };
  const hole = screen.getByRole("button", { name: "Add hole" });
  const refused = async (shows: CadLocalResult, reason: RegExp) => {
    await screen.rerender(panel.panel({ shows }));
    await expect.element(hole).toHaveAttribute("aria-disabled", "true");
    await hole.click({ force: true });
    await expect.element(screen.getByRole("alert")).toMatchTextContent(reason);
    await screen.getByRole("button", { name: "Dismiss" }).click();
  };
  await refused(rebuiltHere(server), /could not build all of the draft/);
  await refused(
    { ...whole, draftRevision: whole.draftRevision - 1 },
    /has changed since this shape/,
  );
  // Also from a server that does not name any yet.
  const { namedFaces: _names, ...unnamed } = whole;
  await refused({ ...whole, namedFaces: [] }, /has no face that this tool can use yet/);
  await refused(unnamed, /has no face that this tool can use yet/);

  await screen.rerender(panel.panel({ shows: whole }));
  await expect.element(hole).not.toHaveAttribute("aria-disabled", "true");
  // Edges have no name that Onshape is known to take.
  await expect
    .element(screen.getByRole("button", { name: "Add fillet" }))
    .toHaveAttribute("aria-disabled", "true");
  // Picked first, a face without a name is refused as soon as the tool opens.
  const top = { normal: [0, 0, 1], point: [0.02, 0.01, 0.012] } as const;
  await viewer.click({ ...top, id: "T99" });
  await hole.click();
  await expect.element(screen.getByText(/^This face cannot be used yet/)).toBeVisible();
  await viewer.click({ ...top, id: "T99" });
  await expect.element(screen.getByText(/^This face cannot be used yet/)).toBeVisible();
  await viewer.click({ ...top, id: "T65" });
  await expect.element(screen.getByText(/^This face cannot be used yet/)).not.toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm");

  // The agent edits before the user is done.
  const before = server.features;
  await act(() => server.save("agent", change(before, BORE, "holeDiameterV3", "9 mm")));
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText(/^The draft has changed since/)).toBeVisible();
  expect(server.features).toHaveLength(before.length);

  // On the new shape, with the face picked before the tool.
  await userEvent.keyboard("{Escape}");
  await screen.rerender(
    panel.panel({ shows: { ...whole, draftRevision: server.state.draft.revision } }),
  );
  await viewer.click({ ...top, id: "T65" });
  await hole.click();
  await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.features.length).toBe(before.length + 2);
  const saved = JSON.stringify(server.features.slice(-2));
  expect(saved).toContain(JSON.stringify(`query=${whole.namedFaces![0]!.face};`).slice(1, -1));
  expect(saved).not.toMatch(/T65|JHD/);
});

describe("a tool on Main while the draft has changes", () => {
  const face = `qCapEntity(makeId("${BASE}"), CapType.END, EntityType.FACE)`;
  const part = `qCreatedBy(makeId("${BASE}"), EntityType.BODY)`;
  const top = { normal: [0, 0, 1], point: [0.02, 0.01, 0.012] } as const;
  const side = { id: "JSide", normal: [0, -1, 0], point: [0.01, -0.025, 0.006] } as const;
  /** Main on screen, and all of the draft built here. */
  const openOnMain = async (made: Partial<CadLocalResult> = {}) => {
    const panel = await openWithChat();
    const { screen, server } = panel;
    await act(() => server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm")));
    const now: CadLocalResult = {
      ...rebuiltHere(server),
      stop: null,
      namedFaces: [{ faceId: "T65", face, part }],
      syncedFaces: [{ faceId: "JXK", face, part }],
      ...made,
    };
    const show = (props?: Partial<Parameters<typeof Panel>[0]>) =>
      screen.rerender(panel.panel({ built: now, now, ...props }));
    await show();
    const main = screen.getByRole("button", { name: "Main", exact: true });
    const isOnMain = (isIt: boolean) =>
      expect.element(main).toHaveAttribute("aria-pressed", `${isIt}`);
    // The form for it can have a button of that name too, before the one among the tools.
    const isOn = (name: string, isIt: boolean) =>
      expect
        .element(screen.getByRole("button", { name, exact: true }).last())
        .toHaveAttribute("aria-pressed", `${isIt}`);
    return { ...panel, main, now, show, isOn, isOnMain };
  };

  it.each(["Add hole", "Extrude a face"])("goes to Now for '%s' and starts there", async (name) => {
    await using panel = await openOnMain();
    const { isOn, isOnMain, main, screen, server, show, viewer } = panel;
    await show({ isLoaded: false });
    // Already picked, with a name that Now has as well.
    await viewer.click(top);
    await screen.getByRole("button", { name }).click();
    await isOnMain(false);
    await show();
    await isOn(name, true);
    await viewer.click({ ...top, id: "T65" });
    const size = name === "Add hole" ? "Diameter" : "Depth";
    await screen.getByRole("textbox", { name: size }).fill("5 mm");
    const before = server.features;
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.features.length).toBeGreaterThan(before.length);
    const added = JSON.stringify(server.features.filter((feature) => !before.includes(feature)));
    expect(added).toContain(JSON.stringify(`query=${face};`));
    expect(added).not.toContain("deterministicIds");
    await isOn(name, false);
    await main.click();
    await isOnMain(true);
    await isOn(name, false);
  });

  it.each([
    ["Add hole", "Diameter"],
    ["Extrude a face", "Depth"],
  ])("asks for '%s' also right after a change that is not here yet", async (name, size) => {
    await using panel = await openOnMain();
    const { now, screen, server, show, viewer } = panel;
    // Undo leaves the draft with one change of two.
    await act(() => server.save("user", change(server.features, BORE, "holeDiameterV3", "7 mm")));
    const built = { ...now, draftRevision: 3 };
    await show({ built, now: built });
    await viewer.click(side);
    await screen.getByRole("button", { name }).click();
    await viewer.click(top);
    await screen.getByRole("textbox", { name: size }).fill("5 mm");
    server.late = true;
    await screen.getByRole("button", { name: /^Undo/ }).click();
    await expect.poll(() => server.revision).toBe(4);
    const count = server.features.length;
    await show({ built, now: built, canBuild: true, newestRevision: 4 });
    await screen.getByRole("textbox", { name: size }).click();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText(/^This computer has not built the newest draft/))
      .toBeVisible();
    expect(server.features).toHaveLength(count);
  });

  it("asks although the draft on screen still has a push that was just undone", async () => {
    await using panel = await openWithChat();
    const { screen, server, viewer } = panel;
    const built = {
      ...rebuiltHere(server),
      stop: null,
      syncedFaces: [{ faceId: "JXK", face, part }],
    };
    await screen.rerender(panel.panel({ built, canBuild: true }));
    const start = async (name: string, size: string) => {
      await screen.getByRole("button", { name }).click();
      await viewer.click(top);
      await screen.getByRole("textbox", { name: size }).fill("5 mm");
      await userEvent.keyboard("{Enter}");
    };
    await start("Extrude a face", "Depth");
    await expect.poll(() => server.revision).toBe(2);
    await start("Add hole", "Diameter");
    await expect.element(screen.getByText(/^Another new feature already uses/)).toBeVisible();
    server.late = true;
    await screen.getByRole("button", { name: /^Undo/ }).click();
    await expect.poll(() => server.revision).toBe(3);
    // The list of features is open since the push, and in front of the form.
    (screen.getByRole("textbox", { name: "Diameter" }).element() as HTMLInputElement).focus();
    await userEvent.keyboard("{Enter}");
    const question = screen.getByText(/^This computer has not built the newest draft/);
    await expect.element(question).toBeVisible();
    expect(server.features).toEqual(bracket);
    // It stays when the draft is here, until the part is built.
    await act(() => server.deliver("draft", "history"));
    await expect.element(question).toBeVisible();
    await screen.rerender(panel.panel({ built: { ...built, draftRevision: 3 }, canBuild: true }));
    await expect.element(question).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.features.length).toBe(bracket.length + 2);
    expect(JSON.stringify(server.features.slice(-2))).not.toContain("deterministicIds");
  });

  it("asks about a size and then about the preview, while an earlier save is on its way", async () => {
    await using panel = await openOnMain();
    const { isOnMain, screen, server, show, viewer } = panel;
    const { length } = server.features;
    const start = async (name: string, size: string, text: string) => {
      await screen.getByRole("button", { name }).click();
      await viewer.click(top);
      await screen.getByRole("textbox", { name: size }).fill(text);
    };
    await show({ canBuild: true });
    const letThrough = holdSaves(server);
    await start("Add fillet", "Radius", "1 mm");
    await userEvent.keyboard("{Enter}");
    // Closed with the question still open, so it is never saved.
    await start("Add chamfer", "Distance", "4 mm mm");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText(/^Onshape may not understand 4 mm mm/)).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await viewer.click(side);
    await start("Add hole", "Diameter", "5 mm mm");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText(/^Onshape may not understand 5 mm mm/)).toBeVisible();
    await userEvent.keyboard("{Enter}");
    letThrough();
    const question = screen.getByText(/^This computer has not built the newest draft/);
    await expect.element(question).toBeVisible();
    expect(server.features).toHaveLength(length + 1);
    expect(JSON.stringify(server.features)).not.toContain("mm mm");
    await isOnMain(true);
    // One Enter is enough for the last question.
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.features.length).toBe(length + 3);
  });

  it("keeps the focus for the answer, and the question only while that would add it", async () => {
    await using panel = await openWithChat();
    const { screen, server, viewer } = panel;
    // Nothing is built yet, also not after the changes below.
    await screen.rerender(panel.panel({ canBuild: true }));
    const letThrough = holdSaves(server);
    await viewer.clickFace([BORE]);
    await screen.getByRole("button", { name: "Suppress Bore" }).click();
    await screen.getByRole("button", { name: "Add hole" }).click();
    await viewer.click(top);
    await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm");
    // The one in the form, which comes before the tool. It waits for the save before it.
    const add = screen.getByRole("button", { name: "Add hole" }).first();
    await add.click();
    await expect.element(add).toHaveAttribute("aria-disabled", "true");
    letThrough();
    const question = screen.getByText(/^This computer has not built the newest draft/);
    await expect.element(question).toBeVisible();
    await expect.element(add).toHaveFocus();
    // Another window pushes that face.
    const push = newExtrude(
      { featureId: OnshapeFeatureId.make("NewPush"), name: "Push" },
      { face: { id: "JXK" }, part: { id: "JHD" }, depth: "3 mm", operation: "ADD" },
    );
    await act(() => server.save("agent", [...server.features, push]));
    await expect.element(question).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText(/^Another new feature already uses/)).toBeVisible();
  });

  it("holds the shape it went to only once that is there", async () => {
    await using panel = await openOnMain();
    const { isOn, now, screen, server, show } = panel;
    const onHoldModel = vi.fn();
    await show({ isLoaded: false, onHoldModel });
    await screen.getByRole("button", { name: "Add hole" }).click();
    await isOn("Add hole", true);
    expect(onHoldModel).not.toHaveBeenCalled();
    // Another edit makes it older before it could be loaded, and the new one is not built yet.
    await act(() => server.save("agent", change(server.features, BORE, "holeDiameterV3", "8 mm")));
    await isOn("Add hole", false);
    await show({ onHoldModel });
    await isOn("Add hole", false);
    expect(onHoldModel).not.toHaveBeenCalled();
    await panel.main.click();
    const newer = { ...now, draftRevision: server.state.draft.revision };
    await show({ onHoldModel, now: newer, built: newer });
    await screen.getByRole("button", { name: "Add hole" }).click();
    await expect.poll(() => onHoldModel.mock.lastCall).toEqual([true]);
  });

  it("does not start on a shape that is known to be older than the draft", async () => {
    await using panel = await openOnMain();
    const { isOn, isOnMain, now, screen, show } = panel;
    await show({ isLoaded: false });
    await screen.getByRole("button", { name: "Add hole" }).click();
    await isOnMain(false);
    // The draft itself comes a moment later.
    const newestRevision = now.draftRevision + 1;
    await show({ isLoaded: false, newestRevision });
    await isOn("Add hole", false);
    await show({ newestRevision });
    await isOn("Add hole", false);
  });

  it.each(["Select", "Escape"])(
    "goes to a shape that never comes only once, after %s",
    async (by) => {
      await using panel = await openOnMain();
      const { isOn, isOnMain, main, screen, show } = panel;
      await show({ isLoaded: false });
      await screen.getByRole("button", { name: "Add hole" }).click();
      await isOnMain(false);
      if (by === "Escape") await userEvent.keyboard("{Escape}");
      else await screen.getByRole("button", { name: by, exact: true }).click();
      await isOn("Add hole", false);
      await main.click();
      await screen.getByRole("button", { name: "Add hole" }).click();
      await isOn("Add hole", true);
      await isOnMain(true);
    },
  );

  it("closes a tool without a pick when its model goes away", async () => {
    await using panel = await openWithChat();
    const { screen } = panel;
    const fillet = screen.getByRole("button", { name: "Add fillet" });
    await fillet.click();
    await expect.element(fillet).toHaveAttribute("aria-pressed", "true");
    // The branch has another model of the same version.
    await screen.rerender(panel.panel({ viewer: null }));
    await screen.rerender(panel.panel({ shows: "batch" }));
    await expect.element(fillet).toHaveAttribute("aria-pressed", "false");
  });

  it("starts nothing when the user goes back before the shape is there", async () => {
    await using panel = await openOnMain();
    const { isOn, isOnMain, main, screen, show, viewer } = panel;
    await show({ isLoaded: false });
    await screen.getByRole("button", { name: "Add hole" }).click();
    await isOnMain(false);
    await main.click();
    await isOn("Add hole", false);
    // That shape may never come, so the next one starts right here, and asks before it is added.
    await screen.getByRole("button", { name: "Add hole" }).click();
    await isOn("Add hole", true);
    await isOnMain(true);
    await viewer.click(top);
    await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText(/^On Main, this will not be in the preview/))
      .toBeVisible();
  });

  it("stays on Main for what Now cannot take", async () => {
    await using panel = await openOnMain();
    const { isOn, isOnMain, now, screen, show, viewer } = panel;
    const staysFor = async (name: string) => {
      await screen.getByRole("button", { name }).click();
      await isOn(name, true);
      await isOnMain(true);
      await screen.getByRole("button", { name: "Select", exact: true }).click();
    };
    // A side of the plate has no name.
    await viewer.click(side);
    await staysFor("Add hole");
    await staysFor("Add fillet");
    // Its build stopped, it is older than the draft, or it has no face to start from.
    const stop = { featureId: null, reason: "not-supported", message: "Not supported." } as const;
    for (const built of [
      { ...now, stop },
      { ...now, draftRevision: 1 },
      { ...now, namedFaces: [] },
    ]) {
      await show({ built });
      await staysFor("Add hole");
    }
    // The draft has pushed the face that was picked, so only the other end is still there.
    const start = face.replace("CapType.END", "CapType.START");
    await show({ built: { ...now, namedFaces: [{ faceId: "T60", face: start, part }] } });
    await viewer.click(top);
    await staysFor("Add hole");
  });

  it("asks first when a hole on Main would not be in the preview", async () => {
    await using panel = await openOnMain();
    const { isOnMain, screen, server, viewer } = panel;
    const count = server.features.length;
    await viewer.click(side);
    await screen.getByRole("button", { name: "Add hole" }).click();
    // Then another face after all, which Now does have.
    await viewer.click(top);
    // A missing size comes first.
    const size = screen.getByRole("textbox", { name: "Diameter" });
    await size.fill("");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Type a size.")).toBeVisible();
    await size.fill("5 mm");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText(/^On Main, this will not be in the preview/))
      .toBeVisible();
    expect(server.features).toHaveLength(count);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.features.length).toBe(count + 2);
    await isOnMain(true);
  });
});

it("asks before it adds a hole that this computer has not built the part for yet", async () => {
  await using panel = await openWithChat();
  const { screen, server, viewer } = panel;
  const face = `qCapEntity(makeId("${BASE}"), CapType.END, EntityType.FACE)`;
  const part = `qCreatedBy(makeId("${BASE}"), EntityType.BODY)`;
  const question = screen.getByText(/^This computer has not built the newest draft/);
  const start = async (tool: string, size: string) => {
    await screen.getByRole("button", { name: tool }).click();
    await viewer.click({ normal: [0, 0, 1], point: [0.02, 0.01, 0.012] });
    await screen.getByRole("textbox", { name: size }).fill("5 mm");
    await userEvent.keyboard("{Enter}");
  };
  const count = server.features.length;
  await screen.rerender(panel.panel({ canBuild: true }));
  await start("Add hole", "Diameter");
  await expect.element(question).toBeVisible();
  expect(server.features).toHaveLength(count);
  // It is done, so there is nothing left to ask.
  const built = { ...rebuiltHere(server), syncedFaces: [{ faceId: "JXK", face, part }] };
  await screen.rerender(panel.panel({ built }));
  await expect.element(question).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Add hole" }).first().click();
  await expect.poll(() => server.features.length).toBe(count + 2);
  expect(JSON.stringify(server.features.slice(-2))).not.toContain("deterministicIds");

  // Whoever does not want to wait can go on.
  await act(() => server.save("user", bracket));
  await screen.rerender(panel.panel({ built, canBuild: true }));
  await start("Add hole", "Diameter");
  await expect.element(question).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.features.length).toBe(count + 2);
  expect(JSON.stringify(server.features.slice(-2))).toContain('"deterministicIds":["JXK"]');

  // With only a name or a color changed, the hole still gets the name of its face.
  const looks: Looks = [
    {
      madeBy: OnshapeFeatureId.make(BASE),
      nth: 0,
      name: "Plate",
      given: { count: 1, min: [-0.04, -0.025, 0], max: [0.04, 0.025, 0.027] },
    },
  ];
  await act(() => server.save("agent", bracket, [], looks));
  const renamed: CadLocalResult = {
    ...built,
    draftRevision: server.state.draft.revision,
    stop: null,
    namedFaces: [{ faceId: "T65", face, part }],
  };
  await screen.rerender(panel.panel({ built: renamed, now: renamed, canBuild: true }));
  // Picked first, a side keeps the tool on Main.
  await viewer.click({ id: "JSide", normal: [0, -1, 0], point: [0.01, -0.025, 0.006] });
  await start("Add hole", "Diameter");
  await expect.poll(() => server.features.length).toBe(count + 2);
  expect(JSON.stringify(server.features.slice(-2))).not.toContain("deterministicIds");

  // A push of Onshape's own shape has no preview either way.
  await screen.rerender(panel.panel({ built, canBuild: true }));
  await act(() => server.save("user", bracket, [], []));
  await start("Extrude a face", "Depth");
  await expect.poll(() => server.features.length).toBe(count + 1);
});

it("adds a hole on Onshape's shape by the face's name once this computer knows it", async () => {
  await using panel = await openWithChat();
  const { screen, server, viewer } = panel;
  const face = `qCapEntity(makeId("${BASE}"), CapType.END, EntityType.FACE)`;
  const part = `qCreatedBy(makeId("${BASE}"), EntityType.BODY)`;
  const builtOf = (draftRevision: number): CadLocalResult => ({
    ...rebuiltHere(server),
    draftRevision,
    syncedFaces: [{ faceId: "JXK", face, part }],
  });
  const addHole = async () => {
    const before = server.features;
    await screen.getByRole("button", { name: "Add hole" }).click();
    await viewer.click({ id: "JXK", normal: [0, 0, 1], point: [0.02, 0.01, 0.012] });
    await screen.getByRole("textbox", { name: "Diameter" }).fill("5 mm");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.features.length).toBe(before.length + 2);
    return JSON.stringify(server.features.filter((feature) => !before.includes(feature)));
  };
  await screen.rerender(panel.panel({ built: builtOf(server.state.draft.revision) }));
  const named = await addHole();
  expect(named).toContain(JSON.stringify(`query=${face};`));
  expect(named).not.toMatch(/JXK|JHD/);
  // A push would close that hole, also where the names of the faces are not known.
  await screen.rerender(panel.panel({ built: null }));
  const count = server.features.length;
  await screen.getByRole("button", { name: "Extrude a face" }).click();
  await viewer.click({ id: "JXK", normal: [0, 0, 1], point: [0.02, 0.01, 0.012] });
  await screen.getByRole("textbox", { name: "Depth" }).fill("3 mm");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByText(/^Another new feature already uses this face/))
    .toBeVisible();
  expect(server.features).toHaveLength(count);
  // Once an agent has moved the hole to another face, nothing holds this one any more.
  const before = server.features;
  const moved = JSON.stringify(before).replace("CapType.END", "CapType.START");
  await act(() => server.save("agent", JSON.parse(moved) as Features));
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.features.length).toBe(count + 1);
  await act(() => server.save("user", before));

  // The draft has a change now, so what is clicked on Onshape's shape can be otherwise in it.
  await screen.rerender(panel.panel({ built: builtOf(server.state.draft.revision) }));
  expect(await addHole()).toContain('"deterministicIds":["JXK"]');

  // Onshape has sealed the first hole. The second one does not take the check of its depth away.
  const holes = server.features.filter(
    ({ featureId, featureType }) => featureType === "hole" && featureId !== BORE,
  );
  const [first, second] = holes.map(({ featureId }) => String(featureId));
  const top = { min: [0.0175, 0.0075, 0], max: [0.0225, 0.0125, 0.012] } as const;
  viewer.boxes = { FFirst: { ...top, max: [0.0225, 0.0125, 0.009] }, FSecond: top };
  const batch = batchOf(
    server,
    { _tag: "ready-to-merge", problems: [] },
    { [first!]: "FFirst", [second!]: "FSecond" },
  );
  await screen.rerender(<Checks batch={batch} model={viewer} />);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Not where you clicked: Hole 1. Check before merging.");
});

it("keeps a listed feature's buttons under the pointer while a typed size is saved", async () => {
  await using panel = await openWithChat();
  const { asked, screen, server } = panel;
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Bore ⌀/ }).click();
  await userEvent.click(screen.getByRole("textbox", { name: "Bore Diameter" }));
  await userEvent.keyboard("{Control>}a{/Control}9 mm");
  // Pressing the mouse leaves the field and saves it.
  const ask = screen.getByRole("button", { name: "Ask about this" });
  const before = ask.element().getBoundingClientRect();
  await ask.click({ delay: 200 });
  await expect.poll(() => expressionIn(server.features, BORE, "holeDiameterV3")).toBe("9 mm");
  await expect
    .element(screen.getByText(/^The model still shows the old shape/))
    .not.toBeInTheDocument();
  expect(Math.abs(ask.element().getBoundingClientRect().top - before.top)).toBeLessThan(2);
  expect(asked.map(({ record }) => record.label)).toEqual(["Bore"]);
});

it("offers no asking where there is no chat box", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  await expect.element(panel.screen.getByRole("textbox", { name: "Bore Diameter" })).toBeVisible();
  await expect
    .element(panel.screen.getByRole("button", { name: "Ask about this" }))
    .not.toBeInTheDocument();
  await expect
    .element(panel.screen.getByRole("button", { name: "Circle an area to ask about" }))
    .not.toBeInTheDocument();
});

/** How wide and deep the hint is, in tenths of millimeters. */
const hintSize = (viewer: StandInViewer) =>
  viewer.hint?.map(({ effect, loops, along }) => {
    const across = loops[0]!.map(([x]) => x);
    return [
      effect,
      Math.round((Math.max(...across) - Math.min(...across)) * 1e4) / 10,
      Math.round(Math.hypot(...along) * 1e4) / 10,
    ];
  }) ?? null;

it("shows what a typed size cuts, says so, and forgets it with the text", async () => {
  await using panel = await open();
  const { screen, viewer } = panel;
  viewer.boxes = { [BORE]: { min: [-0.004, -0.004, 0], max: [0.004, 0.004, 0.012] } };
  await viewer.clickFace([BORE]);
  await expect.element(screen.getByRole("textbox", { name: "Bore Diameter" })).toHaveFocus();
  expect(viewer.hint).toBeNull();
  await userEvent.keyboard("14");
  await expect.poll(() => hintSize(viewer)).toEqual([["cut", 14, 12]]);
  await expect.element(screen.getByText("Red is cut away", { exact: true })).toBeVisible();
  // Smaller would need what was there before the hole, which nobody knows.
  await userEvent.keyboard("{Backspace}{Backspace}5");
  await expect.poll(() => viewer.hint).toBeNull();
  await expect
    .element(screen.getByText("No hint for this change. You see it once it is rebuilt."))
    .toBeVisible();
  // Nothing to say about a size that is not finished.
  await userEvent.keyboard("{Backspace}(5");
  await expect.poll(() => viewer.hint).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(viewer.hint).toBeNull();
  await expect.element(screen.getByText(/^No hint/)).not.toBeInTheDocument();

  // Once saved it stays, because the model still has the old shape.
  await userEvent.keyboard("{Control>}a{/Control}14{Enter}");
  await expect.poll(() => panel.server.revision).toBe(2);
  await expect.poll(() => hintSize(viewer)).toEqual([["cut", 14, 12]]);
  await viewer.click(null);
  await expect.poll(() => viewer.hint).toBeNull();
});

it("shows a new hole before it is added, and says when there is no hint", async () => {
  await using panel = await open();
  const { screen, server, viewer } = panel;
  await screen.getByRole("button", { name: "Add hole" }).click();
  await viewer.click({ point: [0.022, 0, 0.012], normal: [0, 0, 1], featureIds: [BASE] });
  await screen.getByRole("textbox", { name: "Diameter" }).fill("4 mm");
  await expect.poll(() => hintSize(viewer)).toEqual([["cut", 4, 12]]);
  await expect.element(screen.getByText("Red is cut away, right through")).toBeVisible();
  await screen.getByRole("button", { name: "Blind" }).click();
  await screen.getByRole("textbox", { name: "Depth" }).fill("5 mm");
  await expect.poll(() => hintSize(viewer)).toEqual([["cut", 4, 5]]);
  await expect.element(screen.getByText("Red is cut away", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => viewer.hint).toBeNull();
  await expect.element(screen.getByText(/^Red is cut away/)).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Add fillet" }).click();
  await expect.element(screen.getByText(/^No hint/)).not.toBeInTheDocument();
  await viewer.click({ kind: "edge", id: "KWRB" });
  await expect
    .element(screen.getByText("No hint for a fillet. You see it once it is rebuilt."))
    .toBeVisible();
  expect(viewer.hint).toBeNull();
  expect(server.features).toEqual(bracket);
});

it("goes by the size being typed when an earlier one finishes its save", async () => {
  await using panel = await open();
  const { screen, server } = panel;
  await screen.getByRole("button", { name: /\d+ features/ }).click();
  await screen.getByRole("button", { name: /^Drill pattern/ }).click();
  const sizes = screen.getByRole("textbox", { name: /^Drill pattern/ });
  const noHint = screen.getByText("No hint for this change. You see it once it is rebuilt.");
  const letThrough = holdSaves(server);
  await sizes.nth(0).click();
  await userEvent.keyboard("{Control>}a{/Control}50 mm{Enter}");
  await sizes.nth(1).click();
  await userEvent.keyboard("{Control>}a{/Control}3");
  await expect.element(noHint).toBeVisible();
  letThrough();
  await expect.poll(() => server.revision).toBe(2);
  await expect.element(sizes.nth(0)).toHaveValue("50 mm");
  await act(() => {});
  // The field that was saved reports that it holds nothing new, which says nothing about this one.
  await expect.element(sizes.nth(1)).toHaveValue("3");
  expect(noHint.query()).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(noHint).not.toBeInTheDocument();
});

it("leaves no hint in the next thread, over a rebuilt shape, or from a late answer", async () => {
  await using panel = await openWithChat();
  const { screen, viewer } = panel;
  viewer.boxes = { [BORE]: { min: [-0.004, -0.004, 0], max: [0.004, 0.004, 0.012] } };
  const type = async (text: string) => {
    await viewer.clickFace([BORE]);
    // What was typed before can still be in the field.
    await userEvent.keyboard(`{Control>}a{/Control}${text}`);
  };
  for (const shows of ["batch", rebuiltHere(panel.server)] as const) {
    await type("14");
    await expect.poll(() => hintSize(viewer)).toEqual([["cut", 14, 12]]);
    await screen.rerender(panel.panel({ shows }));
    await expect.poll(() => viewer.hint).toBeNull();
    await screen.rerender(panel.panel());
  }
  await type("15");
  await expect.poll(() => hintSize(viewer)).toEqual([["cut", 15, 12]]);
  // A part that was started here has no synced shape that a hint could be about.
  panel.server.inOnshape = false;
  await act(() => panel.server.deliver("draft", "history"));
  await expect.poll(() => viewer.hint).toBeNull();
  panel.server.inOnshape = true;
  await act(() => panel.server.deliver("draft", "history"));

  await type("16");
  await expect.poll(() => hintSize(viewer)).toEqual([["cut", 16, 12]]);
  await screen.rerender(panel.panel({ server: new StandInServer(), thread: "thread-2" }));
  await expect.poll(() => viewer.hint).toBeNull();

  let answer = () => {};
  viewer.waitForModel = new Promise((resolve) => {
    answer = resolve;
  });
  await type("18");
  await screen.rerender(panel.panel());
  answer();
  await act(() => viewer.waitForModel!);
  await act(() => {});
  expect(viewer.hint).toBeNull();
});

// Sizes in Variable Studios. The failures (P1 to P11) are in the lane's list for the panel.

const SIZES = OnshapeElementId.make("b".repeat(24));
const row = (name: string, expression: string, type = "LENGTH") => ({
  name,
  type,
  expression,
  value: "0.08 meter",
});
const sizes = {
  elementId: SIZES,
  name: "Sizes",
  variables: [row("span", "80 mm"), row("half", "#span / 2"), row("holes", "4", "NUMBER")],
  usedBy: ["Side plate", "Cover"],
};
const sizesTable = { variableStudioReference: { referenceElementId: SIZES }, ...sizes };
const ofOthers = {
  variableStudioReference: { referenceElementId: SIZES, referenceDocumentId: "f".repeat(24) },
  variables: [row("pitch", "5 mm")],
};

const openVariables = async (
  tables: Parameters<StandInServer["useTables"]>[0] = {
    variableStudios: [sizes],
    variableTables: [sizesTable],
  },
  tableNames: Record<string, string> = {},
) => {
  const panel = await open();
  panel.server.tableNames = tableNames;
  await act(() => panel.server.useTables(tables));
  await panel.screen.getByRole("button", { name: /features$/ }).click();
  await panel.screen.getByRole("button", { name: "Variables" }).click();
  return panel;
};
const span = (expression: string) => ({ elementId: SIZES, name: "span", expression });

it("keeps variable names on one line beside long editable expressions", async () => {
  const expression = "#distanceFromCenter + #wheelDiameter / 2";
  const names = ["axisX", "horizontalDistanceFromTheCenterToTheOuterWheel"];
  const studio = { ...sizes, variables: names.map((name) => row(name, expression)) };
  await using panel = await openVariables({
    variableStudios: [studio],
    variableTables: [{ ...sizesTable, variables: studio.variables }],
  });
  const { screen } = panel;
  for (const name of names) {
    const label = screen.getByText(`#${name}`, { exact: true });
    const input = screen.getByLabelText(`#${name} Value`);
    await expect.element(input).toHaveValue(expression);
    const box = label.element().getBoundingClientRect();
    expect(box.height).toBeLessThanOrEqual(
      parseFloat(getComputedStyle(label.element()).lineHeight),
    );
    expect(box.width).toBeGreaterThanOrEqual(80);
    expect(box.right).toBeLessThan(input.element().getBoundingClientRect().left);
    await userEvent.hover(label);
    await expect.element(page.getByRole("tooltip")).toHaveTextContent(`#${name}`);
    await userEvent.unhover(label);
  }
});

it("P1 P2 saves a shared size to its table, and undo and redo follow", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  await userEvent.fill(field, "100");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([span("100 mm")]);
  expect(server.features).toEqual(bracket);
  await expect.element(field).toHaveValue("100 mm");
  await expect
    .element(screen.getByRole("region", { name: "Sizes" }))
    .toMatchTextContent(/#span\s*Before: 80 mm/);
  await expect
    .element(screen.getByText("The model still shows the old shape. It updates after you send."))
    .not.toBeInTheDocument();

  await act(() => server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm")));
  await screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" }).click();
  await expect.poll(() => server.features).toEqual(bracket);
  expect(server.values).toEqual([span("100 mm")]);
  await screen.getByRole("button", { name: "Undo: #span = 100 mm" }).click();
  await expect.poll(() => server.values).toEqual([]);
  await expect.element(field).toHaveValue("80 mm");
  await screen.getByRole("button", { name: "Redo: #span = 100 mm" }).click();
  await expect.poll(() => server.values).toEqual([span("100 mm")]);
});

it("P2 restores a version with its values and its features", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const bored = change(bracket, BORE, "holeDiameterV3", "9 mm");
  await act(() => server.save("agent", bored, [span("90 mm")]));
  await act(() => server.save("agent", bracket, []));
  await screen.getByRole("button", { name: "Versions" }).click();
  await expect
    .element(screen.getByRole("img", { name: "2 changes" }).first())
    .toHaveTextContent("2");
  await screen.getByRole("button", { name: "Restore" }).first().click();
  await expect.poll(() => server.values).toEqual([span("90 mm")]);
  expect(server.features).toEqual(bored);

  await act(() => server.save("agent", bored, [span("95 mm")]));
  await expect.element(screen.getByText("#span = 95 mm")).toBeVisible();
  await act(() => server.save("agent", bored, []));
  await expect.element(screen.getByText("#span = 80 mm")).toBeVisible();
});

it("P3 does not replace a shared size that somebody changed meanwhile", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  await userEvent.fill(field, "100 mm");
  const theirs = { ...span("3 mm"), name: "half" };
  await act(() => server.save("agent", bracket, [span("90 mm"), theirs]));
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/This changed to 90 mm while you were typing/);
  expect(server.values).toEqual([span("90 mm"), theirs]);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([theirs, span("100 mm")]);
});

it("keeps a typed shared size when somebody else saves that size before Enter finishes", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  const gate = Promise.withResolvers<void>();
  server.gate = gate.promise;
  await userEvent.fill(field, "100");
  await userEvent.keyboard("{Enter}");
  await act(() => server.save("agent", bracket, [span("95 mm")]));
  gate.resolve();
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/The draft just changed somewhere else/);
  await expect.element(field).toHaveValue("100");
  expect(server.values).toEqual([span("95 mm")]);
  await userEvent.keyboard("{Escape}");
  await expect.element(field).toHaveValue("95 mm");
});

it("uses the acknowledged size for the next edit while the saved rows are late", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  server.late = true;
  const release = holdSaves(server);
  await userEvent.fill(field, "4 in");
  await userEvent.keyboard("{Enter}");
  {
    // The writer stops waiting for rows after five seconds. The save still stands.
    using _clock = fakeTimers();
    release();
    await act(() => vi.advanceTimersByTimeAsync(5100));
  }
  expect(server.values).toEqual([span("4 in")]);
  expect(field.element()).toHaveAttribute("data-saved");
  expect(field.element()).toHaveValue("4 in");
  await screen.getByRole("button", { name: "Features", exact: true }).click();
  await screen.getByRole("button", { name: "Variables" }).click();
  await expect.element(field).toHaveValue("4 in");
  await userEvent.fill(field, "5");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([span("5 in")]);
  await act(() => server.deliver("draft", "history"));
  await expect.element(field).toHaveValue("5 in");
  server.late = false;
  await act(() => server.save("agent", bracket, [span("72 mm")]));
  await expect.element(field).toHaveValue("72 mm");
});

it("retries a refused reversal of a shared size queued behind a successful save", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  const release = holdSaves(server);
  const save = server.updateDraft;
  using update = vi
    .spyOn(server, "updateDraft")
    .mockImplementationOnce(save)
    .mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new CadRequestError({ reason: "draft-changed" }))),
    );
  await act(() => server.deliver("draft"));
  await userEvent.fill(field, "48 mm");
  await userEvent.keyboard("{Enter}");
  await userEvent.fill(field, "80 mm");
  await userEvent.keyboard("{Enter}");
  release();
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/draft just changed/);
  expect(server.values).toEqual([span("48 mm")]);
  await expect.element(field).toHaveValue("80 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([]);
  expect(update).toHaveBeenCalledTimes(3);
});

it("queues the next size on the actual draft when Enter crosses a merge", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  const theirs = { ...span("3 mm"), name: "half" };
  using update = vi
    .spyOn(server, "updateDraft")
    .mockImplementationOnce(async ({ variableChanges }) => {
      // Send, a different size, then our first Enter. Hold the stream back.
      server.sync(bracket);
      server.save("agent", bracket, [theirs]);
      server.save("user", bracket, [theirs, ...(variableChanges ?? [])]);
      return AsyncResult.success({ revision: server.revision });
    });
  await act(() => server.save("user", bracket, [span("90 mm")]));
  server.late = true;
  await userEvent.fill(field, "95 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([theirs, span("95 mm")]);
  await userEvent.fill(field, "100 mm");
  await userEvent.keyboard("{Enter}");
  server.late = false;
  await act(() => server.deliver("draft", "history"));
  await expect.poll(() => server.values).toEqual([theirs, span("100 mm")]);
  expect(update).toHaveBeenCalledTimes(2);
});

it("P4 types shared sizes by the rules of all others", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  await userEvent.fill(field, "1,500");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("alert")).toMatchTextContent(/without a comma/);
  // A row can only use the ones above it.
  await userEvent.fill(field, "#half * 2");
  await expect
    .element(screen.getByText("#half is not defined higher up in this Variable Studio."))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  const half = screen.getByLabelText("#half Value");
  await userEvent.fill(half, "#span / 4");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => server.values)
    .toEqual([{ elementId: SIZES, name: "half", expression: "#span / 4" }]);
  // A plain number gets no unit.
  await userEvent.fill(screen.getByLabelText("#holes Value"), "6");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values.at(-1)?.expression).toBe("6");
});

it("P5 P8 says where each variable comes from and who else uses it", async () => {
  await using panel = await openVariables({
    variableStudios: [
      { ...sizes, variables: [...sizes.variables, row("thk", "3 mm")] },
      { elementId: OnshapeElementId.make("c".repeat(24)), name: "More", variables: [] },
    ],
    variableTables: [sizesTable, ofOthers, { variables: [row("fromConfiguration", "1 mm")] }],
  });
  const { screen } = panel;
  const shared = screen.getByRole("region", { name: "Sizes" });
  await expect.element(shared.getByText("Also available in Side plate and Cover")).toBeVisible();
  // The bracket has a variable feature of that name.
  await expect.element(shared.getByText("This part sets its own.")).toBeVisible();
  await expect
    .element(
      screen.getByRole("region", { name: "More" }).getByText("Other Part Studios may use it too."),
    )
    .toBeVisible();
  const own = screen.getByRole("region", { name: "This part" });
  await expect.element(own.getByLabelText("#thk Value")).toHaveValue("12 mm");
  await expect.element(own.getByText("#fromConfiguration")).toBeVisible();
  const fixed = screen.getByRole("region", { name: "Variable Studio", exact: true });
  await expect.element(fixed.getByText("5 mm")).toBeVisible();
  await expect.element(fixed.getByText("Other document")).toBeVisible();
  expect(fixed.getByRole("textbox").query()).toBeNull();
});

it("names a Variable Studio that can only be changed in Onshape, when it is in this document", async () => {
  const [named, unnamed] = [
    OnshapeElementId.make("d".repeat(24)),
    OnshapeElementId.make("e".repeat(24)),
  ];
  const fixedTable = (tab: string, name: string) => ({
    // Of a fixed version, and Onshape can name this document in it.
    variableStudioReference: {
      referenceElementId: tab,
      referenceDocumentId: id,
      referenceVersionId: "f".repeat(24),
    },
    variables: [row(name, "1 mm")],
  });
  await using panel = await openVariables(
    { variableStudios: [], variableTables: [fixedTable(named, "gap"), fixedTable(unnamed, "rim")] },
    { [named]: "Clearances" },
  );
  const { screen } = panel;
  const known = screen.getByRole("region", { name: "Clearances", exact: true });
  await expect.element(known.getByText("#gap")).toBeVisible();
  await expect.element(known.getByText("These can only be changed in Onshape.")).toBeVisible();
  expect(known.getByText("Other document").query()).toBeNull();
  const other = screen.getByRole("region", { name: "Variable Studio", exact: true });
  await expect.element(other.getByText("#rim")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/cad-panel/locked-variable-studios.png" });
});

it("P11 lists a size that Onshape gives only the value of, with nothing to type in", async () => {
  const listed = (name: string, value: string | null) => ({
    ...row(name, ""),
    expression: null,
    value,
  });
  await using panel = await openVariables({
    variableStudios: [sizes],
    variableTables: [
      sizesTable,
      {
        variableStudioReference: { referenceElementId: "d".repeat(24) },
        variables: [listed("corner", "0.07 meter"), listed("odd", null)],
      },
    ],
  });
  const fixed = panel.screen.getByRole("region", { name: "Variable Studio", exact: true });
  await expect.element(fixed.getByText("#corner")).toBeVisible();
  await expect.element(fixed.getByText("70 mm")).toBeVisible();
  await expect.element(fixed.getByText("#odd")).toBeVisible();
  await expect.element(fixed.getByText("–")).toBeVisible();
  expect(fixed.getByRole("textbox").query()).toBeNull();
  // It may have the other one inside, and Onshape does not say.
  const maybe = fixed.getByText("May change with your new sizes.");
  expect(maybe.query()).toBeNull();
  await act(() => panel.server.save("agent", bracket, [span("90 mm")]));
  await expect.element(maybe.first()).toBeVisible();
});

it("P8 P10 keeps the sizes in sight when names are many or long", async () => {
  const long = "a_name_that_is_much_longer_than_the_list_is_wide";
  await using panel = await openVariables({
    variableStudios: [
      {
        ...sizes,
        variables: [row(long, "80 mm")],
        usedBy: ["One", "Two", "Three", "Four", "Five"],
      },
    ],
    variableTables: [sizesTable],
  });
  const { screen } = panel;
  await expect
    .element(screen.getByText("Also available in One, Two, Three and 2 more"))
    .toBeVisible();
  const list = screen.getByRole("region", { name: "Features and variables" }).element();
  const field = screen.getByLabelText(`#${long} Value`).element();
  expect(field.getBoundingClientRect().right).toBeLessThan(list.getBoundingClientRect().right);
});

it("P11 lists a part without tables as before", async () => {
  await using panel = await openVariables({ variableStudios: [], variableTables: [] });
  const { screen } = panel;
  await expect.element(screen.getByText("#thk")).toBeVisible();
  expect(screen.getByRole("heading").query()).toBeNull();
});

it.each(["Undo", "Restore"] as const)(
  "P12 %s does not go over an edit that is not on screen yet",
  async (title) => {
    await using panel = await openVariables();
    const { screen, server } = panel;
    const bored = change(bracket, BORE, "holeDiameterV3", "9 mm");
    await act(() => server.save("user", bored));
    if (title === "Restore") await screen.getByRole("button", { name: "Versions" }).click();
    const button = screen.getByRole("button", {
      name: title === "Undo" ? "Undo: Bore Diameter = 9 mm" : "Restore",
    });
    await expect.element(button).toBeVisible();
    server.late = true;
    server.save("agent", bored, [span("95 mm")]);
    await act(() => server.deliver("draft"));
    await button.click();
    await act(() => server.deliver("history"));
    await expect
      .element(screen.getByRole("alert"))
      .toMatchTextContent(/The draft just changed somewhere else/);
    expect(server.values).toEqual([span("95 mm")]);
    expect(server.features).toEqual(bored);
  },
);

it("P12 does not undo an edit that only the version list shows yet", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  await userEvent.fill(field, "100");
  await userEvent.keyboard("{Enter}");
  await expect.element(field).toHaveValue("100 mm");
  server.late = true;
  server.save("agent", bracket, [span("95 mm")]);
  await act(() => server.deliver("history"));
  await userEvent.keyboard("{Control>}z{/Control}");
  await act(() => server.deliver("draft"));
  await expect
    .element(screen.getByRole("alert"))
    .toMatchTextContent(/The draft just changed somewhere else/);
  expect(server.values).toEqual([span("95 mm")]);
});

it("P12 undoes while the version list is still loading", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  await act(() => server.forgetHistory());
  server.late = true;
  await userEvent.fill(screen.getByLabelText("#span Value"), "100");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([span("100 mm")]);
  await act(() => server.deliver("draft"));
  await userEvent.keyboard("{Control>}z{/Control}");
  await act(() => server.deliver("history"));
  await expect.poll(() => server.values).toEqual([]);
});

it("P12 undoes an edit of one's own that is not on screen yet", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  await act(() => server.save("user", change(bracket, BORE, "holeDiameterV3", "9 mm")));
  const undo = screen.getByRole("button", { name: "Undo: Bore Diameter = 9 mm" });
  await expect.element(undo).toBeVisible();
  server.late = true;
  await userEvent.fill(screen.getByLabelText("#span Value"), "100");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([span("100 mm")]);
  await undo.click();
  await act(() => server.deliver("draft", "history"));
  await expect.poll(() => server.values).toEqual([]);
  expect(expressionIn(server.features, BORE, "holeDiameterV3")).toBe("9 mm");
});

it("P13 a quick correction keeps the unit of the value just typed", async () => {
  await using panel = await openVariables();
  const { screen, server } = panel;
  const field = screen.getByLabelText("#span Value");
  server.late = true;
  await userEvent.fill(field, "1 in");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([span("1 in")]);
  await userEvent.fill(field, "2");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => server.values).toEqual([span("2 in")]);
});

it("P14 keeps the spaces inside a quoted text", async () => {
  const mark = row("mark", '"A B"', "ANY");
  await using panel = await openVariables({
    variableStudios: [{ ...sizes, variables: [mark] }],
    variableTables: [sizesTable],
  });
  const { screen, server } = panel;
  await userEvent.fill(screen.getByLabelText("#mark Value"), '  "A  B"  ');
  await userEvent.keyboard("{Enter}{Enter}");
  await expect.poll(() => server.values.at(-1)?.expression).toBe('"A  B"');
});

it("P15 P16 shows the new value beside a long formula, and a size that is gone", async () => {
  const old = "#overallLength - 2 * #edgeClearance - #bearingThickness";
  const table = { ...sizes, variables: [row("span", old)] };
  const gone = {
    elementId: OnshapeElementId.make("c".repeat(24)),
    name: "rib",
    expression: "3 mm",
  };
  await using screen = await render(
    <div className="w-75">
      <CadChangeList
        operations={[]}
        looks={undefined}
        baseFeatures={[]}
        values={valueChanges([table], [span("2 mm")], [gone])}
      />
    </div>,
  );
  const [first, second] = screen.getByRole("listitem").elements();
  const next = screen.getByText("2 mm", { exact: true }).element();
  // A row gets its height only once it is drawn.
  await expect
    .poll(() => {
      const [value, room] = [next, first!].map((one) => one.getBoundingClientRect());
      return value!.right <= room!.right && value!.bottom <= room!.bottom;
    })
    .toBe(true);
  expect(second?.textContent).toMatch(/#rib.*3 mm.*Not in the draft now/);
});

it("P17 a suppressed variable feature is not the part's own", async () => {
  await using panel = await openVariables({
    variableStudios: [{ ...sizes, variables: [row("thk", "3 mm")] }],
    variableTables: [sizesTable],
  });
  const { screen, server } = panel;
  await expect.element(screen.getByText("This part sets its own.")).toBeVisible();
  const suppressed = bracket.map((one) =>
    one.name === "#thk" ? { ...one, suppressed: true } : one,
  );
  await act(() => server.save("user", suppressed));
  await expect.element(screen.getByText("This part sets its own.")).not.toBeInTheDocument();
});
