import type { ScopedProjectRef } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readProject } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** Gives a draft that moved project the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const selection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : project?.defaultModelSelection;
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
