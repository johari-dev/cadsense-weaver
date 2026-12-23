import { describe, expect, it } from "vite-plus/test";
import { mSource, type Msg } from "gt-react";

import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  isSettingsSearchScopeAvailable,
  searchSettings,
  settingsNavGroups,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "storage-artifacts",
    title: "Artifacts and logs",
    to: "/settings/storage",
    searchTerms: ["disk space cleanup"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("artifacts", ITEMS).map((item) => item.id)).toEqual([
      "storage-artifacts",
    ]);
    expect(searchSettings("storage", ITEMS).map((item) => item.id)).toEqual(["storage-artifacts"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mSource(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const translatedSection = (message: string | Msg) =>
      message === SETTINGS_SECTION_LABELS["/settings/storage"] ? "Lagring" : mSource(message);
    expect(searchSettings("lagring", ITEMS, translatedSection).map((item) => item.id)).toEqual([
      "storage-artifacts",
    ]);
  });

  it("shows the Secrets page in nav and search only when the server enables secret providers", () => {
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups(enabled).flatMap((group) => group.paths);
      const searchPaths = searchSettings(
        "secret",
        filterAvailableSettingsSearchItems({
          hasProviderSettings: true,
          hasSecretProviders: enabled,
        }),
      ).map((item) => item.to);
      expect(navPaths.includes("/settings/secrets")).toBe(enabled);
      expect(searchPaths.includes("/settings/secrets")).toBe(enabled);
    }
  });

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "delete-confirmation"]),
    );
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("cleanup disk", ITEMS).map((item) => item.id)).toEqual([
      "storage-artifacts",
    ]);
    expect(
      searchSettings("default model")
        .slice(0, 1)
        .map((item) => item.id),
    ).toEqual(["default-model"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasProviderSettings: false,
      hasSecretProviders: false,
    });
    const gatedIds = new Set<string>([
      "provider-auto-update",
      "provider-health-check-interval",
      "secret-providers",
      "text-generators",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("opens project defaults for all projects or for one", () => {
    const { scope } = getSettingsSearchTargetScope("thread-title-instructions")!;
    expect(isSettingsSearchScopeAvailable(scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
    expect(isSettingsSearchScopeAvailable("all", "project")).toBe(false);
  });
});
