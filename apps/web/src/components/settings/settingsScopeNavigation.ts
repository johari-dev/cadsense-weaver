import { redirect, type ParsedLocation, type SearchMiddleware } from "@tanstack/react-router";

import type { SettingsScopeSearch } from "./settingsScope";

export const retainSettingsScope: SearchMiddleware<SettingsScopeSearch> = ({ search, next }) => {
  const result = next(search);
  if (Object.hasOwn(result, "project") || search.project === undefined) return result;
  return { project: search.project, ...result };
};

export function redirectSettingsEntry({ location }: { location: ParsedLocation }) {
  if (location.pathname.replace(/\/+$/, "") === "/settings") {
    throw redirect({ to: "/settings/general", replace: true });
  }
}
