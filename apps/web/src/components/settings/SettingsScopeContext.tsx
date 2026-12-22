import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { createContext, type ReactNode, useContext } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";
import {
  applyPendingScopedWrites,
  pendingScopedWritesAtom,
  resolveScopedSettingsTargets,
  selectScopedSettingsEnvironments,
} from "./scopedSettings";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";

function useResolvedSettingsScope(search: SettingsScopeSearch) {
  const groups = useSettingsProjectGroups();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const scope = resolveSettingsScope(search, groups, environments, useMessages());
  const pendingWrites = useAtomValue(pendingScopedWritesAtom);
  const selected = selectScopedSettingsEnvironments(scope, environments, primaryEnvironmentId);
  const targets = resolveScopedSettingsTargets(
    scope,
    applyPendingScopedWrites(selected.connectedEnvironments, pendingWrites),
  );
  const target =
    targets.find((candidate) => candidate.environmentId === selected.environment?.environmentId) ??
    targets[0] ??
    null;
  return { scope, groups, search, ...selected, targets, target };
}

const SettingsScopeContext = createContext<
  | (ReturnType<typeof useResolvedSettingsScope> & {
      selectScope: (next: SettingsScopeSearch) => void;
    })
  | null
>(null);

export function SettingsScopeProvider({
  search,
  onChange,
  children,
}: {
  /** Empty on pages without a project picker, so their settings never save for one project. */
  search: SettingsScopeSearch;
  onChange: (next: SettingsScopeSearch) => void;
  children: ReactNode;
}) {
  const resolved = useResolvedSettingsScope(search);
  return (
    <SettingsScopeContext value={{ ...resolved, selectScope: onChange }}>
      {children}
    </SettingsScopeContext>
  );
}

export function useOptionalSettingsScope() {
  return useContext(SettingsScopeContext);
}

export function useSettingsScope() {
  const scope = useOptionalSettingsScope();
  if (scope === null) throw new Error("Settings scope must be read inside SettingsScopeProvider.");
  return scope;
}
