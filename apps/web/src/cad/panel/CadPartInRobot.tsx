import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadAssembly,
  type CadBatch,
  type CadDraft,
  type CadLocalCopyStatus,
  type CadPartStudioRef,
  type CadPlacing,
  CadRequestError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";

import { useEnvironmentQuery, useEnvironmentQueryData } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { partVariables, type PartVariables } from "../edit/cadFeatures";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { RetryButton } from "./CadNotes";
import { isOfOtherPart, isSamePart } from "./cadStage";
import type { OpenEdits } from "./openEdits";
import { type CadEditCard, cadPanelSlots } from "./slots";
import { CAD_SURFACE_CLASS } from "./surface";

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
 * the open part only as they have seen it, and never drops work.
 */
export function useLoadPicked(
  threadRef: ScopedThreadRef,
  options: {
    /** Null when nothing is to be read. */
    readonly url: string | null;
    /** The part that is open, null for none. */
    readonly openUrl: string | null;
    readonly draft: number | null;
    /** Null until it is known. */
    readonly placing: Pick<CadPlacing, "on" | "revision"> | null;
    readonly onStart: () => void;
  },
) {
  const { url, draft, placing } = options;
  const { environmentId, threadId } = threadRef;
  const importPart = useAtomCommand(cadEnvironment.importPartStudio, { reportFailure: false });
  const [state, setState] = useState<{
    readonly url: string;
    readonly error?: unknown;
    /** The open part has steps to undo, which only the server knows, and they would be lost. */
    readonly isHeldBack?: true;
  } | null>(null);
  const [tries, setTries] = useState(0);
  const read = useEffectEvent(async (url: string, { signal }: AbortController) => {
    if (placing === null) return;
    options.onStart();
    setState({ url });
    const onlyOver = { draft, placing: { on: placing.on, revision: placing.revision } };
    const result = await importPart(
      { environmentId, input: { threadId, url, onlyOver } },
      { signal },
    );
    if (signal.aborted) return;
    if (
      result._tag !== "Failure" ||
      isAtomCommandInterrupted(result) ||
      isAtomCommandOutcomeUnknown(result)
    )
      return setState(null);
    const error = squashAtomCommandFailure(result);
    if (isRefusedFor(error, "draft-has-edits")) return setState({ url, isHeldBack: true });
    // Something else is there by now. It is asked for again once that is here.
    const isLate = isRefusedFor(error, "draft-changed") || isRefusedFor(error, "places-changed");
    setState(isLate ? null : { url, error });
  });
  const isHere = useEffectEvent((url: string) => options.openUrl === url);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a part that stays picked is read from the server, which no click by itself can say
  useEffect(() => {
    if (url === null) return;
    const request = new AbortController();
    const wait = setTimeout(() => void read(url, request), STAYS_PICKED);
    return () => {
      clearTimeout(wait);
      setState(null);
      // Nobody wants it any more, so it must not take the place of anything. Once it is here, the rest of it may come.
      if (!isHere(url)) request.abort();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a refusal says that something else is there by now, so it is asked again once that is here, or when the user wants to
  }, [url, draft, placing?.revision, tries]);
  const now = state?.url === url ? state : null;
  return {
    isReading: now !== null && !("error" in now) && !now.isHeldBack,
    isHeldBack: now?.isHeldBack === true,
    failed: now !== null && "error" in now ? { error: now.error } : null,
    retry: () => setTries((count) => count + 1),
  };
}

/** Read only the saved header. A late response must never label a different pick. */
function usePartVariables(
  thread: ScopedThreadRef,
  draft: CadDraft | null,
  partId: string | undefined,
  copy: OpenCopy,
) {
  const source = draft?.manifest?.source;
  const features = draft?.workingFeatures;
  const [usage, setUsage] = useState<{
    key: string;
    features: typeof features;
    used: PartVariables;
  }>();
  const hasSizes =
    draft &&
    (draft.variableStudios.length ||
      draft.variableTables.some((t) => t.variables.length) ||
      features?.some((f) => f.featureType === "assignVariable"));
  const key =
    hasSizes &&
    source &&
    partId &&
    JSON.stringify([thread, source, partId, copy.shapeStoredAt, copy.faceMakersKnown]);
  const read = useEffectEvent(async (signal: AbortSignal) => {
    if (!source || !partId || !copy.faceMakersKnown) return [];
    const { elementId, microversionId } = source;
    const body = await cadPanelSlots
      .readEditBody(
        thread,
        { _tag: "synced", base: { elementId, microversionId } },
        partId,
        null,
        signal,
      )
      .catch(() => null);
    return body?.faceFeatureIds.flat() ?? [];
  });
  const [faces, setFaces] = useState<{ key: string; ids: Awaited<ReturnType<typeof read>> }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the saved model supplies the selected body's features
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    void read(controller.signal).then((ids) => {
      if (!controller.signal.aborted) setFaces({ key, ids });
    });
    return () => controller.abort();
  }, [key]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- decoding references in the working features is asynchronous
  useEffect(() => {
    if (!key || faces?.key !== key || !features) return;
    let active = true;
    void partVariables(features, faces.ids).then((used) => {
      if (active) setUsage({ key, features, used });
    });
    return () => {
      active = false;
    };
  }, [key, features, faces]);
  return usage && usage.key === key && usage.features === features ? usage.used : undefined;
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
  readonly partId: string | undefined;
  /** Where it says things, below the assembly. */
  readonly wordsPlace: HTMLElement | null;
}) {
  const { copy, batch, openEdits } = props;
  const { environmentId, threadId } = props.threadRef;
  const target = { environmentId, input: { threadId } };
  const messages = useMessages();
  const draftQuery = useEnvironmentQuery(cadEnvironment.draft(target));
  const draft = draftQuery.data;
  const used = usePartVariables(
    props.threadRef,
    draft?.manifest && isSamePart(draft.manifest.source, props.studio) ? draft : null,
    props.partId,
    copy,
  );
  const history = useEnvironmentQueryData(cadEnvironment.history(target));
  const readDraftVersion = useAtomCommand(cadEnvironment.readDraftVersion, {
    reportFailure: false,
  });
  if (draftQuery.error !== null)
    return props.card.host === null
      ? null
      : createPortal(
          <div className={cn(CAD_SURFACE_CLASS, "flex w-74 max-w-full items-center gap-3 p-3")}>
            <p role="alert" className="min-w-0 flex-1 text-destructive-foreground wrap-anywhere">
              {cadFailureText(draftQuery.failure, messages)}
            </p>
            <RetryButton onClick={draftQuery.refresh} />
          </div>,
          props.card.host,
        );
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
      readOnly={false}
      toolbar={false}
      isBlank={false}
      card={{ ...props.card, used }}
      viewTools={null}
      wordsPlace={props.wordsPlace}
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
      runEdit={openEdits.runEdit}
    />
  );
}
