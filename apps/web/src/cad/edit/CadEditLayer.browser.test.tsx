import {
  CadDraft,
  type CadOperation,
  CadRequestError,
  OnshapeFeature,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { act, render } from "../../../test/render";
import type { CadEditPick, CadEditViewer, UpdateDraft } from "./cadEditing";
import { CadEditLayer } from "./CadEditLayer";
import { setSize } from "./cadFeatures";
import recordedBracket from "./fixtures/bracket-features.json";

const bracket = Schema.decodeSync(Schema.Array(OnshapeFeature))(recordedBracket);
const BORE = "FXEi5JvwYdi27Gf_1";
const BOSS = "FY8eGwEqn96FmJ0_1";
const BASE = "Fu0xCdVJqnUeu0z_0";

type Features = ReadonlyArray<OnshapeFeature>;
type Author = "user" | "agent";

const id = "0123456789abcdef01234567";
const makeDraft = Schema.decodeUnknownSync(CadDraft);

/** The server's side of the draft: one list, a revision that goes up, and every version kept. */
class StandInServer {
  readonly #listeners = new Set<() => void>();
  readonly #versions: Array<{ features: Features; author: Author }> = [
    { features: bracket, author: "user" },
  ];
  /** Set to hold saves until the test lets them through. */
  gate: Promise<void> | null = null;
  state = this.#read();

  #read() {
    const { features } = this.#versions.at(-1)!;
    return {
      draft: makeDraft({
        manifest: {
          formatVersion: 1,
          name: "Bracket",
          source: { documentId: id, workspaceId: id, elementId: id, microversionId: id },
          accountId: id,
          apiVersion: "v17",
          serializationVersion: "1.2.26",
          libraryVersion: 3149,
          featureStatuses: {},
          syncedAt: "2026-12-23T06:00:00.000Z",
        },
        baseFeatures: bracket,
        workingFeatures: features,
        variableTables: [],
        revision: this.#versions.length,
        operations: [],
        workingFilesProblem: null,
      }),
      history: this.#versions
        .map((version, index) => ({
          revision: index + 1,
          author: version.author,
          savedAt: "2026-12-23T06:00:00.000Z",
          contentId: JSON.stringify(version.features),
        }))
        .toReversed(),
    };
  }

  save(author: Author, features: Features) {
    this.#versions.push({ author, features });
    this.state = this.#read();
    for (const listener of this.#listeners) listener();
  }

  /** A fresh page: nothing is left but what the server saved. */
  get features(): Features {
    return this.state.draft.workingFeatures;
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly readVersion = async (revision: number) => this.#versions[revision - 1]?.features ?? null;

  readonly updateDraft: UpdateDraft = async ({ revision, operations }) => {
    await this.gate;
    if (revision !== this.state.draft.revision) {
      return AsyncResult.failure(Cause.fail(new CadRequestError({ reason: "draft-changed" })));
    }
    this.save("user", operations.reduce(applyOne, this.features));
    return AsyncResult.success({ revision: this.state.draft.revision });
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
  readonly project = () => this.screen;

  clickFace(featureIds?: ReadonlyArray<string>) {
    const pick = {
      kind: "face",
      id: "JUC",
      point: [0, 0, 0],
      ...(featureIds && { featureIds }),
    } as const;
    return act(() => this.#select.forEach((listener) => listener(pick)));
  }
  turnTo(screen: StandInViewer["screen"]) {
    this.screen = screen;
    for (const listener of this.#view) listener();
  }
}

function Panel(props: {
  server: StandInServer;
  viewer: StandInViewer;
  readOnly?: boolean;
  thread?: string;
}) {
  const { server, viewer } = props;
  const state = useSyncExternalStore(server.subscribe, () => server.state);
  const [chat, setChat] = useState("");
  return (
    <>
      <div className="relative h-125 w-190">
        <button type="button" className="absolute inset-0">
          Model
        </button>
        <CadEditLayer
          {...state}
          threadRef={{
            environmentId: EnvironmentId.make("environment-1"),
            threadId: ThreadId.make(props.thread ?? "thread-1"),
          }}
          readOnly={props.readOnly ?? false}
          readVersion={server.readVersion}
          toolbar
          updateDraft={server.updateDraft}
          viewer={viewer}
          viewTools={null}
        />
      </div>
      <textarea aria-label="Chat" onChange={(event) => setChat(event.target.value)} value={chat} />
    </>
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

it("types a size on the clicked face, keeps its unit and marks the shape as old", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await expect.element(size).toHaveFocus();
  // The number alone is selected, so typing replaces it and keeps the unit.
  await userEvent.keyboard("9.5{Enter}");
  await expect.element(size).toHaveValue("9.5 mm");
  expect(expressionIn(panel.server.features, BORE, "holeDiameterV3")).toBe("9.5 mm");
  await expect.element(panel.screen.getByText("Before: 8 mm")).toBeVisible();
  await expect
    .element(panel.screen.getByText("The model still shows the old shape. It updates after Apply."))
    .toBeVisible();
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

it("keeps what was typed when the agent changes the same size first", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BORE]);
  const size = panel.screen.getByRole("textbox", { name: "Bore Diameter" });
  await userEvent.fill(size, "9 mm");
  await act(() => panel.server.save("agent", change(bracket, BORE, "holeDiameterV3", "12 mm")));
  await userEvent.keyboard("{Enter}");
  await expect
    .element(panel.screen.getByRole("alert"))
    .toHaveTextContent("This changed to 12 mm while you were typing. Press Enter to replace it.");
  await expect.element(size).toHaveValue("9 mm");
  expect(expressionIn(panel.server.features, BORE, "holeDiameterV3")).toBe("12 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => expressionIn(panel.server.features, BORE, "holeDiameterV3")).toBe("9 mm");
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
  await expect.element(screen.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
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

it("says what was not saved when another face is clicked", async () => {
  await using panel = await open();
  await panel.viewer.clickFace([BASE]);
  await userEvent.keyboard("{Control>}a{/Control}12{Enter}");
  await panel.viewer.clickFace([BORE]);
  await expect
    .element(
      panel.screen.getByText("Base Depth was not saved. Add a unit, such as 6 mm or 0.25 in."),
    )
    .toBeVisible();

  // The same when the server refuses it after the field is gone.
  let letThrough = () => {};
  panel.server.gate = new Promise((resolve) => {
    letThrough = resolve;
  });
  await userEvent.keyboard("9{Enter}");
  await panel.viewer.clickFace([BOSS]);
  await act(() => panel.server.save("agent", change(bracket, BASE, "depth", "14 mm")));
  letThrough();
  await expect.element(panel.screen.getByText(/^Bore Diameter was not saved\./)).toBeVisible();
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

it("restores an earlier version as a step of its own", async () => {
  await using panel = await open();
  await act(() => {
    panel.server.save("agent", bracket.slice(0, -3));
    panel.server.save("user", bracket.slice(0, -4));
  });
  await panel.screen.getByRole("button", { name: /\d+ features/ }).click();
  await panel.screen.getByRole("button", { name: "Versions" }).click();
  await expect.element(panel.screen.getByText("Synced from Onshape")).toBeVisible();
  await expect.element(panel.screen.getByText("3 changes")).toBeVisible();
  await panel.screen.getByRole("button", { name: "Restore" }).last().click();
  await expect.poll(() => panel.server.features).toEqual(bracket);
  await expect.element(panel.screen.getByRole("button", { name: "Undo: 4 changes" })).toBeEnabled();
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

it("allows no edits while a batch is running", async () => {
  await using panel = await open(true);
  await act(() => panel.server.save("agent", change(bracket, BORE, "holeDiameterV3", "9 mm")));
  await panel.viewer.clickFace([BORE]);
  await expect.element(panel.screen.getByText("9 mm", { exact: true })).toBeVisible();
  await expect.element(panel.screen.getByRole("button", { name: "Delete Bore" })).toBeDisabled();
  await expect
    .element(panel.screen.getByRole("button", { name: "Undo", exact: true }))
    .toBeDisabled();
  expect(panel.screen.container.querySelector("input")).toBeNull();
});
