import type { CadPartStudioRef } from "@t3tools/contracts";
import { T } from "gt-react";

import { Button } from "../../components/ui/button";
import { needsOnshapeOpened } from "./cadErrorText";
import { cadPanelSlots } from "./slots";

/** Shown only for an error that opening Onshape can end. */
export function OpenOnshapeButton({ error }: { readonly error: unknown }) {
  // Opens Onshape's own page, also for someone who is signed in.
  const { signIn } = cadPanelSlots;
  return signIn === null || !needsOnshapeOpened(error) ? null : (
    <Button size="xs" onClick={signIn}>
      <T>Open Onshape</T>
    </Button>
  );
}

/** For what can only be done there. */
export const OpenTabInOnshape = ({
  tab,
}: {
  readonly tab: Pick<CadPartStudioRef, "documentId" | "workspaceId" | "elementId">;
}) => (
  <Button
    size="xs"
    variant="outline"
    className="shrink-0"
    render={
      <a
        href={`https://cad.onshape.com/documents/${tab.documentId}/w/${tab.workspaceId}/e/${tab.elementId}`}
        target="_blank"
        rel="noreferrer"
      />
    }
  >
    <T>Open in Onshape</T>
  </Button>
);
