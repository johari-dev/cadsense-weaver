import type { CadLocalCopyStatus, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { CadLinkField } from "./CadLinkField";
import { OpenOnshapeButton } from "./OpenOnshapeButton";
import { SignInButton } from "./SignInButton";
import { cadPanelSlots } from "./slots";
import { useCadActions } from "./useCadActions";

/**
 * Asks which empty Part Studio a part goes to and sends it there. For a part that Onshape has never
 * seen, and for one whose place somebody else has filled before its first merge.
 */
export function CadFirstSend(props: {
  readonly threadRef: ScopedThreadRef;
  readonly copy: NonNullable<CadLocalCopyStatus["copy"]>;
  readonly syncing: boolean;
  /** Whether the user asked to send, and so is asked for the link. */
  readonly isAsking: boolean;
  readonly onAsk: (isAsking: boolean) => void;
}) {
  const { threadRef, copy, syncing, isAsking, onAsk } = props;
  const { environmentId } = threadRef;
  const session = useEnvironmentQuery(cadEnvironment.session({ environmentId, input: {} })).data;
  const actions = useCadActions(
    threadRef,
    session?._tag === "signed-in" ? session.accountId : (session?._tag ?? ""),
  );
  const gt = useGT();
  const messages = useMessages();
  const [url, setUrl] = useState("");
  const errorId = useId();
  const { failed } = actions;
  const isBusy = actions.pending !== null;
  const hasUnreadableEdits = copy.workingFilesProblem !== null;

  if (!isAsking) {
    return (
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t p-3">
        <p className="min-w-0 flex-1 text-muted-foreground">
          <T>This part is only on this computer.</T>
        </p>
        {copy.operationCount === 0 ? null : (
          <Button size="xs" onClick={() => onAsk(true)}>
            <T>Send to Onshape</T>
          </Button>
        )}
      </div>
    );
  }

  const send = async () => {
    // The place can be saved and the sending refused. Then the form stays, and says why.
    if (await actions.sendTo(url.trim(), copy.draftRevision)) onAsk(false);
  };
  const { signIn } = cadPanelSlots;
  return (
    <section
      aria-label={gt`Where should it go in Onshape?`}
      className="flex shrink-0 flex-col gap-2 border-t p-3"
    >
      <div>
        <h3 className="font-medium">
          <T>Where should it go in Onshape?</T>
        </h3>
        <p className="text-muted-foreground">
          <T>
            Make a new document in Onshape. Copy the link of the empty Part Studio in it and paste
            it here. Your main workspace does not change until you merge.
          </T>
        </p>
      </div>
      {session?._tag === "signed-out" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground">
            <T>You are signed out of Onshape.</T>
          </p>
          <SignInButton />
        </div>
      ) : (
        <form
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isBusy && !syncing && !hasUnreadableEdits && url.trim() !== "") void send();
          }}
        >
          <CadLinkField
            url={url}
            onChange={setUrl}
            readOnly={isBusy}
            errorId={failed === null ? null : errorId}
          />
          <Button
            type="submit"
            size="sm"
            disabled={isBusy || syncing || hasUnreadableEdits || url.trim() === ""}
          >
            <T>Send</T>
          </Button>
        </form>
      )}
      {failed === null ? null : (
        <p id={errorId} role="alert" className="text-destructive-foreground">
          {cadFailureText(failed.error, messages)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <OpenOnshapeButton error={failed?.error} />
        {signIn === null || session?._tag !== "signed-in" || failed !== null ? null : (
          <Button size="xs" variant="outline" onClick={signIn}>
            <T>Open Onshape</T>
          </Button>
        )}
        <Button size="xs" variant="ghost-muted" disabled={isBusy} onClick={() => onAsk(false)}>
          <T>Cancel</T>
        </Button>
      </div>
    </section>
  );
}
