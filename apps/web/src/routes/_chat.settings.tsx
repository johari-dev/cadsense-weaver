import { workspaceAreaProps } from "../lib/workspaceFocus";
import { Outlet, createFileRoute, useLocation, useRouter } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { T, useGT, useMessages } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { Button } from "../components/ui/button";
import { useSettingsRestore } from "../components/settings/SettingsPanels";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { SettingsBreadcrumb } from "../components/settings/SettingsBreadcrumb";
import { SettingsSidebarNav } from "../components/settings/SettingsSidebarNav";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import { SETTINGS_DEVICE_ONLY_PATHS } from "../components/settings/SettingsScopeSentence";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useRenderedSettingsPathname } from "../components/settings/useRenderedSettingsPathname";
import { validateSettingsScopeSearch } from "../components/settings/settingsScope";
import {
  redirectSettingsEntry,
  retainSettingsScope,
} from "../components/settings/settingsScopeNavigation";
import {
  getSettingsSearchTargetScope,
  isSettingsSearchScopeAvailable,
} from "../components/settings/settingsSearch";

function RestoreDefaultsButton({ onRestored }: { onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(onRestored);
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="size-3.5" />
      <span className="max-sm:sr-only">
        <T>Restore defaults</T>
      </span>
    </Button>
  );
}

function SettingsScopeBoundary({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { scope } = useSettingsScope();
  const gt = useGT();
  const m = useMessages();
  // A pending navigation's hash targets the page still loading, not the one on screen.
  const hash = useLocation({
    select: (location) => (location.pathname === pathname ? location.hash : ""),
  });
  const searchTarget = getSettingsSearchTargetScope(hash);
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    !isSettingsSearchScopeAvailable(searchTarget.scope, scope.kind)
  ) {
    return searchTarget.scope === "project" ? (
      <SettingsScopeNotice target="project" targetId={hash}>
        {gt`${{ title: m(searchTarget.title) }} belongs to a project. Choose one to continue.`}
      </SettingsScopeNotice>
    ) : (
      <SettingsScopeNotice target="all" targetId={hash}>
        {gt`${{ title: m(searchTarget.title) }} applies to all projects.`}
      </SettingsScopeNotice>
    );
  }
  if (scope.kind === "unavailable" && pathname !== "/settings/projects") {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">{scope.message}</p>
      </SettingsPageContainer>
    );
  }
  return children;
}

function SettingsContentLayout() {
  const gt = useGT();
  const contentArea = workspaceAreaProps("settings", 1, gt`Settings content`);
  const navPathname = useLocation({ select: (location) => location.pathname });
  const pathname = useRenderedSettingsPathname();
  const { search } = useSettingsScope();
  // These pages follow the picked project in place, without losing an open editor.
  const contentScopeKey =
    pathname === "/settings/providers" || pathname === "/settings/tools"
      ? "all"
      : (search.project ?? "all");
  const [restoreSignal, setRestoreSignal] = useState(0);

  return (
    <AppRouteModal label={gt`Settings`}>
      <div className="relative flex min-h-0 flex-1">
        <SettingsSidebarNav pathname={navPathname} />
        <div {...contentArea} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
            <SettingsBreadcrumb pathname={pathname} />
            <div className="ms-auto flex shrink-0 items-center gap-1">
              {pathname === "/settings/general" ? (
                <RestoreDefaultsButton onRestored={() => setRestoreSignal((value) => value + 1)} />
              ) : null}
              <AppRouteModalClose />
            </div>
          </header>
          <div key={`${contentScopeKey}:${restoreSignal}`} className="min-h-0 flex flex-1 flex-col">
            <SettingsScopeBoundary pathname={pathname}>
              <Outlet />
            </SettingsScopeBoundary>
          </div>
        </div>
      </div>
    </AppRouteModal>
  );
}

function SettingsRouteLayout() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const pathname = useRenderedSettingsPathname();
  return (
    <SettingsScopeProvider
      search={SETTINGS_DEVICE_ONLY_PATHS.has(pathname) ? {} : search}
      onChange={(next) => {
        void navigate({
          // Read at call time: subscribing would hand every scope consumer a new context value on
          // each click. A pending navigation's target wins over the page still on screen.
          to: router.state.location.pathname,
          // Always send the key, so retainSettingsScope takes "all projects" as an explicit choice.
          search: () => ({ project: next.project }),
          hash: "",
          resetScroll: false,
        });
      }}
    >
      <SettingsContentLayout />
    </SettingsScopeProvider>
  );
}

export const Route = createFileRoute("/_chat/settings")({
  validateSearch: validateSettingsScopeSearch,
  search: { middlewares: [retainSettingsScope] },
  beforeLoad: redirectSettingsEntry,
  component: SettingsRouteLayout,
});
