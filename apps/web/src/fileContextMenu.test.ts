import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { useFileContextMenu } from "./fileContextMenu";

const state = vi.hoisted(() => ({
  config: {
    availableEditors: ["file-manager"],
    shellRevealInFileManager: true,
    shellRevealInFileManagerKind: "files",
    environment: { platform: { os: "linux" } },
  },
  openInEditor: vi.fn(async () => ({ _tag: "Success" })),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, select: (config: typeof state.config) => unknown) =>
    select(state.config),
}));
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock(import("./state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.openInEditor }));
const BASE_TARGET = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

describe("useFileContextMenu", () => {
  it("opens and reveals files on this computer", async () => {
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET).map((item) => item.id)).toEqual([
      "open",
      "reveal-in-folder",
    ]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("reveal-in-folder", { ...BASE_TARGET, filePath: "report.txt" });
    expect(state.openInEditor.mock.calls).toEqual([
      [
        {
          environmentId: BASE_TARGET.environmentId,
          input: { cwd: "/workspace/project/src/index.ts", editor: "file-manager", position: {} },
        },
      ],
      [
        {
          environmentId: BASE_TARGET.environmentId,
          input: {
            cwd: "/workspace/project/report.txt",
            editor: "file-manager",
            position: {},
            reveal: true,
          },
        },
      ],
    ]);
  });
});
