import type { CadAssembly } from "@t3tools/contracts";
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

/** To the assembly itself, for what can only be done there. */
export const AssemblyInOnshape = ({ on }: { readonly on: CadAssembly["ref"] }) => (
  <Button
    size="xs"
    variant="outline"
    className="shrink-0"
    render={
      <a
        href={`https://cad.onshape.com/documents/${on.documentId}/w/${on.workspaceId}/e/${on.elementId}`}
        target="_blank"
        rel="noreferrer"
      />
    }
  >
    <T>Open in Onshape</T>
  </Button>
);
