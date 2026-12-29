import type { CadDraft, CadRequestError, CadSyncInput } from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { HeaderButton } from "../CadToolRail";
import { changeCount, conflictValue, fieldLabel } from "./cadChanges";
import { CadConfirm } from "./CadConfirm";
import { useTooltipWithAccount } from "./CadNotes";
import { type CadActions, syncRefusal } from "./useCadActions";

/** Fixed when the question opens, so a change made meanwhile is refused instead of lost unseen. */
type Keep = NonNullable<CadSyncInput["keep"]>;

export interface SyncQuestion {
  readonly revision: number;
  readonly count: number;
  readonly conflict?: NonNullable<CadRequestError["syncConflict"]> & {
    /** Even after resolving the conflict, an incompatible history may still need consent. */
    readonly onIncompatible: (error: CadRequestError, resolution: Keep["resolution"]) => void;
  };
  readonly restart?: Keep;
  /** Only earlier versions would be lost. */
  readonly isHistory: boolean;
  /**
   * The draft that was merged. Even then main may not have all of it any more: someone can restore or
   * edit it afterwards. `mixed` means it may never have had, and `savedMeanwhile` that the reason is
   * known to be someone else's save.
   */
  readonly merged:
    | {
        readonly revision: number;
        readonly mixed: boolean;
        readonly savedMeanwhile: boolean;
      }
    | undefined;
  readonly unreadableEdits: boolean;
}

/** Reads the Part Studio from Onshape again. Asks first when that would lose changes. */
export function CadSyncButton(props: {
  readonly draft: CadDraft;
  readonly compact?: boolean;
  readonly syncing: boolean;
  readonly actions: CadActions;
  /** When it was last synced, null where that does not matter. */
  readonly syncedAt: string | null;
  readonly merged?: SyncQuestion["merged"];
  /** There are edits to the working files that are not in the draft. */
  readonly unreadableEdits: boolean;
  /** Shows `CadSyncQuestion`. Not here, because the button can go away with the draft it was for. */
  readonly onAsk: (question: SyncQuestion) => void;
}) {
  const { draft, actions, merged } = props;
  const gt = useGT();
  const synced = useRelativeTimeState(props.syncedAt);
  const count = changeCount(draft);
  const time = synced.status === "relative" ? synced.label : null;

  const ask = (error?: CadRequestError, resolution?: Keep["resolution"]): void => {
    const syncConflict = error?.syncConflict;
    const syncHistoryAt = error?.syncHistoryAt;
    props.onAsk({
      revision: draft.revision,
      count,
      isHistory: syncHistoryAt !== undefined || (error !== undefined && count === 0),
      ...(syncHistoryAt && {
        restart: {
          revision: draft.revision,
          restartHistoryAt: syncHistoryAt,
          ...(resolution && { resolution }),
        },
      }),
      ...(syncConflict && { conflict: { ...syncConflict, onIncompatible: ask } }),
      merged,
      unreadableEdits: props.unreadableEdits,
    });
  };
  const onClick = async () => {
    if (merged || props.unreadableEdits) return ask();
    const error = syncRefusal(await actions.sync({ keep: { revision: draft.revision } }));
    if (error) ask(error);
  };

  const label = time === null ? gt`Sync` : gt`Synced ${{ time }}. Sync`;
  const tooltip = useTooltipWithAccount(
    actions.threadRef,
    time === null ? label : gt`Synced ${{ time }}. Click to sync again`,
  );
  if (props.compact && !props.syncing) {
    return (
      <HeaderButton
        icon={RefreshCwIcon}
        label={label}
        tooltip={tooltip}
        onClick={() => void onClick()}
        disabled={actions.pending !== null}
      >
        {time === null ? null : (
          <span className="hidden min-w-28 text-start @2xl:inline">
            <T>
              Synced <Var>{time}</Var>
            </T>
          </span>
        )}
      </HeaderButton>
    );
  }
  return (
    <SharedTooltipTrigger
      label={tooltip}
      className="whitespace-pre-line"
      render={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={props.syncing || actions.pending !== null}
          aria-label={label}
          onClick={() => void onClick()}
        >
          <RefreshCwIcon aria-hidden />
          {props.syncing ? (
            <T>Syncing</T>
          ) : (
            <>
              <span className="@xl:hidden">
                <T>Sync</T>
              </span>
              <span className="hidden min-w-28 text-start @xl:inline">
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
      }
    />
  );
}

/** What a sync would lose, before it does. */
export function CadSyncQuestion(props: {
  readonly asked: SyncQuestion;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly actions: CadActions;
}) {
  const { asked } = props;
  const { merged } = asked;
  const gt = useGT();
  if (asked.conflict) {
    const { microversionId, conflicts, onIncompatible } = asked.conflict;
    const resolve = async (use: "main" | "local") => {
      const resolution = { microversionId, use };
      const error = syncRefusal(
        await props.actions.sync({
          keep: { revision: asked.revision, resolution },
        }),
      );
      if (error) onIncompatible(error, resolution);
    };
    const canKeep = !conflicts.some((one) => one._tag === "variable-value" && one.main === null);
    const show = (value: unknown) =>
      conflictValue(value) ??
      (value === undefined ? gt`Not set` : value === null ? gt`Deleted` : gt`Edited`);
    return (
      <CadConfirm
        open={props.open}
        onOpenChange={props.onOpenChange}
        title={gt`Which changes should Sync keep?`}
        description={gt`You and Onshape changed the same settings. Your other changes stay.`}
        {...(canKeep && {
          alternative: { label: gt`Keep mine`, onClick: () => void resolve("local") },
        })}
        confirmLabel={gt`Use Onshape`}
        variant="default"
        onConfirm={() => void resolve("main")}
      >
        <div className="grid max-h-[50vh] grid-cols-2 gap-x-3 gap-y-1 overflow-auto text-sm wrap-anywhere">
          <span className="text-muted-foreground">
            <T>Yours</T>
          </span>
          <span className="text-muted-foreground">
            <T>Onshape</T>
          </span>
          {conflicts.map((one, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- fixed by the two versions the question is about
            <div className="contents" key={index}>
              <strong className="col-span-2 mt-1">
                {one._tag === "variable-value"
                  ? `#${one.name} · ${one.table}`
                  : one._tag === "same-field"
                    ? `${one.name} · ${fieldLabel(one.field)}`
                    : one.name}
              </strong>
              {one._tag === "edit-versus-delete" ? (
                <>
                  <span>{one.deletedBy === "local" ? gt`Deleted` : gt`Edited`}</span>
                  <span>{one.deletedBy === "main" ? gt`Deleted` : gt`Edited`}</span>
                </>
              ) : (
                <>
                  <span>{show(one.local)}</span>
                  <span>{show(one.main)}</span>
                </>
              )}
            </div>
          ))}
        </div>
      </CadConfirm>
    );
  }
  const editedSinceMerge = merged !== undefined && asked.revision !== merged.revision;
  return (
    <CadConfirm
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={
        asked.isHistory
          ? gt`Drop your earlier versions and sync?`
          : merged && (merged.mixed || !editedSinceMerge)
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
        asked.isHistory
          ? gt`The Part Studio has changed in Onshape, or this version of Weaver reads it differently, so the history of your draft starts over. What you have undone or taken out again cannot be brought back then.`
          : merged?.mixed && !merged.savedMeanwhile
            ? gt`Onshape may not have your version of everything you merged. Your draft still has it, and syncing drops it.`
            : merged?.mixed
              ? gt`Someone saved to Onshape just before the merge, so their version may have replaced yours. Your draft still has your version, and syncing drops it.`
              : editedSinceMerge
                ? gt`Your changes were merged into Onshape. Everything you or an agent changed in the draft since you sent it is lost.`
                : merged
                  ? gt`Your changes were merged into Onshape. If someone has restored or changed it since, syncing may drop them from your draft.`
                  : gt`This replaces your draft with the current version from Onshape. Changes you have not merged are lost.`,
        ...(merged?.mixed && editedSinceMerge
          ? [gt`Changes made to the draft since you sent it are lost too.`]
          : []),
        ...(asked.unreadableEdits
          ? [
              merged && !merged.mixed && !editedSinceMerge
                ? gt`Edits to the working files that could not be read are lost.`
                : gt`Edits to the working files that could not be read are lost too.`,
            ]
          : []),
      ].join(" ")}
      confirmLabel={
        asked.isHistory
          ? gt`Start over and sync`
          : merged && !editedSinceMerge
            ? gt`Replace draft and sync`
            : gt`Drop changes and sync`
      }
      variant="destructive"
      onConfirm={() =>
        void props.actions.sync(
          asked.restart ? { keep: asked.restart } : { discardRevision: asked.revision },
        )
      }
    />
  );
}
