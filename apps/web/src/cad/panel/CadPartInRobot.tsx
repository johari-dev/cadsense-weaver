import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadAssembly,
  type CadBatch,
  type CadLocalCopyStatus,
  type CadPartStudioRef,
  CadRequestError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useEffectEvent, useState } from "react";

import { useEnvironmentQuery, useEnvironmentQueryData } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "./cadEnvironment";
import { isOfOtherPart, isSamePart, locksDraft } from "./cadStage";
import type { OpenEdits } from "./openEdits";
import { type CadEditCard, cadPanelSlots } from "./slots";

export type Studio = Omit<CadPartStudioRef, "microversionId">;
type OpenCopy = NonNullable<CadLocalCopyStatus["copy"]>;

export const isOpenHere = (copy: OpenCopy | null, studio: Studio | null) =>
  studio !== null && copy?.onshape != null && isSamePart(copy.onshape.source, studio);

export const linkOf = ({ documentId, workspaceId, elementId }: Studio) =>
  `https://cad.onshape.com/documents/${documentId}/w/${workspaceId}/e/${elementId}`;

/** In milliseconds. Whoever clicks through the parts reads none of them from Onshape. */
const STAYS_PICKED = 400;

const isRequestError = Schema.is(CadRequestError);
const isRefusedFor = (error: unknown, reason: CadRequestError["reason"]) =>
  isRequestError(error) && error.reason === reason;

/**
 * Reads the part that the user has clicked in the assembly, while they go on looking around. It takes the place of
 * the open part only at `over`, the revision they have seen, and never drops work.
 */
export function useLoadPicked(
  threadRef: ScopedThreadRef,
  options: {
    /** Null when nothing is to be read. */
    readonly url: string | null;
    readonly over: number | null;
    readonly onStart: () => void;
  },
) {
  const { url, over } = options;
  const { environmentId, threadId } = threadRef;
  const importPart = useAtomCommand(cadEnvironment.importPartStudio, { reportFailure: false });
  const [state, setState] = useState<{
    readonly url: string;
    readonly error?: unknown;
    /** The open part has steps to undo, which only the server knows, and they would be lost. */
    readonly isHeldBack?: true;
  } | null>(null);
  const [tries, setTries] = useState(0);
  const read = useEffectEvent(async (url: string, isWanted: () => boolean) => {
    options.onStart();
    setState({ url });
    const result = await importPart({
      environmentId,
      input: { threadId, url, onlyOver: over },
    });
    if (!isWanted()) return;
    if (
      result._tag !== "Failure" ||
      isAtomCommandInterrupted(result) ||
      isAtomCommandOutcomeUnknown(result)
    )
      return setState(null);
    const error = squashAtomCommandFailure(result);
    if (isRefusedFor(error, "draft-has-edits")) setState({ url, isHeldBack: true });
    // With another revision by now, it is asked for again.
    else setState(isRefusedFor(error, "draft-changed") ? null : { url, error });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a part that stays picked is read from the server, which no click by itself can say
  useEffect(() => {
    if (url === null) return;
    let isWanted = true;
    // Never cut off: what it has read so far would be lost, and the server puts nothing in the place of anything newer.
    const wait = setTimeout(() => void read(url, () => isWanted), STAYS_PICKED);
    return () => {
      isWanted = false;
      clearTimeout(wait);
      setState(null);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a refusal says that the open part is another revision by now, so it is asked again once that is here, or when the user wants to
  }, [url, over, tries]);
  const now = state?.url === url ? state : null;
  return {
    isReading: now !== null && !("error" in now) && !now.isHeldBack,
    isHeldBack: now?.isHeldBack === true,
    failed: now !== null && "error" in now ? { error: now.error } : null,
    retry: () => setTries((count) => count + 1),
  };
}

/** The features, sizes and variables of the open part, to change beside the assembly it is in. */
export function PartSizes(props: {
  readonly threadRef: ScopedThreadRef;
  readonly copy: OpenCopy;
  readonly studio: Studio;
  readonly robot: CadAssembly;
  readonly batch: CadBatch | null;
  readonly openEdits: OpenEdits;
  readonly card: CadEditCard;
}) {
  const { copy, batch, openEdits } = props;
  const { environmentId, threadId } = props.threadRef;
  const target = { environmentId, input: { threadId } };
  const draft = useEnvironmentQuery(cadEnvironment.draft(target)).data;
  const history = useEnvironmentQueryData(cadEnvironment.history(target));
  const readDraftVersion = useAtomCommand(cadEnvironment.readDraftVersion, {
    reportFailure: false,
  });
  // The one before it can still be here for a moment, and its sizes are not of this part.
  if (draft?.manifest == null || !isSamePart(draft.manifest.source, props.studio)) return null;
  const own = batch !== null && !isOfOtherPart(batch, copy) ? batch : null;
  const { EditLayer } = cadPanelSlots;
  return (
    <EditLayer
      // One part's open rows and typed sizes are nothing for the next.
      key={props.studio.elementId}
      threadRef={props.threadRef}
      viewer={null}
      draft={draft}
      batch={own}
      shows="synced"
      history={history ?? []}
      readVersion={async (revision) => {
        const result = await readDraftVersion({ environmentId, input: { threadId, revision } });
        return result._tag === "Success" ? result.value : null;
      }}
      readOnly={own !== null && locksDraft(own, draft)}
      toolbar={false}
      card={props.card}
      viewTools={null}
      notes={null}
      measuring={false}
      onStopMeasuring={() => {}}
      onHoldModel={() => {}}
      robot={props.robot}
      built={null}
      canBuild={false}
      newestRevision={copy.draftRevision}
      onShowNow={null}
      updateDraft={openEdits.updateDraft}
      onTyping={openEdits.startTyping}
    />
  );
}
