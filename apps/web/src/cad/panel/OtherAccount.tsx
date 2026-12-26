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
    /** Goes on with what failed, once somebody is signed in again. */
    readonly onChanged?: (() => void) | undefined;
  },
) {
  const gt = useGT();
  const wrong = useWrongAccount(props);
  const [isChanging, setChanging] = useState(false);
  const { changeAccount } = cadPanelSlots;
  if (wrong === null) return null;
  const change = async (ask: () => Promise<boolean>) => {
    setChanging(true);
    const isSignedIn = await ask();
    setChanging(false);
    if (isSignedIn) props.onChanged?.();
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
