import { useMessages } from "gt-react";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useProjects } from "../../state/entities";

export function useSettingsProjectGroups() {
  const projects = useProjects();
  const m = useMessages();
  return buildSidebarProjectSnapshots({ projects }, m).sort((a, b) =>
    a.displayName.localeCompare(b.displayName),
  );
}
