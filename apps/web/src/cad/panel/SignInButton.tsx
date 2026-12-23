import { T } from "gt-react";

import { Button } from "../../components/ui/button";
import { cadPanelSlots } from "./slots";

/** Nothing in an app that cannot open Onshape's sign-in page. */
export function SignInButton() {
  const { signIn } = cadPanelSlots;
  return signIn === null ? null : (
    <Button size="xs" onClick={signIn}>
      <T>Sign in to Onshape</T>
    </Button>
  );
}
