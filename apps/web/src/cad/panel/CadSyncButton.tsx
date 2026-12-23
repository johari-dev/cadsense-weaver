import type { CadDraft } from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { CadConfirm } from "./CadConfirm";
import type { CadActions } from "./useCadActions";

/** Reads the Part Studio from Onshape again. Asks first when that would lose changes. */
export function CadSyncButton(props: {
  readonly draft: CadDraft;
  readonly syncing: boolean;
  readonly actions: CadActions;
  /** The draft whose changes are already in Onshape, so nothing is lost with it. */
  readonly mergedRevision?: number;
  /** There are edits to the working files that are not in the draft. */
  readonly unreadableEdits: boolean;
}) {
  const { draft, actions } = props;
  const gt = useGT();
  const synced = useRelativeTimeState(draft.manifest.syncedAt);
  // Fixed when the question opens, so a change made meanwhile is refused instead of lost unseen.
  const [asked, setAsked] = useState<{ revision: number; count: number } | null>(null);
  const [open, setOpen] = useState(false);
  const count = draft.operations.length;
  const catchingUp = draft.revision === props.mergedRevision;
  const editedSinceMerge = props.mergedRevision !== undefined && !catchingUp;
  // After a merge the time says nothing useful: the copy is behind whenever it was made.
  const time =
    synced.status === "relative" && props.mergedRevision === undefined ? synced.label : null;

  const onClick = () => {
    if (!props.unreadableEdits) {
      if (count === 0) return void actions.sync();
      if (catchingUp) return void actions.sync(draft.revision);
    }
    setAsked({ revision: draft.revision, count });
    setOpen(true);
  };

  return (
    <>
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={props.syncing || actions.pending !== null}
        aria-label={time === null ? gt`Sync` : gt`Synced ${{ time }}. Sync`}
        onClick={onClick}
      >
        <RefreshCwIcon aria-hidden />
        {props.syncing ? (
          <T>Syncing</T>
        ) : (
          <>
            <span className="@xl:hidden">
              <T>Sync</T>
            </span>
            <span className="hidden @xl:inline">
              {time === null ? (
                <T>Sync</T>
              ) : (
                <T>
                  Synced <Var>{time}</Var>
                </T>
              )}
            </span>
          </>
        )}
      </Button>
      {asked === null ? null : (
        <CadConfirm
          open={open}
          onOpenChange={setOpen}
          title={
            editedSinceMerge
              ? gt`Drop your newer changes and sync?`
              : asked.count === 0
                ? gt`Drop your edits and sync?`
                : gt`${plural(
                    { count: asked.count },
                    {
                      one: part`Drop ${{ count: asked.count }} change and sync?`,
                      other: part`Drop ${{ count: asked.count }} changes and sync?`,
                    },
                  )}`
          }
          description={
            props.unreadableEdits
              ? gt`This replaces your draft with the current version from Onshape. Changes you have not merged are lost, and so are the edits to the working files that could not be read.`
              : editedSinceMerge
                ? gt`The merged changes are safe in Onshape. Everything you or an agent changed in the draft since you applied is lost.`
                : gt`This replaces your draft with the current version from Onshape. Changes you have not merged are lost.`
          }
          confirmLabel={gt`Drop changes and sync`}
          variant="destructive"
          onConfirm={() => void actions.sync(asked.revision)}
        />
      )}
    </>
  );
}
