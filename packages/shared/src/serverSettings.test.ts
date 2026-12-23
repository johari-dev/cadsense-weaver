import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { resolveServerBackgroundActivitySettings } from "./backgroundActivitySettings.ts";
import { createModelSelection } from "./model.ts";
import {
  applyServerSettingsPatch,
  fallbackTextGenerationModelSelection,
  modelFavoriteChanges,
  modelPreferencesMigrationPatch,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "./serverSettings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("fallbackTextGenerationModelSelection", () => {
  it("uses Big Pickle when only OpenCode is enabled", () => {
    expect(
      fallbackTextGenerationModelSelection({}, (instanceId) => instanceId === "opencode"),
    ).toEqual({ instanceId: "opencode", model: "opencode/big-pickle" });
    const threadDefault = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "opencode-go/glm-5.3",
    };
    const providerInstances = {
      [threadDefault.instanceId]: {
        driver: ProviderDriverKind.make("opencode"),
        config: { customModels: [threadDefault.model] },
      },
    };
    // An exhausted Go quota leaves the custom model unusable but Big Pickle still works.
    expect(
      fallbackTextGenerationModelSelection(
        providerInstances,
        (instanceId, _driver, model) =>
          instanceId === "opencode" && !model.startsWith("opencode-go/"),
        { defaultModelSelection: threadDefault },
      ),
    ).toEqual({ instanceId: "opencode", model: "opencode/big-pickle" });
  });
  it("replaces the sidebar row layout whole, so an empty one restores the stock layout", () => {
    const custom = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultSidebarRowLayout: { top: ["title"], keep: ["middle"] },
    });
    expect(
      applyServerSettingsPatch(custom, { defaultSidebarRowLayout: {} }).defaultSidebarRowLayout,
    ).toEqual({});
  });
  it.each(["claude_work"])("uses the configured driver's text model for %s", (id) => {
    const configured = ProviderInstanceId.make(id);
    const providerInstances = {
      [configured]: { driver: ProviderDriverKind.make("claudeAgent"), config: {} },
    };
    const fallback = fallbackTextGenerationModelSelection(
      providerInstances,
      (instanceId) => instanceId === configured,
    );
    expect(fallback).toEqual({ instanceId: configured, model: "claude-haiku-5-5" });
  });
  // Cursor retired Composer 2; its runs now fail with "Composer 2 is retired".
  it("uses Composer 2.5 when only Cursor is enabled", () => {
    expect(
      fallbackTextGenerationModelSelection({}, (instanceId) => instanceId === "cursor"),
    ).toEqual({ instanceId: "cursor", model: "composer-2.5" });
  });
});

describe("serverSettings helpers", () => {
  it("translates a shipped client's idle compaction switch into a mode", () => {
    const off = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { idleCompaction: "off" });
    expect([off.idleCompaction, off.compactIdleThreads]).toEqual(["off", false]);
    // Turning the old switch off keeps "Never" instead of reverting to the default.
    const stillOff = applyServerSettingsPatch(off, { compactIdleThreads: false });
    expect(stillOff.idleCompaction).toBe("off");
    const on = applyServerSettingsPatch(off, { compactIdleThreads: true });
    expect([on.idleCompaction, on.compactIdleThreads]).toEqual(["beforeCacheExpires", true]);
  });

  it("changes a cleanup rule without replacing the machine's other rules", () => {
    const enabled = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: { browserArtifactsAfterDays: 8, logsAfterDays: 30 },
    });
    expect(
      applyServerSettingsPatch(enabled, {
        storageCleanup: { browserArtifactsAfterDays: null },
      }).storageCleanup,
    ).toEqual({ browserArtifactsAfterDays: null, logsAfterDays: 30 });
  });

  it("still deep merges text generation selection when only options are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
      ],
    });
  });

  it("replaces text generation selection across providers without leaking stale options", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
    });
  });

  it("replaces providerInstances maps so omitted instance fields are cleared", () => {
    const codexId = ProviderInstanceId.make("codex");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex Work",
          accentColor: "#7c3aed",
          enabled: true,
          config: { homePath: "~/.codex" },
        },
      },
    };

    expect(
      applyServerSettingsPatch(current, {
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      }).providerInstances[codexId],
    ).toEqual({
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex Work",
      enabled: true,
      config: { homePath: "~/.codex" },
    });
  });

  it("keeps a project's providerInstances override when a patch entry omits the key", () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    const projectId = ProjectId.make("project-a");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          enableAgentBrowserAccess: true,
          providerInstances: { [instanceId]: { enabled: false } },
        },
      },
    };

    const patched = applyServerSettingsPatch(current, {
      projectSettingsOverrides: {
        [projectId]: { enableAgentBrowserAccess: false },
      },
    });

    expect(patched.projectSettingsOverrides[projectId]).toEqual({
      enableAgentBrowserAccess: false,
      providerInstances: { [instanceId]: { enabled: false } },
    });
  });

  // regression: #18334 a newer client must still see this server drop a key it does not know
  it("drops an override key this server does not know from a patch and keeps one it stored", () => {
    const projectId = ProjectId.make("project-a");
    const current = decodeServerSettings({
      projectSettingsFolded: true,
      projectSettingsOverrides: {
        [projectId]: { enableAgentBrowserAccess: true, addedByNewerServer: 3 },
      },
    });
    const patch = decodeServerSettingsPatch({
      projectSettingsOverrides: {
        [projectId]: {
          enableAgentBrowserAccess: false,
          addedByNewerServer: 4,
          addedByNewerClient: "x",
        },
      },
    });

    const updated = applyServerSettingsPatch(current, patch);
    expect(updated.projectSettingsOverrides[projectId]).toEqual({
      enableAgentBrowserAccess: false,
      addedByNewerServer: 3,
    });
    const reset = applyServerSettingsPatch(updated, {
      projectSettingsOverrides: { [projectId]: {} },
    });
    expect(reset.projectSettingsOverrides[projectId]).toEqual({ addedByNewerServer: 3 });
    expect(
      applyServerSettingsPatch(reset, {
        projectSettingsOverrides: { [projectId]: null },
      }).projectSettingsOverrides[projectId],
    ).toBeUndefined();
  });

  it("upserts and removes secretProviders per entry so concurrent edits cannot clobber", () => {
    const personal = SecretProviderId.make("personal");
    const work = SecretProviderId.make("work");
    const onePassword = (label: string, account: string) => ({
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account },
    });
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      secretProviders: { [personal]: onePassword("Personal", "my.1password.com") },
    };

    const added = applyServerSettingsPatch(current, {
      secretProviders: { [work]: onePassword("Work", "team.1password.com") },
    });
    expect(Object.keys(added.secretProviders)).toEqual([personal, work]);

    const removed = applyServerSettingsPatch(added, { secretProviders: { [personal]: null } });
    expect(Object.keys(removed.secretProviders)).toEqual([work]);
  });

  it("applies a text generator update only while the generator exists", () => {
    const id = ProviderInstanceId.make("openrouter");
    const generator = {
      kind: "openaiCompatible" as const,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "",
      enabled: true,
    };
    const saved = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      textGenerators: { [id]: generator },
    });
    const edited = applyServerSettingsPatch(saved, {
      textGenerators: { [id]: { update: { ...generator, enabled: false } } },
    });
    expect(edited.textGenerators[id]?.enabled).toBe(false);

    // Removed elsewhere while an editor was open: its save must not bring it back.
    const removed = applyServerSettingsPatch(edited, { textGenerators: { [id]: null } });
    const lateEdit = applyServerSettingsPatch(removed, {
      textGenerators: { [id]: { update: generator } },
    });
    expect(lateEdit.textGenerators).toEqual({});
  });

  it("stores background activity profiles as a versioned object and syncs legacy aliases", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "battery-saver",
        overrides: {},
      },
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "battery-saver",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("battery-saver");
    expect(Duration.toMillis(next.providerHealthRefreshInterval)).toBe(
      Duration.toMillis(Duration.minutes(15)),
    );
  });

  it("turns legacy interval patches into custom background activity overrides", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerHealthRefreshInterval: Duration.minutes(2),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "balanced",
      overrides: {
        providerHealthRefreshInterval: Duration.minutes(2),
      },
    });
    expect(resolveServerBackgroundActivitySettings(next).profile).toBe("balanced");
    expect(
      Duration.toMillis(
        resolveServerBackgroundActivitySettings(next).providerHealthRefreshInterval,
      ),
    ).toBe(120_000);
  });

  it("preserves legacy background activity settings when applying an unrelated patch", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivityProfile: "performance" as const,
      providerHealthRefreshInterval: Duration.minutes(4),
    };

    const next = applyServerSettingsPatch(current, {
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
      ),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        providerHealthRefreshInterval: Duration.minutes(4),
      },
    });
    expect(next.backgroundActivityProfile).toBe("performance");
    expect(Duration.toMillis(next.providerHealthRefreshInterval)).toBe(240_000);
  });
});

describe("synchronized model preferences", () => {
  const provider = ProviderInstanceId.make("codex_work");
  const legacy = {
    favorites: [{ provider, model: "sol" }],
    providerModelPreferences: { [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] } },
  };

  it("preserves unrelated models and providers during bulk visibility and order edits", () => {
    const otherProvider = ProviderInstanceId.make("claude_work");
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerModelPreferences: {
        ...legacy.providerModelPreferences,
        [otherProvider]: { hiddenModels: ["opus"], modelOrder: ["sonnet", "opus"] },
      },
    });
    const mobile = applyServerSettingsPatch(initial, {
      setModelsHidden: [{ provider, model: "luna", hidden: true }],
    });
    const web = applyServerSettingsPatch(mobile, {
      setModelsHidden: [
        { provider, model: "astra", hidden: false },
        { provider, model: "sol", hidden: true },
      ],
      setProviderModelOrder: { provider, modelOrder: ["sol", "luna", "astra"] },
    });
    expect(initial.providerModelPreferences?.[provider]).toEqual(
      legacy.providerModelPreferences[provider],
    );
    expect(web.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["luna", "sol"],
      modelOrder: ["sol", "luna", "astra"],
    });
    expect(web.providerModelPreferences?.[otherProvider]).toEqual(
      initial.providerModelPreferences?.[otherProvider],
    );
    expect(
      applyServerSettingsPatch(web, {
        setProviderModelOrder: { provider, modelOrder: [] },
      }).providerModelPreferences?.[provider],
    ).toEqual({ hiddenModels: ["luna", "sol"], modelOrder: [] });
  });

  it("migrates saved lists independently without claiming empty legacy lists", () => {
    expect(modelPreferencesMigrationPatch(DEFAULT_SERVER_SETTINGS, {})).toBeNull();
    const patch = modelPreferencesMigrationPatch(DEFAULT_SERVER_SETTINGS, legacy)!;
    const migrated = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch);
    expect(resolveModelPreferences(migrated)).toEqual(legacy);
    expect(modelPreferencesMigrationPatch(migrated, legacy)).toBeNull();
    const favoritesOnly = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { favorites: [] });
    expect(modelPreferencesMigrationPatch(favoritesOnly, legacy)).toEqual({
      migrateModelPreferences: { providerModelPreferences: legacy.providerModelPreferences },
    });
  });

  it("sets favorites without losing changes from other clients", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "sol", favorite: true }],
    });
    const second = applyServerSettingsPatch(first, {
      setModelFavorites: [{ provider, model: "astra", favorite: true }],
      migrateModelPreferences: { favorites: [] },
    });
    expect(second.favorites).toEqual([
      { provider, model: "sol" },
      { provider, model: "astra" },
    ]);
    const removed = applyServerSettingsPatch(second, {
      setModelFavorites: [{ provider, model: "sol", favorite: false }],
    });
    expect(removed.favorites).toEqual([{ provider, model: "astra" }]);
    expect(
      applyServerSettingsPatch(removed, {
        setModelFavorites: [{ provider, model: "astra", favorite: false }],
      }).favorites,
    ).toEqual([]);
  });

  it("unstars a favorite saved under an alias and stars it again by slug", () => {
    const other = ProviderInstanceId.make("codex_home");
    const model = (slug: string, aliases: ReadonlyArray<string>) => ({
      slug,
      name: slug,
      aliases,
      isCustom: false,
      capabilities: null,
    });
    // "carbon" is a slug here and an alias of another model. The slug wins.
    const providers = [
      { instanceId: provider, models: [model("carbon", ["default"]), model("flash", ["carbon"])] },
      { instanceId: other, models: [model("flash", ["default"])] },
    ];
    const favorites = [
      { provider, model: "default" },
      { provider, model: "carbon" },
      { provider, model: "default" },
      { provider, model: "sol" },
      { provider: other, model: "default" },
    ];
    expect(favorites.map((favorite) => resolveModelFavoriteSlug(providers, favorite))).toEqual([
      "carbon",
      "carbon",
      "carbon",
      "sol",
      "flash",
    ]);
    const row = { provider, model: "carbon" };
    const unstarred = applyServerSettingsPatch(
      { ...DEFAULT_SERVER_SETTINGS, favorites },
      { setModelFavorites: modelFavoriteChanges(providers, favorites, row, false) },
    );
    expect(unstarred.favorites).toEqual([favorites[3], favorites[4]]);
    expect(
      applyServerSettingsPatch(unstarred, {
        setModelFavorites: modelFavoriteChanges(providers, unstarred.favorites ?? [], row, true),
      }).favorites,
    ).toEqual([favorites[3], favorites[4], row]);
  });
});
