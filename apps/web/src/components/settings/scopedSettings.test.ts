import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
  persistScopedSettingsPatch,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  selectScopedSettingsEnvironments,
} from "./scopedSettings";
import { resolveSettingsScope } from "./settingsScope";
import { useUpdateScopedSettings } from "./useScopedSettings";

const hook = vi.hoisted(() => ({
  settings: null as ServerSettings | null,
  scope: null as unknown,
  persistServer: vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => hook.persistServer) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: (() => ({ serverConfig: { settings: hook.settings } })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: hook.scope,
    environments: [environment("Server", { settings: hook.settings! })],
  })) as never,
}));

function environment(
  id: string,
  options: {
    connected?: boolean;
    loaded?: boolean;
    settings?: Partial<ServerSettings>;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: {
      phase: options.connected === false ? ("reconnecting" as const) : ("connected" as const),
    },
    serverConfig:
      options.loaded === false
        ? null
        : {
            settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
          },
  };
}

const laptop = environment("Laptop");
const server = environment("Server");
const offline = environment("Offline", { connected: false });
const loading = environment("Loading", { loaded: false });
const environments = [laptop, server, offline, loading];
const all = resolveSettingsScope({}, [], environments);

const projectId = ProjectId.make("project");
const laptopProjectId = ProjectId.make("laptop-project");
const member = {
  id: projectId,
  environmentId: server.environmentId,
  title: "Project",
  workspaceRoot: "/repo",
  physicalProjectKey: `${server.environmentId}:/repo`,
  defaultModelSelection: null,
  createdAt: "2026-09-07T00:00:00.000Z",
  updatedAt: "2026-09-07T00:00:00.000Z",
};
const laptopMember = {
  ...member,
  id: laptopProjectId,
  environmentId: laptop.environmentId,
  physicalProjectKey: `${laptop.environmentId}:/repo`,
};
const group: SidebarProjectSnapshot = {
  ...member,
  projectKey: "project-group",
  displayName: "Project",
  memberProjects: [member, laptopMember],
  memberProjectRefs: [
    { environmentId: server.environmentId, projectId },
    { environmentId: laptop.environmentId, projectId: laptopProjectId },
  ],
  pinned: false,
  archived: false,
};
const project = resolveSettingsScope({ project: group.projectKey }, [group], environments);
const single = resolveSettingsScope(
  { project: group.projectKey },
  [{ ...group, memberProjects: [member] }],
  environments,
);

describe("scoped settings targets", () => {
  it("refuses a save while the server is offline", () => {
    const scope = resolveSettingsScope({}, [], [offline]);
    const selected = selectScopedSettingsEnvironments(scope, [offline], offline.environmentId);
    expect(selected.connectedEnvironments).toEqual([]);
    expect(selected.environment).toBeNull();
    const plan = planScopedSettingsPatch(scope, [offline], { enableProviderUpdateChecks: false });
    expect(plan.serverWrites).toEqual([]);
    expect(plan.unavailableReason).not.toBeNull();
  });

  it("resolves each member's effective settings and source at project scope", () => {
    const overridden = environment("Server", {
      settings: {
        continueThreadsAfterServerUpdate: true,
        projectSettingsOverrides: { [projectId]: { continueThreadsAfterServerUpdate: false } },
      },
    });
    const targets = resolveScopedSettingsTargets(project, [laptop, overridden]);
    expect(
      targets.map((target) => [target.projectId, target.settings.continueThreadsAfterServerUpdate]),
    ).toEqual([
      [projectId, false],
      [laptopProjectId, true],
    ]);
    expect(scopedSettingsSource(targets, ["continueThreadsAfterServerUpdate"])).toBe("mixed");
    expect(scopedSettingsSource([targets[0]!], ["continueThreadsAfterServerUpdate"])).toBe(
      "project",
    );
    expect(scopedSettingsSource(targets, ["enableProviderUpdateChecks"])).toBe("environment");
    expect(scopedSettingsAreMixed(targets, ["continueThreadsAfterServerUpdate"])).toBe(true);
  });
});

describe("scoped settings writes", () => {
  it("writes an aggregate preference only to connected environments with loaded configuration", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(all, environments, { enableProviderUpdateChecks: false }),
      persistServer,
      persistClient,
    );
    expect(persistServer.mock.calls.map(([input]) => input.environmentId)).toEqual([
      laptop.environmentId,
      server.environmentId,
    ]);
    expect(persistClient).not.toHaveBeenCalled();
  });

  describe("a server that saves but drops keys it does not know", () => {
    const upgradedLaptop = (saved: Partial<ServerSettings>) =>
      vi.fn(async ({ environmentId }: { environmentId: EnvironmentId }) => ({
        _tag: "Success" as const,
        value: {
          ...DEFAULT_SERVER_SETTINGS,
          ...(environmentId === laptop.environmentId ? saved : {}),
        },
      }));
    const outcome = async (
      plan: ReturnType<typeof planScopedSettingsPatch>,
      persistServer: Parameters<typeof persistScopedSettingsPatch>[1],
    ) => {
      const result = await persistScopedSettingsPatch(plan, persistServer, vi.fn());
      return {
        saved: result.savedEnvironments.map(({ label }) => label),
        failed: result.failedEnvironments.map(({ label, message }) => ({ label, message })),
      };
    };
    const unsupported = [
      {
        label: server.label,
        message: "The server did not accept this setting.",
      },
    ];

    it("reports a dropped toggle", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { backgroundCompactionEnabled: true }),
          upgradedLaptop({ backgroundCompactionEnabled: true }),
        ),
      ).toEqual({ saved: [laptop.label], failed: unsupported });
    });

    it("accepts a write that matches what the environment already had", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { backgroundCompactionEnabled: false }),
          upgradedLaptop({}),
        ),
      ).toEqual({ saved: [laptop.label, server.label], failed: [] });
    });
  });

  it("persists client keys locally alongside server keys", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(resolveSettingsScope({}, [], [server]), [server], {
        wordWrap: false,
        enableProviderUpdateChecks: false,
      }),
      persistServer,
      persistClient,
    );
    expect(persistClient).toHaveBeenCalledExactlyOnceWith({ wordWrap: false });
    expect(persistServer).toHaveBeenCalledExactlyOnceWith({
      environmentId: server.environmentId,
      input: { patch: { enableProviderUpdateChecks: false } },
    });
  });

  it("writes project overrides into each member's entry on its environment", () => {
    const withExisting = environment("Server", {
      settings: {
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      },
    });
    const plan = planScopedSettingsPatch(project, [laptop, withExisting], {
      continueThreadsAfterServerUpdate: false,
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              enableAgentBrowserAccess: false,
              continueThreadsAfterServerUpdate: false,
            },
          },
        },
      },
      {
        environmentId: laptop.environmentId,
        label: laptop.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrides: {
            [laptopProjectId]: { continueThreadsAfterServerUpdate: false },
          },
        },
      },
    ]);
  });

  it("refuses environment-wide keys at project scope", () => {
    expect(
      planScopedSettingsPatch(project, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "This setting applies to all projects and cannot be overridden by one.",
    });
  });

  // regression: #35093 client settings saved in project scope overwrote the global default
  it("refuses client-only keys at project scope", () => {
    expect(
      planScopedSettingsPatch(project, environments, {
        browserDefaultViewport: { _tag: "freeform", width: 1440, height: 900 },
      }),
    ).toMatchObject({
      clientPatch: {},
      hasClientWrite: false,
      serverWrites: [],
      unavailableReason: "This setting applies to all projects and cannot be overridden by one.",
    });
  });

  it("clears overrides per member and removes an emptied entry", () => {
    const withOverrides = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: { continueThreadsAfterServerUpdate: false, enableAgentBrowserAccess: false },
        },
      },
    });
    const plan = planScopedSettingsClear(
      single,
      [laptop, withOverrides],
      ["continueThreadsAfterServerUpdate"],
    );
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: { projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } } },
      },
    ]);
    expect(
      planScopedSettingsClear(
        single,
        [laptop, withOverrides],
        ["continueThreadsAfterServerUpdate", "enableAgentBrowserAccess"],
      ).serverWrites[0]?.patch,
    ).toEqual({ projectSettingsOverrides: { [projectId]: null } });
  });

  it("never substitutes an environment-default write for an invalid scope", () => {
    const scope = resolveSettingsScope({ project: "removed" }, [group], environments);
    const plan = planScopedSettingsPatch(scope, environments, { enableAgentBrowserAccess: false });
    expect(plan.serverWrites).toEqual([]);
    expect(plan.hasClientWrite).toBe(false);
    expect(plan.unavailableReason).not.toBeNull();
  });

  it("waits for every target and identifies both RPC failures and rejected writes", async () => {
    const third = environment("Third");
    const fourth = environment("Fourth");
    const selected = [...environments, third, fourth];
    const scope = resolveSettingsScope({}, [], selected);
    const persistServer = vi
      .fn()
      .mockResolvedValueOnce({ _tag: "Success" })
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: "settings:write",
            message: "This connection lacks permission to change settings.",
          }),
        ),
      })
      .mockRejectedValueOnce(new Error("Disconnected during save"))
      .mockResolvedValueOnce({ _tag: "Success" });
    const result = await persistScopedSettingsPatch(
      planScopedSettingsPatch(scope, selected, { enableAgentBrowserAccess: false }),
      persistServer,
      vi.fn(),
    );
    expect(result.savedEnvironmentCount).toBe(2);
    expect(result.savedEnvironments.map(({ label }) => label)).toEqual([
      laptop.label,
      fourth.label,
    ]);
    expect(result.failedEnvironments.map(({ message }) => message)).toEqual([
      "This connection lacks permission to change settings.",
      "Disconnected during save",
    ]);
    expect(result.failedEnvironments.map(({ label }) => label)).toEqual([
      server.label,
      third.label,
    ]);
    expect(persistServer).toHaveBeenCalledTimes(4);
  });

  describe("rapid project saves on one environment", () => {
    const saving = (initial: ServerSettings) => {
      let stored = initial;
      const persistServer = vi.fn(async ({ input }: { input: { patch: ServerSettingsPatch } }) => {
        stored = applyServerSettingsPatch(stored, input.patch);
        return { _tag: "Success" as const, value: stored };
      });
      return { persistServer, stored: () => stored };
    };

    // regression: #18426 rapid project saves rebuilt overrides from a copy that trailed them
    it("keeps every edit and reset while the client's copy trails its saves", async () => {
      let copy: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      };
      const host = saving(copy);
      // No config push arrives, so the client's copy stays as it was before the first save.
      const write = createScopedSettingsWriter(() => copy);
      const save = (plan: Parameters<typeof write>[1]) =>
        write([environment("Server", { settings: copy })], plan, host.persistServer, vi.fn());
      await Promise.all([
        save((current) =>
          planScopedSettingsPatch(single, current, { continueThreadsAfterServerUpdate: false }),
        ),
        save((current) => planScopedSettingsClear(single, current, ["enableAgentBrowserAccess"])),
        save((current) =>
          planScopedSettingsPatch(single, current, { responseStreamingMode: "turn" }),
        ),
      ]);
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        continueThreadsAfterServerUpdate: false,
        responseStreamingMode: "turn",
      });
      // The first save's push arrives late, after the newer saves have finished.
      copy = (await host.persistServer.mock.results[0]!.value).value;
      await save((current) =>
        planScopedSettingsPatch(single, current, { threadTitleInstructions: "Short" }),
      );
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        continueThreadsAfterServerUpdate: false,
        responseStreamingMode: "turn",
        threadTitleInstructions: "Short",
      });
    });

    it("keeps a state another client restores once its own saves have come back", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(copy);
      const write = createScopedSettingsWriter(() => copy);
      const edit = async (patch: ServerSettingsPatch) => {
        await write(
          [environment("Server", { settings: copy })],
          (current) => planScopedSettingsPatch(single, current, patch),
          host.persistServer,
          vi.fn(),
        );
        copy = host.stored();
      };
      await edit({ continueThreadsAfterServerUpdate: false });
      const restored = host.stored().projectSettingsOverrides[projectId]!;
      await edit({ responseStreamingMode: "turn" });
      // Another client restores the first save's override, and its push reaches this client.
      await host.persistServer({
        input: { patch: { projectSettingsOverrides: { [projectId]: restored } } },
      });
      copy = host.stored();
      await edit({ threadTitleInstructions: "Short" });
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        continueThreadsAfterServerUpdate: false,
        threadTitleInstructions: "Short",
      });
    });

    it("keeps later saves when a repeated response's first echo arrives", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(copy);
      const write = createScopedSettingsWriter(() => copy);
      const edit = (patch: ServerSettingsPatch) =>
        write(
          [environment("Server", { settings: copy })],
          (current) => planScopedSettingsPatch(single, current, patch),
          host.persistServer,
          vi.fn(),
        );
      const responses = async () =>
        Promise.all(
          host.persistServer.mock.results.map(async (result) => (await result.value).value),
        );
      await edit({ continueThreadsAfterServerUpdate: false });
      await edit({ continueThreadsAfterServerUpdate: true });
      await edit({ continueThreadsAfterServerUpdate: false });
      const [first, second] = await responses();
      copy = first!;
      await edit({ responseStreamingMode: "turn" });
      // The same copy is still current for the next edit.
      await edit({ enableAgentBrowserAccess: true });
      copy = second!;
      await edit({ threadTitleInstructions: "Short" });
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        continueThreadsAfterServerUpdate: false,
        responseStreamingMode: "turn",
        enableAgentBrowserAccess: true,
        threadTitleInstructions: "Short",
      });
    });

    it("plans from a copy that changed after the last save, and saves again after a failure", async () => {
      let copy: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const host = saving(copy);
      const write = createScopedSettingsWriter(() => copy);
      const edit = (patch: ServerSettingsPatch) =>
        write(
          [environment("Server", { settings: copy })],
          (current) => planScopedSettingsPatch(single, current, patch),
          host.persistServer,
          vi.fn(),
        );
      host.persistServer.mockRejectedValueOnce(new Error("Disconnected"));
      expect(
        (await edit({ continueThreadsAfterServerUpdate: false })).failedEnvironments,
      ).toMatchObject([{ message: "Disconnected" }]);
      expect((await edit({ continueThreadsAfterServerUpdate: false })).savedEnvironmentCount).toBe(
        1,
      );
      // Another client replaces the override, and its push reaches this client.
      await host.persistServer({
        input: {
          patch: { projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } } },
        },
      });
      copy = host.stored();
      await edit({ responseStreamingMode: "turn" });
      expect(host.stored().projectSettingsOverrides[projectId]).toEqual({
        enableAgentBrowserAccess: false,
        responseStreamingMode: "turn",
      });
    });

    it("shows every queued edit, and drops an earlier edit once its save fails", async () => {
      hook.settings = DEFAULT_SERVER_SETTINGS;
      hook.scope = single;
      appAtomRegistry.set(pendingScopedWritesAtom, []);
      const first = Promise.withResolvers<unknown>();
      const second = Promise.withResolvers<unknown>();
      const secondSent = Promise.withResolvers<void>();
      const failure = { _tag: "Failure", cause: Cause.fail(new Error("Disconnected")) };
      hook.persistServer.mockReset();
      hook.persistServer.mockResolvedValue(failure);
      hook.persistServer.mockReturnValueOnce(first.promise).mockImplementationOnce(() => {
        secondSent.resolve();
        return second.promise;
      });
      let update: ReturnType<typeof useUpdateScopedSettings> | undefined;
      renderToStaticMarkup(
        createElement(() => {
          update = useUpdateScopedSettings();
          return null;
        }),
      );
      const shown = () =>
        applyPendingScopedWrites(
          [environment("Server", { settings: hook.settings! })],
          appAtomRegistry.get(pendingScopedWritesAtom),
        )[0]!.serverConfig!.settings.projectSettingsOverrides[projectId];

      update!({ continueThreadsAfterServerUpdate: false });
      update!({ responseStreamingMode: "turn" });
      update!({ enableAgentBrowserAccess: true });
      expect(shown()).toEqual({
        continueThreadsAfterServerUpdate: false,
        responseStreamingMode: "turn",
        enableAgentBrowserAccess: true,
      });

      first.resolve(failure);
      await secondSent.promise;
      expect(hook.persistServer).toHaveBeenLastCalledWith({
        environmentId: server.environmentId,
        input: {
          patch: { projectSettingsOverrides: { [projectId]: { responseStreamingMode: "turn" } } },
        },
      });
      expect(shown()).toEqual({ responseStreamingMode: "turn", enableAgentBrowserAccess: true });
      second.resolve(failure);
    });
  });
});

describe("model selection patches at project scope", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const saved = {
    instanceId: codex,
    model: "gpt-5.6",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const customized = environment("Server", {
    settings: {
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: saved,
          textGenerationModelSelection: saved,
        },
      },
    },
  });

  // regression: #16581 changing a project's model kept the old model's options
  it("replaces old options when changing model selections", () => {
    const plan = planScopedSettingsPatch(single, [customized], {
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
    expect(plan.serverWrites[0]?.patch.projectSettingsOverrides?.[projectId]).toEqual({
      defaultModelSelection: { instanceId: claude, model: "claude-opus-4-8" },
      textGenerationModelSelection: { instanceId: claude, model: "claude-sonnet-4-6" },
    });
  });
});
