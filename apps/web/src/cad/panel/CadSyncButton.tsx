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
  /** When it was last synced, null where that does not matter. */
  readonly syncedAt: string | null;
  /**
   * The draft that was merged. Even then main may not have all of it any more: someone can restore or
   * edit it afterwards. `mixed` means it may never have had, and `savedMeanwhile` that the reason is
   * known to be someone else's save.
   */
  readonly merged?: {
    readonly revision: number;
    readonly mixed: boolean;
    readonly savedMeanwhile: boolean;
  };
  /** There are edits to the working files that are not in the draft. */
  readonly unreadableEdits: boolean;
}) {
  const { draft, actions, merged } = props;
  const gt = useGT();
  const synced = useRelativeTimeState(props.syncedAt);
  // Fixed when the question opens, so a change made meanwhile is refused instead of lost unseen.
  const [asked, setAsked] = useState<{ revision: number; count: number } | null>(null);
  const [open, setOpen] = useState(false);
  const count = draft.operations.length;
  const editedSinceMerge = merged !== undefined && draft.revision !== merged.revision;
  const time = synced.status === "relative" ? synced.label : null;

  const onClick = () => {
    if (count === 0 && !props.unreadableEdits) return void actions.sync();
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
            merged && (merged.mixed || !editedSinceMerge)
              ? gt`Replace your draft with what is in Onshape?`
              : editedSinceMerge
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
          description={[
            merged?.mixed && !merged.savedMeanwhile
              ? gt`Onshape may not have your version of everything you merged. Your draft still has it, and syncing drops it.`
              : merged?.mixed
                ? gt`Someone saved to Onshape just before the merge, so their version may have replaced yours. Your draft still has your version, and syncing drops it.`
                : editedSinceMerge
                  ? gt`Your changes were merged into Onshape. Everything you or an agent changed in the draft since you applied is lost.`
                  : merged
                    ? gt`Your changes were merged into Onshape. If someone has restored or changed it since, syncing may drop them from your draft.`
                    : gt`This replaces your draft with the current version from Onshape. Changes you have not merged are lost.`,
            ...(merged?.mixed && editedSinceMerge
              ? [gt`Changes made to the draft since you applied are lost too.`]
              : []),
            ...(props.unreadableEdits
              ? [
                  merged && !merged.mixed && !editedSinceMerge
                    ? gt`Edits to the working files that could not be read are lost.`
                    : gt`Edits to the working files that could not be read are lost too.`,
                ]
              : []),
          ].join(" ")}
          confirmLabel={
            merged && !editedSinceMerge ? gt`Replace draft and sync` : gt`Drop changes and sync`
          }
          variant="destructive"
          onConfirm={() => void actions.sync(asked.revision)}
        />
      )}
    </>
  );
}
