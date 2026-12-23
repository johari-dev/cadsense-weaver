import { ProviderInstanceId } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type ParsedLocation,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { validateSettingsScopeSearch } from "./settingsScope";
import { redirectSettingsEntry, retainSettingsScope } from "./settingsScopeNavigation";

import { Route as ProvidersRoute } from "../../routes/_chat.settings.providers";

const projectSearch = { project: "laptop:/home/user/My project" };

function createSettingsRouter() {
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
    validateSearch: validateSettingsScopeSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const general = createRoute({ getParentRoute: () => settings, path: "general" });
  const threads = createRoute({ getParentRoute: () => settings, path: "threads" });
  const providers = createRoute({
    getParentRoute: () => settings,
    path: "providers",
    validateSearch: ProvidersRoute.options.validateSearch,
  });
  return createRouter({
    routeTree: root.addChildren([settings.addChildren([general, threads, providers])]),
    history: createMemoryHistory({ initialEntries: ["/settings/general"] }),
  });
}

describe("settings scope navigation", () => {
  it.each(["/settings", "/settings/"])("redirects %s to General", (pathname) => {
    const location = { pathname, hash: "" } as ParsedLocation;
    expect(() => redirectSettingsEntry({ location })).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to: "/settings/general" }) }),
    );
  });

  it("clears the project when selecting all projects", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/threads", search: projectSearch, hash: "old-setting" });
    await router.navigate({ to: "/settings/threads", search: { project: undefined }, hash: "" });
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.hash).toBe("");
  });

  it("preserves the project through category and settings-search navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/threads", search: projectSearch });
    await router.navigate({ to: "/settings/general", hash: "", replace: true });
    expect(router.state.location.search).toEqual(projectSearch);
    await router.navigate({ to: "/settings/threads", hash: "default-model" });
    expect(router.state.location.search).toEqual(projectSearch);
    expect(router.state.location.hash).toBe("default-model");
  });

  it("drops a provider instance on category navigation and keeps the project", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/threads", search: projectSearch });
    await router.navigate({
      to: "/settings/providers",
      search: { instanceId: ProviderInstanceId.make("codex-work") },
    });
    expect(router.state.location.search).toEqual({ ...projectSearch, instanceId: "codex-work" });
    await router.navigate({ to: "/settings/general", hash: "" });
    expect(router.state.location.search).toEqual(projectSearch);
  });
});
