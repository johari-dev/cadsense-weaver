import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveLogicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import {
  type DraftId,
  draftHasContent,
  draftHasMessage,
  useComposerDraftStore,
} from "../composerDraftStore";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content to `project`. For an empty draft, the caller should open the
 * project's own draft to avoid replacing it and stranding browser tabs on it. CAD stays on its server, so
 * only a message moves to another one, and a draft with a part does not. That draft stays in the list.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (session === null || session.promotedTo != null) return false;
  const canMove =
    session.environmentId === project.environmentId
      ? draftHasContent(store, draftId)
      : draftHasMessage(store, draftId) && !session.cad?.isThere;
  if (!canMove) return false;
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  store.setLogicalProjectDraftThreadId(deriveLogicalProjectKey(project), projectRef, draftId);
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
