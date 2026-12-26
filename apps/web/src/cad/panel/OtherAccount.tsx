import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useOnshapeStatus } from "../../state/onshape";
import { needsOtherAccount } from "./cadErrorText";
import { cadPanelSlots } from "./slots";

/** Whether `OtherAccount` has something to offer for this error. */
export function useNeedsOtherAccount(error: unknown): boolean {
  const status = useOnshapeStatus();
  return status._tag === "signed-in" && needsOtherAccount(error, status.accountId);
}

/** Who is signed in, and the way to another account, for an error that one could end. Else nothing. */
export function OtherAccount(props: {
  readonly error: unknown;
  /** Goes on with what failed, once somebody is signed in again. */
  readonly onChanged?: (() => void) | undefined;
}) {
  const gt = useGT();
  const status = useOnshapeStatus();
  const isNeeded = useNeedsOtherAccount(props.error);
  const [isChanging, setChanging] = useState(false);
  const { changeAccount } = cadPanelSlots;
  if (status._tag !== "signed-in" || !isNeeded) return null;
  const change = async () => {
    if (changeAccount === null) return;
    setChanging(true);
    const isSignedIn = await changeAccount();
    setChanging(false);
    if (isSignedIn) props.onChanged?.();
  };
  return (
    <>
      <p className="text-muted-foreground">{gt`Signed in as ${{ name: status.name }}`}</p>
      {changeAccount === null ? null : (
        <Button size="xs" disabled={isChanging} onClick={() => void change()}>
          <T>Switch account</T>
        </Button>
      )}
    </>
  );
}
