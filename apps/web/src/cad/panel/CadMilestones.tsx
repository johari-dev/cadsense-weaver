import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadBatch,
  type CadLocalResult,
  type CadMilestone,
  CadRequestError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { draftOperations } from "../edit/cadFeatures";
import { valueChanges } from "../edit/sharedSizes";
import { changedLooks } from "./cadChanges";
import type { InUse } from "./followAgent";
import { useMessageAfter } from "./lookBack";
import { CadChangeList } from "./CadChangeList";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText, stopText } from "./cadErrorText";
import { CadHoldToSee } from "./CadHoldToSee";
import { locksDraft } from "./cadStage";

const isRequestError = Schema.is(CadRequestError);

/** The most the server takes. */
const MAX_NAME_LENGTH = 80;

const MAX_WORDS = 60;
/** Enough of a message to know it again. */
const firstWords = (text: string) => {
  const line = text.trim().replaceAll(/\s+/g, " ");
  return line.length > MAX_WORDS ? `${line.slice(0, MAX_WORDS).trimEnd()}…` : line;
};

export function useMilestoneName() {
  const gt = useGT();
  const messageAfter = useMessageAfter();
  return ({ name, milestoneId }: Pick<CadMilestone, "name" | "milestoneId">) => {
    if (name !== null) return name;
    const message = messageAfter(milestoneId);
    return message === undefined
      ? // Weaver keeps the present by itself when the user goes back to an earlier milestone.
        gt`Before going back`
      : gt`Before “${{ message: firstWords(message) }}”`;
  };
}

function Failure({ error }: { readonly error: unknown }) {
  const messages = useMessages();
  return error === null ? null : (
    <p role="alert" className="text-destructive-foreground">
      {cadFailureText(error, messages)}
    </p>
  );
}

/** Asks for a name and keeps the draft as it is now. */
export function SaveMilestone(props: {
  readonly threadRef: ScopedThreadRef;
  /** The draft on screen now. */
  readonly revision: number;
  readonly onClose: () => void;
}) {
  const { environmentId, threadId } = props.threadRef;
  const gt = useGT();
  const save = useAtomCommand(cadEnvironment.saveMilestone, { reportFailure: false });
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // What the user saw when they opened this. Someone's later edit is refused once before it counts.
  const [revision, setRevision] = useState(props.revision);
  const [isRefused, setRefused] = useState(false);
  // The refusal can come before the news of that edit does.
  if (isRefused && props.revision !== revision) {
    setRevision(props.revision);
    setRefused(false);
  }
  return (
    <form
      data-cad-in-use={"tool" satisfies InUse}
      className="flex flex-col gap-1.5 px-1"
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving || name.trim() === "") return;
        setSaving(true);
        const input = { threadId, revision, name: name.trim() };
        const result = await save({ environmentId, input });
        setSaving(false);
        // With a lost connection, the list of milestones says whether it was saved.
        if (result._tag === "Success" || isAtomCommandOutcomeUnknown(result))
          return props.onClose();
        const failure = squashAtomCommandFailure(result);
        // Any other failure says nothing about an edit, so a later one is still refused.
        setRefused(isRequestError(failure) && failure.reason === "draft-changed");
        setError(failure);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        props.onClose();
      }}
    >
      <div className="flex gap-1.5">
        <Input
          autoFocus
          size="sm"
          value={name}
          maxLength={MAX_NAME_LENGTH}
          aria-label={gt`Milestone name`}
          placeholder={gt`Name this milestone`}
          onChange={(event) => setName(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={name.trim() === ""} aria-disabled={saving}>
          <T>Save</T>
        </Button>
        <Button size="sm" variant="ghost-muted" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
      </div>
      <Failure error={error} />
    </form>
  );
}

/** A milestone the user has opened, and what this computer made of it. */
export interface LookedAtMilestone {
  readonly milestone: CadMilestone;
  /** Null while it is being rebuilt, and when that could not be done at all. */
  readonly result: CadLocalResult | null;
  readonly failure: unknown;
  /** Its shape is the one on screen. */
  readonly isShown: boolean;
  /** It can be seen, also while another shape was chosen and loads. */
  readonly isOnScreen: boolean;
  /** The user wants to see it, and has not gone to another shape since. */
  readonly isWanted: boolean;
  /** Shows the other one of it and the draft while it is held. Null while there are not two to show. */
  readonly hold: ComponentProps<typeof CadHoldToSee> | null;
}

/** What has changed since a milestone, and the way back to it. */
export function CompareMilestone(props: {
  readonly threadRef: ScopedThreadRef;
  readonly lookingAt: LookedAtMilestone;
  readonly batch: CadBatch | null;
  readonly isMerging: boolean;
  readonly onClose: () => void;
  /** The draft is what the milestone was. */
  readonly onWentBack: () => void;
}) {
  const { batch } = props;
  const { milestone, result, failure, isShown, isOnScreen, isWanted, hold } = props.lookingAt;
  const { environmentId, threadId } = props.threadRef;
  const { milestoneId } = milestone;
  const gt = useGT();
  const messages = useMessages();
  const name = useMilestoneName()(milestone);
  /** The draft from before a message, which nobody saved and which has no tile to press. */
  const isFromChat = useMessageAfter()(milestoneId) !== undefined;
  const saved = useRelativeTimeState(milestone.savedAt);
  const time = saved.status === "relative" ? saved.label : null;
  const draft = useEnvironmentQuery(
    cadEnvironment.draft({ environmentId, input: { threadId } }),
  ).data;
  const content = useEnvironmentQuery(
    cadEnvironment.milestone({ environmentId, input: { threadId, milestoneId } }),
  );
  const restore = useAtomCommand(cadEnvironment.restoreMilestone, { reportFailure: false });
  const [going, setGoing] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const changes =
    draft === null || content.data === null
      ? null
      : {
          operations: draftOperations(content.data.workingFeatures, draft.workingFeatures),
          values: valueChanges(
            draft.variableStudios,
            draft.variableChanges,
            content.data.variableChanges,
          ),
          looks: changedLooks(draft.partLooks, content.data.partLooks),
        };
  const isSame =
    changes !== null &&
    changes.operations.length + changes.values.length + changes.looks.length === 0;
  const isLocked = props.isMerging || (batch !== null && locksDraft(batch, draft));
  const text = (): ReactNode => {
    if (content.error !== null) return null;
    if (changes === null) return <T>Loading</T>;
    if (isSame) return <T>Your draft is the same as this milestone.</T>;
    if (!milestone.canRestore) {
      return milestone.source === null ? (
        <T>
          This milestone is from before the part was in this Part Studio, so you can see what has
          changed but not go back to it.
        </T>
      ) : (
        <T>
          The Part Studio has changed in Onshape since this milestone, so you can see what has
          changed but not go back to it.
        </T>
      );
    }
    if (isLocked && batch !== null && "mergedInto" in batch.state) {
      return (
        <T>
          Your changes were merged into Onshape, and your draft is from before that. Sync it first.
        </T>
      );
    }
    if (isLocked) {
      return (
        <T>
          You cannot go back while your changes are on their way to Onshape. Once they are merged,
          you can still see what has changed since.
        </T>
      );
    }
    return isFromChat
      ? gt`These changes came later. If you continue from here, they stay saved as a milestone.`
      : gt`These changes came later. If you continue from ${{ name }}, they stay saved as a milestone.`;
  };
  /** Why the model does not show it, or what is missing from what it shows. */
  const shapeText = (visible: boolean): string => {
    if (failure !== null) {
      return `${gt`The model does not show this milestone.`} ${cadFailureText(failure, messages)}`;
    }
    if (result === null) {
      return isWanted && !isOnScreen
        ? gt`Building its shape. Until then the model shows another one.`
        : gt`Building its shape.`;
    }
    if (visible) {
      // Not that the model shows it, which takes another moment. The label over the model says when.
      return [gt`Its shape is built.`, result.stop && stopText(result.stop, messages)]
        .filter((each) => each !== null)
        .join(" ");
    }
    if (result.modelId !== null)
      return isFromChat
        ? gt`The model shows another shape. Press the button under your message again to see its own.`
        : gt`The model shows another shape. Press the milestone to see its own.`;
    const why = result.stop === null ? gt`It has no solid part.` : stopText(result.stop, messages);
    return `${gt`The model does not show this milestone.`} ${why}`;
  };
  const goBack = async (revision: number) => {
    if (going) return;
    setGoing(true);
    const answer = await restore({ environmentId, input: { threadId, milestoneId, revision } });
    setGoing(false);
    // With a lost connection, the draft says whether it went back.
    if (answer._tag === "Success" || isAtomCommandOutcomeUnknown(answer)) return props.onWentBack();
    setError(squashAtomCommandFailure(answer));
  };

  return (
    <section
      aria-label={gt`${{ name }} compared with now`}
      className="flex min-h-32 flex-col gap-1.5 px-1 *:shrink-0"
    >
      <h3 className="truncate font-medium">{gt`${{ name }} compared with now`}</h3>
      {/* Allow for both messages so switching shapes never resizes the model under the pointer. */}
      <p role="status" className="grid text-muted-foreground">
        <span className="col-start-1 row-start-1">{shapeText(isShown || isOnScreen)}</span>
        {hold === null ? null : (
          <span
            aria-hidden
            className="invisible col-start-1 row-start-1 before:content-[attr(data-message)]"
            data-message={shapeText(!(isShown || isOnScreen))}
          />
        )}
      </p>
      <p className="text-muted-foreground">
        {isFromChat
          ? gt`Weaver kept this just before the agent changed anything for this message.`
          : milestone.author === "agent"
            ? gt`Saved by an agent ${{ time: time ?? "" }}.`
            : gt`Saved by you ${{ time: time ?? "" }}.`}{" "}
        {text()}
        {result?.modelId &&
        // One from before a sync is shown as it was then.
        milestone.canRestore &&
        // Also of those that cannot be changed here, such as one inside another.
        draft?.variableTables.some(({ variableStudioReference }) => variableStudioReference) ? (
          <>
            {" "}
            <T>
              Values from Variable Studios are the current ones, except where this version changed
              them.
            </T>
          </>
        ) : null}
      </p>
      {content.error === null ? null : (
        <p role="alert" className="text-destructive-foreground">
          {cadFailureText(content.failure, messages)}
        </p>
      )}
      {changes === null || isSame || content.data === null ? null : (
        <div className="flex min-h-0 flex-col shrink!">
          <CadChangeList {...changes} baseFeatures={content.data.workingFeatures} />
        </div>
      )}
      <Failure error={error} />
      {/* In reach also where the window is too low for the rest, which then scrolls. */}
      <div className="sticky bottom-0 flex flex-wrap gap-1.5 bg-background">
        {draft === null || !milestone.canRestore || changes === null || isSame ? null : (
          <Button
            size="xs"
            variant="outline"
            disabled={isLocked}
            // Not disabled by its own request, which would take the keyboard's focus away.
            aria-disabled={going}
            onClick={() => void goBack(draft.revision)}
          >
            {isFromChat ? (
              <T>Continue from here</T>
            ) : (
              <span className="max-w-50 truncate">{gt`Continue from ${{ name }}`}</span>
            )}
          </Button>
        )}
        {hold === null ? null : <CadHoldToSee {...hold} />}
        <Button size="xs" variant="ghost-muted" onClick={props.onClose}>
          <T>Close</T>
        </Button>
      </div>
    </section>
  );
}
