import {
  newestAgentSidebarRowLayout,
  sidebarRowLayoutEditedAt,
} from "@t3tools/client-runtime/thread-row-layout";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { getClientSettings, persistClientSettingsUpdate } from "./useSettings";

// The newest set queued, so repeated config pushes do not queue it again while it saves.
let pendingSidebarRowLayoutSetAt = "";

/** A sidebar row layout set by an agent applies once per set, then local edits win. */
function adoptAgentSidebarRowLayout(): void {
  const newest = newestAgentSidebarRowLayout(
    appAtomRegistry.get(environmentServerConfigsAtom).values(),
    getClientSettings().sidebarRowLayoutSetAt,
  );
  if (newest === null || newest.setAt <= pendingSidebarRowLayoutSetAt) return;
  pendingSidebarRowLayoutSetAt = newest.setAt;
  // Compared again once queued, so a local edit saved meanwhile still wins.
  void persistClientSettingsUpdate((settings) =>
    settings.sidebarRowLayoutSetAt >= newest.setAt
      ? settings
      : { ...settings, sidebarRowLayout: newest.layout, sidebarRowLayoutSetAt: newest.setAt },
  ).catch(() => {
    // Retried on the next config change or launch.
    if (pendingSidebarRowLayoutSetAt === newest.setAt) pendingSidebarRowLayoutSetAt = "";
  });
}

/** The time to store with a layout edited or reset in this client's Settings. */
export function localSidebarRowLayoutSetAt(): string {
  return sidebarRowLayoutEditedAt(
    getClientSettings().sidebarRowLayoutSetAt,
    new Date().toISOString(),
  );
}

export function startSidebarRowLayoutAdoption(): () => void {
  adoptAgentSidebarRowLayout();
  return appAtomRegistry.subscribe(environmentServerConfigsAtom, adoptAgentSidebarRowLayout);
}
