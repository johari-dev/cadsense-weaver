import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  type CadModelFile,
  type CadReadModelInput,
  CadRequestError,
  type ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { draftOf, installFakeCad, MOVED, SYNCED } from "../../../test/fakeCad";
import {
  type Color,
  createFakeViewer,
  frame,
  MODEL_BYTES,
  modelBytes,
  seenIn,
} from "../../../test/fakeCadViewer";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { act, render } from "../../../test/render";
import { type CadModelSlotProps, cadPanelSlots } from "../panel/slots";
import { CadModelView } from "./CadModelView";

// Failures these guard against: the panel is told a model is live while another is on screen, so it
// labels and measures the wrong one; a thread's text appears without its model's picture, or with
// another thread's.

let viewer: ReturnType<typeof createFakeViewer> | undefined;
vi.mock(import("../viewer/cadViewer"), () => ({
  createCadViewer: () => (viewer = createFakeViewer()).viewer,
}));
vi.mock(import("./downloadModel"), () => ({
  // The address ends with the model's id.
  downloadModel: async (url: string) => modelBytes(new URL(url).pathname.split("/").at(-1)!),
}));

const socket = installFakeSocket();

async function openApp(names: ReadonlyArray<string>) {
  const threads = names.map((name) => threadWithHistory(name, 1));
  const stack = new AsyncDisposableStack();
  stack.use(socket);
  stack.use(installFakeEnvironment(threads));
  const cad = stack.use(installFakeCad({ draft: draftOf([], 1) }));
  const models = new Map<string, Color>();
  const asked: Array<ThreadId> = [];
  stack.use(
    answerRpc(CAD_WS_METHODS.readModel, ({ threadId, source }: CadReadModelInput) => {
      asked.push(threadId);
      const modelId = models.get(threadId);
      if (!modelId) return Effect.fail(new CadRequestError({ reason: "no-model" }));
      return Effect.succeed({
        modelId,
        source,
        microversionId: SYNCED,
        relativeUrl: `/api/assets/test/${modelId}`,
        byteLength: MODEL_BYTES,
      } satisfies CadModelFile);
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 700);
  for (const { id } of threads) {
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, id), "cad");
  }
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  const panel = () => document.querySelector(`section[aria-label^="CAD"]`);
  return {
    cad,
    models,
    asked,
    show: async () => {
      stack.use(await render(<AppRoot router={router} />, { router: false }));
    },
    row: (name: string) => page.getByText(`Thread ${name}`, { exact: true }).first(),
    seen: () => {
      const element = panel();
      return element && seenIn(element);
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("says a model is live only while that model is on screen", async () => {
  await using app = await openApp(["cad-live"]);
  const told: Array<string> = [];
  const shipped = cadPanelSlots.Model;
  using _slot = {
    [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model: shipped }),
  };
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => (
      <CadModelView {...props}>
        {(phase, live) => {
          const what = `${props.revision === SYNCED ? "old" : "new"} revision: ${phase}`;
          told.push(phase === "live" ? `${what} ${viewer!.drawn()}` : what);
          expect(live !== null).toBe(phase === "live");
          return props.children(phase, live);
        }}
      </CadModelView>
    ),
  });
  app.models.set("cad-live", "red");
  await app.show();
  await vi.waitFor(() => expect(told.at(-1)).toBe("old revision: live red"));
  app.models.set("cad-live", "green");
  await act(() => app.cad.set({ draft: draftOf([], 2, MOVED) }));
  await vi.waitFor(() => expect(told.at(-1)).toBe("new revision: live green"));
  expect(new Set(told.filter((line) => line.includes("live")))).toEqual(
    new Set(["old revision: live red", "new revision: live green"]),
  );
});

it("shows a thread's text and its model's picture in the same frame", async () => {
  await using app = await openApp(["cad-first", "cad-second"]);
  app.models.set("cad-first", "red").set("cad-second", "blue");
  await app.show();
  await vi.waitFor(() => expect(app.seen()).toBe("red"));
  await app.row("cad-second").click();
  await vi.waitFor(() => expect(app.seen()).toBe("blue"));
  // Long enough for the first thread's still to be there.
  const asked = app.asked.length;
  await app.row("cad-first").hover();
  await vi.waitFor(() => expect(app.asked.length).toBeGreaterThan(asked));

  const frames: Array<string> = [];
  let watching = true;
  const watched = (async () => {
    while (watching) {
      const text = document.body.textContent ?? "";
      const thread = ["cad-first", "cad-second"].find((id) => text.includes(`Answer 0 for ${id}.`));
      frames.push(`${thread ?? "no text"}, ${app.seen() ?? "no picture"}`);
      await frame();
    }
  })();
  await app.row("cad-first").click();
  await vi.waitFor(() => expect(frames.at(-1)).toBe("cad-first, red"));
  watching = false;
  await watched;
  expect([...new Set(frames)]).toEqual(["cad-second, blue", "cad-first, red"]);
});
