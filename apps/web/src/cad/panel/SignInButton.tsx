import { T, useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { useIsSignInWindowOpen } from "../../state/onshape";
import { cadPanelSlots } from "./slots";

/** Nothing in an app that cannot open Onshape's sign-in page. Says so while that page is open. */
export function SignInButton() {
  const gt = useGT();
  const isOpen = useIsSignInWindowOpen();
  const { signIn } = cadPanelSlots;
  if (signIn === null) return null;
  return isOpen ? (
    <>
      <span role="status" className="text-muted-foreground">
        {gt`Waiting for you to sign in on Onshape's page…`}
      </span>
      <Button size="xs" variant="outline" className="shrink-0" onClick={signIn}>
        {gt`Show window`}
      </Button>
    </>
  ) : (
    <Button size="xs" className="shrink-0" onClick={signIn}>
      <T>Sign in to Onshape</T>
    </Button>
  );
}
