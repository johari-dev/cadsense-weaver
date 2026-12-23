import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveLogicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content or pending keys to `project`. For an empty draft, the caller
 * should open the project's own draft to avoid replacing it and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (!composerDraftHasUserContent(draft) && !hasPendingKeys(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  store.setLogicalProjectDraftThreadId(deriveLogicalProjectKey(project), projectRef, draftId);
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
