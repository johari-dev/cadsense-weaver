import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveLogicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import {
  type DraftId,
  draftHasCad,
  draftHasContent,
  useComposerDraftStore,
} from "../composerDraftStore";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content to `project`. For an empty draft, the caller should open the
 * project's own draft to avoid replacing it and stranding browser tabs on it. The same for one with a CAD
 * part and a project on another server, which does not have the part. That draft stays in the list.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    !draftHasContent(store, draftId) ||
    (session.environmentId !== project.environmentId && draftHasCad(session))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  store.setLogicalProjectDraftThreadId(deriveLogicalProjectKey(project), projectRef, draftId);
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
