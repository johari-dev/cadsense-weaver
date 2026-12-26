import type {
  CadAssembly,
  CadAssemblyStatus,
  CadLocalCopyStatus,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, BoxIcon, Link2Icon, MessageSquareIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { HeaderButton } from "../CadToolRail";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { IconButton } from "../edit/CadFeatureCard";
import { robotContextRecord } from "../edit/cadSelection";
import { useAskInChat } from "../edit/useAskInChat";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { CadConfirm } from "./CadConfirm";
import { PartMates } from "./CadMates";
import { isOpenHere, linkOf, type useLoadPicked } from "./CadPartInRobot";
import { RetryButton } from "./CadNotes";
import { PIECE_NOTES } from "./CadPartsList";
import { OpenTabInOnshape } from "./OpenOnshapeButton";
import { groupOf, nameAmong, noteOf, type PickedPart, studioOf, withoutNumber } from "./robotRows";
import { CAD_SURFACE_CLASS } from "./surface";
import { type CadActions, wouldDropWork } from "./useCadActions";

type OpenCopy = NonNullable<CadLocalCopyStatus["copy"]>;

/**
 * Opens a part of the robot instead of the one that is open, and asks when that would drop work. For
 * whoever stays on screen meanwhile: the server can take a while, and only it knows of some versions.
 */
export function useOpenPart(props: {
  /** The part that is open beside the robot, null when there is none. */
  readonly copy: OpenCopy | null;
  readonly actions: CadActions;
  readonly onShowPart: () => void;
}) {
  const { copy, actions, onShowPart } = props;
  const gt = useGT();
  /** Fixed when the question opens, so a change made meanwhile is refused instead of lost unseen. */
  const [asked, setAsked] = useState<{
    readonly url: string;
    readonly name: string;
    readonly of: OpenCopy;
    readonly isOpen: boolean;
  } | null>(null);
  const open = async (url: string, name: string, discardRevision?: number) => {
    /** What there is to ask about. An agent can start a part just now, which nobody has seen yet. */
    const of = discardRevision === undefined ? copy : null;
    const question = of && { url, name, of, isOpen: true };
    if (of !== null && of.operationCount > 0) return setAsked(question);
    // Only the server knows of versions that undo or redo leads to.
    const result = await actions.openPart(url, question !== null, discardRevision);
    if (result._tag === "Success") onShowPart();
    else if (question !== null && wouldDropWork(result)) setAsked(question);
  };
  const question =
    asked === null ? null : (
      <CadConfirm
        open={asked.isOpen}
        onOpenChange={(isOpen) => setAsked({ ...asked, isOpen })}
        title={gt`Open ${{ name: asked.name }} and drop your changes?`}
        description={
          asked.of.onshape === null
            ? gt`Your new part is only on this computer. It is lost with everything in it.`
            : gt`What you or an agent changed in ${{ name: asked.of.onshape.name }} and did not merge is lost, and so is its history.`
        }
        confirmLabel={gt`Drop changes and open`}
        variant="destructive"
        onConfirm={() => void open(asked.url, asked.name, asked.of.draftRevision)}
      />
    );
  return { open, question };
}

/** The way from the robot to the part that is open beside it. */
export function ShowPartButton(props: {
  readonly compact?: boolean;
  readonly copy: OpenCopy;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const name = props.copy.onshape?.name ?? gt`New part`;
  return (
    <HeaderButton icon={BoxIcon} label={gt`Back to ${{ name }}`} onClick={props.onClick}>
      <span className={cn("max-w-28 truncate", props.compact && "hidden @2xl:block")}>{name}</span>
    </HeaderButton>
  );
}

/** A tap on the part name or link gives the same detail as hover and keyboard focus. */
export function PartDetail(props: {
  readonly label: string;
  /** Only what `children` do not say yet. The whole label when left out. */
  readonly detail?: string;
  readonly side?: "top" | "right";
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState<"pressed" | boolean>(false);
  return (
    <Tooltip
      open={Boolean(open)}
      onOpenChange={(next, details) => {
        // A tap also sends a mouse leave. Keep the detail until a second tap, blur or Escape.
        if (open === "pressed" && details.reason === "trigger-hover") return details.cancel();
        setOpen(next);
      }}
    >
      <TooltipTrigger
        closeOnClick={false}
        aria-label={props.label}
        onClick={() => setOpen(open === "pressed" ? false : "pressed")}
        render={
          <button
            type="button"
            className="flex min-h-6 min-w-6 max-w-full cursor-help items-center justify-center gap-1 rounded text-start font-medium wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup role="tooltip" side={props.side ?? "top"}>
        {props.detail ?? props.label}
      </TooltipPopup>
    </Tooltip>
  );
}

/** What the user clicked, where it is and whose it is, and the way into it. */
export function PickedPartCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly picked: PickedPart;
  readonly assembly: CadAssembly;
  /** Null while the list is still the one from before a sync. */
  readonly status: CadAssemblyStatus | null;
  /** The part that is open beside the robot, null when there is none. */
  readonly copy: OpenCopy | null;
  readonly actions: CadActions;
  /** Signed out, only the part that is open already can be shown. */
  readonly isSignedIn: boolean;
  readonly loading: ReturnType<typeof useLoadPicked>;
  /** Its sizes were here, and another part has taken their place since. */
  readonly isReplaced: boolean;
  /** The open part, when this one's sizes cannot come before that one is sent. */
  readonly waitsFor: OpenCopy | null;
  readonly onOpen: (url: string, name: string) => void;
  readonly onShowPart: () => void;
  /** Lights up others beside the picked part, none for an empty list. */
  readonly onPoint: (ids: ReadonlyArray<string>) => void;
}) {
  const { picked, assembly, status, copy, actions, loading, waitsFor, onShowPart } = props;
  const { piece } = picked;
  const count = picked.ids.length;
  const gt = useGT();
  const m = useMessages();
  const ask = useAskInChat(props.threadRef);
  const name = nameAmong(assembly.pieces, piece);
  const title = count === 1 ? name : gt`${{ count }} × ${{ name: withoutNumber(piece.name) }}`;
  const group = picked.isTogether ? groupOf(assembly, piece) : undefined;
  const studio = studioOf(assembly, piece);
  const note = status && noteOf(piece, status);
  const isOpenAlready = isOpenHere(copy, studio);
  const linked = gt`From another document, at a fixed version. It can only be changed there.`;
  const isOpening = actions.pending === "open-part";
  /** What holds it is said below. */
  const hasMates = count === 1 && assembly.mates !== undefined;
  return (
    <div
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-w-full flex-col px-2.5 py-1.5 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11",
      )}
    >
      <div className="flex items-center gap-2">
        <div role="status" className="me-auto min-w-0">
          {group === undefined ? (
            <p className="font-medium wrap-anywhere">{title}</p>
          ) : (
            <PartDetail
              label={`${title}. ${gt`In ${{ group: nameAmong(assembly.pieces, group) }}.`}`}
            >
              {title}
            </PartDetail>
          )}
          {note !== null ? (
            <p className="text-muted-foreground wrap-anywhere">{m(PIECE_NOTES[note])}</p>
          ) : status === null || hasMates ? null : (
            // Both take the same room, so that nothing moves away under the mouse.
            <p className="grid text-muted-foreground *:col-start-1 *:row-start-1">
              <span className={cn(loading.isReading && "invisible")}>
                <T>Its place is set in Onshape.</T>
              </span>
              <span className={cn(!loading.isReading && "invisible")}>
                <T>Reading its sizes</T>
              </span>
            </p>
          )}
          {loading.failed !== null ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-destructive-foreground wrap-anywhere">
                {gt`Its sizes could not be read. ${{ reason: cadFailureText(loading.failed.error, m) }}`}
              </p>
              <RetryButton onClick={loading.retry} />
            </div>
          ) : loading.isHeldBack ? (
            <p className="text-muted-foreground wrap-anywhere">
              {gt`${{ name: copy?.onshape?.name ?? gt`New part` }} still has steps to undo. Open this part to change it.`}
            </p>
          ) : props.isReplaced && waitsFor === null ? (
            <p className="text-muted-foreground wrap-anywhere">
              <T>Another part was opened in its place. Click this one again to change it.</T>
            </p>
          ) : waitsFor !== null && studio !== null ? (
            <p className="text-muted-foreground wrap-anywhere">
              {gt`${{ name: waitsFor.onshape?.name ?? gt`New part` }} has changes that are not in Onshape. Send them first to change this part here.`}
            </p>
          ) : null}
        </div>
        {note === "lost" ? <OpenTabInOnshape tab={assembly.ref} /> : null}
        {ask === null ? null : (
          <IconButton
            icon={MessageSquareIcon}
            label={gt`Ask about this`}
            onClick={() => ask(robotContextRecord(picked, assembly, title))}
          />
        )}
        {piece.shape !== null && studio === null ? (
          <PartDetail label={linked}>
            <Link2Icon aria-hidden className="size-4 text-muted-foreground" />
          </PartDetail>
        ) : null}
        {studio === null || (!props.isSignedIn && !isOpenAlready) ? null : (
          // For its faces. Its sizes are here, so this is not the way to them.
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="shrink-0"
                  aria-label={isOpening ? gt`Opening` : gt`Open part`}
                  disabled={actions.pending !== null}
                  onClick={() => {
                    if (isOpenAlready) onShowPart();
                    else props.onOpen(linkOf(studio), name);
                  }}
                />
              }
            >
              <BoxIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>
              <T>Open part, to work on its faces</T>
            </TooltipPopup>
          </Tooltip>
        )}
      </div>
      {count === 1 ? (
        <div className="flex items-end justify-between gap-3">
          <PartMates
            key={picked.ids[0]}
            assembly={assembly}
            piece={piece}
            onPoint={props.onPoint}
          />
          {hasMates && note === null && studio !== null ? (
            // Keeps its room, as above.
            <p
              role="status"
              className={cn(
                "shrink-0 text-muted-foreground",
                !(status !== null && loading.isReading) && "invisible",
              )}
            >
              <T>Reading its sizes</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Above a part that is open beside a robot: the way back, and how often the robot has it. */
export function CadRobotBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly name: string;
  readonly copy: OpenCopy;
  readonly onBack: () => void;
}) {
  const { name } = props;
  const { environmentId, threadId } = props.threadRef;
  const gt = useGT();
  const assembly = useEnvironmentQuery(
    cadEnvironment.assemblyPieces({ environmentId, input: { threadId } }),
  ).data?.assembly;
  const open = props.copy.onshape?.source;
  const count =
    assembly?.pieces.filter((piece) => {
      const studio = studioOf(assembly, piece);
      return (
        studio !== null &&
        studio.documentId === open?.documentId &&
        studio.elementId === open.elementId
      );
    }).length ?? 0;
  const pieces = gt`${plural(
    { count },
    { one: part`${{ count }} piece in it`, other: part`${{ count }} pieces in it` },
  )}`;
  return (
    <>
      <HeaderButton icon={ArrowLeftIcon} label={gt`Back to ${{ name }}`} onClick={props.onBack}>
        <span className="hidden max-w-28 truncate @2xl:block">{name}</span>
      </HeaderButton>
      {count === 0 ? null : (
        <SharedTooltipTrigger
          label={pieces}
          render={
            <span
              role="img"
              tabIndex={0}
              aria-label={pieces}
              className="flex items-center gap-1 px-1 tabular-nums"
            >
              <BoxIcon aria-hidden className="size-3.5" />
              <span>{count}</span>
            </span>
          }
        />
      )}
    </>
  );
}
