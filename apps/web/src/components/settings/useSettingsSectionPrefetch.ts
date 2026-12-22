import { useRouter } from "@tanstack/react-router";

import type { SettingsPath } from "./settingsSearch";

/** Starts loading a settings section's lazy route chunk on hover or focus. */
export function useSettingsSectionPrefetch() {
  const router = useRouter();
  return (to: SettingsPath) => void router.preloadRoute({ to });
}
