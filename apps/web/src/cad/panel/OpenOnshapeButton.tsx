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
