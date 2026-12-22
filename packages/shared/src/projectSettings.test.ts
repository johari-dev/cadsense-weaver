import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "./model.ts";
import { resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");

describe("resolveProjectSettings", () => {
  it("applies overrides per key and reports their source", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      enableAgentBrowserAccess: true,
      sidebarAutoSettleAfterDays: 3,
      projectSettingsOverrides: {
        [projectId]: { enableAgentBrowserAccess: false, sidebarAutoSettleAfterDays: null },
      },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.enableAgentBrowserAccess).toBe(false);
    expect(resolved.settings.sidebarAutoSettleAfterDays).toBeNull();
    expect(resolved.settings.defaultRuntimeMode).toBe(settings.defaultRuntimeMode);
    expect(resolved.sources.enableAgentBrowserAccess).toBe("project");
    expect(resolved.sources.sidebarAutoSettleAfterDays).toBe("project");
    expect(resolved.sources.defaultRuntimeMode).toBe("environment");
    expect(resolveProjectSettings(settings, otherProjectId).settings.enableAgentBrowserAccess).toBe(
      true,
    );
  });

  it("honours the aggregate's own fields only until the server has folded them", () => {
    const aggregateModel = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
    const project = { defaultModelSelection: aggregateModel };
    const overrideModel = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4");
    const unfolded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: false },
      projectId,
      project,
    );
    expect(unfolded.settings.defaultModelSelection).toEqual(aggregateModel);
    expect(unfolded.sources.defaultModelSelection).toBe("project");
    const overridden = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsFolded: false,
        projectSettingsOverrides: { [projectId]: { defaultModelSelection: overrideModel } },
      },
      projectId,
      project,
    );
    expect(overridden.settings.defaultModelSelection).toEqual(overrideModel);
    const folded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: true },
      projectId,
      project,
    );
    expect(folded.settings.defaultModelSelection).toBeNull();
    expect(folded.sources.defaultModelSelection).toBe("environment");
  });

  it("keeps the environment default model when the override's provider is disabled", () => {
    const disabledSelection = createModelSelection(ProviderInstanceId.make("claudeAgent"), "opus");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
        },
      },
      projectSettingsOverrides: { [projectId]: { defaultModelSelection: disabledSelection } },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultModelSelection).toBeNull();
    expect(resolved.sources.defaultModelSelection).toBe("environment");
  });

  // regression: #17556 a hidden project default silently became the catalog's first model
  it.each([
    ["hidden", ["gpt-5.6-terra", "gpt-5.6-sol"], [], "gpt-6.1-sol", "environment"],
    ["visible", ["gpt-5.6-terra"], [], "gpt-5.6-sol", "project"],
  ] as const)(
    "resolves a %s project default model against the environment default",
    (_visibility, hiddenModels, customModels, expectedModel, expectedSource) => {
      const codex = ProviderInstanceId.make("codex");
      const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        defaultModelSelection: createModelSelection(codex, "gpt-6.1-sol"),
        providerInstances: {
          [codex]: { driver: ProviderDriverKind.make("codex"), config: { customModels } },
        },
        providerModelPreferences: { [codex]: { hiddenModels, modelOrder: [] } },
        projectSettingsOverrides: {
          [projectId]: { defaultModelSelection: createModelSelection(codex, "gpt-5.6-sol") },
        },
      });
      const resolved = resolveProjectSettings(settings, projectId);
      expect(resolved.settings.defaultModelSelection?.model).toBe(expectedModel);
      expect(resolved.sources.defaultModelSelection).toBe(expectedSource);
      expect(resolved.overrides.defaultModelSelection?.model).toBe("gpt-5.6-sol");
    },
  );

  it("moves text generation off an instance the project turned off", () => {
    const codex = ProviderInstanceId.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(codex, "gpt-5"),
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [codex]: { enabled: false } } },
      },
    };
    expect(
      resolveProjectSettings(settings, projectId).settings.textGenerationModelSelection.instanceId,
    ).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      resolveProjectSettings(settings, otherProjectId).settings.textGenerationModelSelection,
    ).toEqual(settings.textGenerationModelSelection);
  });
});

describe("projectSettingsOverrides patches", () => {
  it("replaces a project's entry, removes it with null, and drops empty entries", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { sidebarAutoSettleAfterDays: 5, enableAgentBrowserAccess: false },
        [otherProjectId]: { sidebarAutoSettleAfterDays: 7 },
      },
    });
    const replaced = applyServerSettingsPatch(first, {
      projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
    });
    expect(replaced.projectSettingsOverrides[projectId]).toEqual({
      enableAgentBrowserAccess: false,
    });
    expect(replaced.projectSettingsOverrides[otherProjectId]).toEqual({
      sidebarAutoSettleAfterDays: 7,
    });
    const emptied = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: {} },
    });
    expect(emptied.projectSettingsOverrides[projectId]).toBeUndefined();
    const removed = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: null },
    });
    expect(removed.projectSettingsOverrides).toEqual({
      [otherProjectId]: { sidebarAutoSettleAfterDays: 7 },
    });
  });

  it("derives the legacy per-key maps from the generic record", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { sidebarAutoSettleAfterDays: 5, enableAgentBrowserAccess: false },
        [otherProjectId]: { sidebarAutoSettleAfterDays: 7 },
      },
    });
    expect(settings.projectAgentBrowserAccessOverrides).toEqual({ [projectId]: false });
  });

  it("translates legacy per-key patches into the generic record", () => {
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: { [projectId]: { sidebarAutoSettleAfterDays: 5 } },
    });
    const written = applyServerSettingsPatch(current, {
      projectAgentBrowserAccessOverrides: { [projectId]: false, [otherProjectId]: true },
    });
    expect(written.projectSettingsOverrides).toEqual({
      [projectId]: { sidebarAutoSettleAfterDays: 5, enableAgentBrowserAccess: false },
      [otherProjectId]: { enableAgentBrowserAccess: true },
    });
    const cleared = applyServerSettingsPatch(written, {
      projectAgentBrowserAccessOverrides: { [projectId]: null, [otherProjectId]: null },
    });
    expect(cleared.projectSettingsOverrides).toEqual({
      [projectId]: { sidebarAutoSettleAfterDays: 5 },
    });
  });
});
