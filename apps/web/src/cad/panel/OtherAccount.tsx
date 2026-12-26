import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useOnshapeSession } from "./CadNotes";
import { needsOtherAccount } from "./cadErrorText";
import { cadPanelSlots } from "./slots";
import type { CadActions } from "./useCadActions";

interface Props {
  readonly actions: Pick<CadActions, "threadRef">;
  readonly error: unknown;
}

/** Who is signed in, if another account could end this error. Else null. */
export function useWrongAccount({ actions, error }: Props) {
  const session = useOnshapeSession(actions.threadRef).data;
  return session?._tag === "signed-in" && needsOtherAccount(error, session.accountId)
    ? session
    : null;
}

/** Says who is signed in, and leads to another account, for an error that one could end. Else nothing. */
export function OtherAccount(
  props: Props & {
    /** For the click. Answers what to go on with, once somebody is signed in again. */
    readonly onSwitch?: (() => () => void) | undefined;
  },
) {
  const gt = useGT();
  const wrong = useWrongAccount(props);
  const [isChanging, setChanging] = useState(false);
  const { changeAccount } = cadPanelSlots;
  if (wrong === null) return null;
  const change = async (ask: () => Promise<boolean>) => {
    const goOn = props.onSwitch?.();
    setChanging(true);
    const isSignedIn = await ask();
    setChanging(false);
    if (isSignedIn) goOn?.();
  };
  return (
    <>
      <p className="text-muted-foreground">{gt`Signed in as ${{ name: wrong.name }}`}</p>
      {changeAccount === null ? null : (
        <Button
          size="xs"
          variant="outline"
          disabled={isChanging}
          onClick={() => void change(changeAccount)}
        >
          <T>Switch account</T>
        </Button>
      )}
    </>
  );
}
