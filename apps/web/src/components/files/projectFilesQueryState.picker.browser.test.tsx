import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId, type ProjectSearchEntriesResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const searches = vi.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  requested: [] as string[],
}));

const primaryEnvironmentId = EnvironmentId.make("primary");
const activeThreadRef = {
  environmentId: primaryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
} as const;
const initialTarget = {
  environmentId: primaryEnvironmentId,
  cwd: "/repo",
  projectName: "demo-app",
  threadRef: activeThreadRef,
};

function searchKey(environmentId: EnvironmentId, cwd: string, query: string) {
  return JSON.stringify([environmentId, cwd, query]);
}

vi.mock(import("../../hooks/useActiveProjectTarget"), () => ({
  useActiveProjectTarget: vi.fn(),
}));
vi.mock(import("../../state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("../../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: (({
        environmentId,
        input,
      }: Parameters<typeof actual.projectEnvironment.searchEntries>[0]) => {
        searches.requested.push(input.query);
        return searches.atoms.get(searchKey(environmentId, input.cwd, input.query));
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
  };
});

import { act, fakeTimers, render } from "../../../test/render";
import { useActiveProjectTarget } from "../../hooks/useActiveProjectTarget";
import { useRightPanelStore } from "../../rightPanelStore";
import { ProjectFilePicker } from "./ProjectFilePicker";

function searchAtom(query: string, target = initialTarget) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchEntriesResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.atoms.set(searchKey(target.environmentId, target.cwd, query), atom);
  return atom;
}

function fileResults(...paths: ReadonlyArray<string>) {
  return AsyncResult.success({
    entries: paths.map((path) => ({ path, kind: "file" as const })),
    truncated: false,
  });
}

function resetSearches() {
  vi.mocked(useActiveProjectTarget).mockReturnValue(initialTarget);
  searches.atoms.clear();
  searches.requested.length = 0;
  return AtomRegistry.make();
}

describe("useProjectFilePickerQuery", () => {
  it.each([
    { change: "directory", environmentId: primaryEnvironmentId, cwd: "/other" },
    { change: "environment", environmentId: EnvironmentId.make("secondary"), cwd: "/repo" },
  ])(
    "hides old rows and errors when switching $change and opens the new file",
    async ({ environmentId, cwd }) => {
      const registry = resetSearches();
      const nextTarget = {
        environmentId,
        cwd,
        projectName: "other-app",
        threadRef: { environmentId, threadId: ThreadId.make("thread-2") },
      };
      const previous = searchAtom("");
      const next = searchAtom("", nextTarget);
      registry.set(previous, fileResults("src/previous.ts"));
      const setOpen = vi.fn();
      const picker = () => (
        <RegistryContext.Provider value={registry}>
          <ProjectFilePicker setOpen={setOpen} />
        </RegistryContext.Provider>
      );
      using openFile = vi
        .spyOn(useRightPanelStore.getState(), "openFile")
        .mockImplementation(() => {});
      using _timers = fakeTimers();
      await using screen = await render(picker(), { router: false });
      expect(screen.container.textContent).toContain("previous.ts");

      // Inspect the switch before the debounce can replace the old search.
      vi.mocked(useActiveProjectTarget).mockReturnValue(nextTarget);
      await screen.rerender(picker());
      expect(screen.container.textContent).not.toContain("previous.ts");
      expect(screen.container.textContent).toContain("Indexing workspace files…");
      await act(() => registry.set(previous, AsyncResult.fail(new Error("Old search failed"))));
      expect(screen.container.textContent).not.toContain("Old search failed");
      expect(screen.container.textContent).toContain("Indexing workspace files…");

      await act(() => vi.runOnlyPendingTimers());
      expect(screen.container.textContent).toContain("Indexing workspace files…");
      await act(() => registry.set(next, fileResults("src/current.ts")));
      await screen.getByRole("option", { name: /current\.ts/ }).click();
      expect(openFile).toHaveBeenCalledExactlyOnceWith(nextTarget.threadRef, "src/current.ts");
      expect(setOpen).toHaveBeenCalledWith(false);
    },
  );

  it("ignores stale Enter/click while a narrower search loads and opens the highlighted result once it arrives", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    const narrowedMulti = searchAtom("d");
    const narrowedSingle = searchAtom("de");
    const setOpen = vi.fn();

    // Isolated picker test; no router navigation is exercised.
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectFilePicker setOpen={setOpen} />
      </RegistryContext.Provider>,
      { router: false },
    );
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    await vi.waitFor(() => expect(searches.requested).toContain(""));
    registry.set(initial, fileResults("src/alpha.ts", "src/beta.ts", "src/gamma.ts"));
    await expect.element(screen.getByRole("option", { name: /beta\.ts/ })).toBeVisible();

    const search = screen.getByPlaceholder("Search files…");
    await userEvent.type(search, "d");
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => expect(searches.requested).toContain("d"));

    registry.set(narrowedMulti, fileResults("src/alpha.ts", "src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await userEvent.type(search, "e");
    await vi.waitFor(() => expect(searches.requested).toContain("de"));

    await userEvent.keyboard("{Enter}");
    await screen.getByRole("option", { name: /alpha\.ts/ }).click();
    expect(openFile).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();

    await userEvent.keyboard("{ArrowDown}");

    registry.set(narrowedSingle, fileResults("src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(activeThreadRef, "src/delta.ts");
    expect(setOpen).toHaveBeenCalledWith(false);
  });
});
