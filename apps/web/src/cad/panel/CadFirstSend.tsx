import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type { CadLocalCopyStatus, CadPlacing, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { CadSendButton } from "./CadSendButton";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { CadLinkField } from "./CadLinkField";
import type { InUse } from "./followAgent";
import { type OpenEdits, OpenEditNote } from "./openEdits";
import { OpenOnshapeButton } from "./OpenOnshapeButton";
import { OtherAccount } from "./OtherAccount";
import { SignInButton } from "./SignInButton";
import { cadPanelSlots } from "./slots";
import { CAD_NOTE_CLASS } from "./surface";
import { type SendWay, useCadActions } from "./useCadActions";

/** The new parts on the open robot, which go with the part that is sent. */
interface PlacesToSend {
  readonly count: number;
  /** The list as the user saw it, null if it is not that any more. */
  readonly asSeen: () => Promise<CadPlacing | null>;
  readonly onPress?: () => void;
}

/**
 * Asks which empty Part Studio a part goes to and sends it there. For a part that Onshape has never
 * seen, and for one whose place somebody else has filled before its first merge.
 */
export function CadFirstSend(props: {
  readonly threadRef: ScopedThreadRef;
  readonly copy: NonNullable<CadLocalCopyStatus["copy"]>;
  readonly syncing: boolean;
  /** This sends the draft, and must not seem to send the milestone on screen. */
  readonly showsMilestone: boolean;
  /** Another shape is on screen, but only for as long as the user holds a button. */
  readonly isHeld: boolean;
  /** Whether the user asked to send, and so is asked for the link. */
  readonly isAsking: boolean;
  readonly onAsk: () => void;
  readonly onClose: () => void;
  /** Null when no robot is open. */
  readonly places: PlacesToSend | null;
  /** Absent where nothing of the part can be edited. */
  readonly openEdits?: OpenEdits;
  readonly statusLine: HTMLDivElement | null;
  readonly className?: string;
}) {
  const { threadRef, copy, places, syncing, showsMilestone, isHeld, isAsking, onAsk, onClose } =
    props;
  const { environmentId, threadId } = threadRef;
  const session = useEnvironmentQuery(cadEnvironment.session({ environmentId, input: {} })).data;
  const draft = useEnvironmentQuery(
    cadEnvironment.draft({ environmentId, input: { threadId } }),
  ).data;
  const actions = useCadActions(
    threadRef,
    session?._tag === "signed-in" ? session.accountId : (session?._tag ?? ""),
  );
  const gt = useGT();
  const messages = useMessages();
  const [url, setUrl] = useState("");
  /** The connection was lost before the answer came. */
  const [isUnsure, setUnsure] = useState(false);
  const [isSettling, setSettling] = useState(false);
  const errorId = useId();
  const linkHint = useId();
  const wasAsking = useRef(false);
  const root = useRef<HTMLElement & HTMLDivElement>(null);
  const { failed } = actions;
  const isBusy = actions.pending !== null;
  // Someone else's edit is known before the panel shows it, and nothing goes that the user cannot see.
  const isShown = draft !== null && draft.revision === copy.draftRevision;
  const canSend =
    isShown &&
    !showsMilestone &&
    !isHeld &&
    !isBusy &&
    !isSettling &&
    !syncing &&
    copy.workingFilesProblem === null &&
    url.trim() !== "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening and closing the form removes the button that had the focus, which must go on from there, unless the user is elsewhere by now
  useEffect(() => {
    if (wasAsking.current === isAsking) return;
    wasAsking.current = isAsking;
    const { current } = root;
    const focused = current?.ownerDocument.activeElement;
    const isHere = focused?.tagName === "BODY" || current?.parentElement?.contains(focused ?? null);
    if (!isHere || !current) return;
    // Wait until after the commit to focus Send, whose tooltip mounts synchronously.
    const next = current.querySelector<HTMLElement>("input, button");
    queueMicrotask(() => {
      // The panel can have caught the focus that the removed button dropped.
      const now = current.ownerDocument.activeElement;
      if (now === focused || now?.contains(current)) next?.focus();
    });
  });

  if (!isAsking) {
    const canAsk = copy.operationCount > 0 && !showsMilestone;
    return (
      <div
        ref={root}
        className={cn("flex shrink-0 flex-wrap items-center gap-2 border-t p-3", props.className)}
      >
        <p className="min-w-0 flex-1 text-muted-foreground">
          <T>This part is only on this computer.</T>{" "}
          {canAsk ? <span id={linkHint}>{gt`Choose an empty Part Studio first.`}</span> : null}
        </p>
        {canAsk ? (
          <CadSendButton
            threadRef={actions.threadRef}
            aria-describedby={linkHint}
            onClick={onAsk}
          />
        ) : null}
      </div>
    );
  }

  const send = async (way: SendWay) => {
    if (draft === null || root.current === null) return;
    setUnsure(false);
    setSettling(true);
    const apply = async (revision: number) => {
      const hasPlaces = places !== null && places.count > 0;
      const placing = hasPlaces ? await places.asSeen() : null;
      if (hasPlaces && placing === null) return;
      const result = await actions.sendTo(
        way,
        url.trim(),
        revision,
        placing ?? undefined,
        props.openEdits?.onLinked,
      );
      if (result._tag === "Success") onClose();
      else setUnsure(isAtomCommandOutcomeUnknown(result));
    };
    const sending = props.openEdits
      ? props.openEdits.settle(draft.revision, apply)
      : apply(draft.revision);
    await sending.finally(() => setSettling(false));
  };
  const { signIn } = cadPanelSlots;
  return (
    <section
      ref={root}
      data-cad-in-use={"tool" satisfies InUse}
      aria-label={gt`Where should it go in Onshape?`}
      className={cn("flex shrink-0 flex-col gap-2 border-t p-3", props.className)}
    >
      <div>
        <h3 className="font-medium">
          <T>Where should it go in Onshape?</T>
        </h3>
        <p className="text-muted-foreground">
          {places === null ? (
            <T>
              Make a new document in Onshape. Copy the link of the empty Part Studio in it and paste
              it here. If Onshape finds nothing wrong, the part goes into its main workspace.
            </T>
          ) : places.count === 0 ? (
            <T>
              To use the part in the assembly, add an empty Part Studio to the assembly's document
              in Onshape and paste its link here. If Onshape finds nothing wrong, the part goes into
              its main workspace.
            </T>
          ) : (
            <T>
              Add an empty Part Studio to the assembly's document in Onshape and paste its link
              here. Your part and the new parts in the assembly go together. If Onshape finds
              nothing wrong, they go into its main workspace.
            </T>
          )}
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
            if (canSend) void send("merge");
          }}
        >
          <CadLinkField
            url={url}
            onChange={setUrl}
            readOnly={isBusy}
            errorId={failed === null ? null : errorId}
            label={gt`Onshape Part Studio link`}
            placeholder={gt`Paste an Onshape Part Studio link`}
          />
          <CadSendButton
            threadRef={actions.threadRef}
            type="submit"
            disabled={!canSend}
            onPointerDown={places?.onPress}
            onCheckFirst={() => void send("check")}
          />
        </form>
      )}
      {props.statusLine &&
        (failed || isUnsure || props.openEdits?.isStopped || (showsMilestone && !isHeld)) &&
        createPortal(
          <div className={cn(CAD_NOTE_CLASS, "flex flex-col gap-1.5")}>
            {showsMilestone && !isHeld ? (
              <p role="status" className="text-muted-foreground">
                <T>The model shows a milestone. Choose Now to send your draft.</T>
              </p>
            ) : null}
            {props.openEdits?.isStopped ? (
              <OpenEditNote className="text-warning-foreground" />
            ) : null}
            {failed === null ? null : (
              <p id={errorId} role="alert" className="text-destructive-foreground">
                {cadFailureText(failed.error, messages)}
              </p>
            )}
            {isUnsure ? (
              <p role="alert" className="text-warning-foreground">
                <T>
                  The connection was lost, so Weaver does not know yet whether this was sent. If the
                  sending does not appear here, send it again.
                </T>
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-center gap-1.5 empty:hidden">
              <OpenOnshapeButton error={failed?.error} />
              <OtherAccount actions={actions} error={failed?.error} />
            </div>
          </div>,
          props.statusLine,
        )}
      <div className="flex flex-wrap items-center gap-1.5">
        {signIn === null || session?._tag !== "signed-in" || failed !== null ? null : (
          <Button size="xs" variant="outline" onClick={signIn}>
            <T>Open Onshape</T>
          </Button>
        )}
        <Button size="xs" variant="ghost-muted" disabled={isBusy} onClick={onClose}>
          <T>Cancel</T>
        </Button>
      </div>
    </section>
  );
}
