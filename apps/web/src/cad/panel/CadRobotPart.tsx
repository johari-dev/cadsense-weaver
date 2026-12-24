import type {
  CadAssembly,
  CadAssemblyPiece,
  CadAssemblyStatus,
  CadLocalCopyStatus,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, BoxIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { cadEnvironment } from "./cadEnvironment";
import { CadConfirm } from "./CadConfirm";
import { PIECE_NOTES } from "./CadPartsList";
import { nameAmong, noteOf, studioOf, withoutNumber } from "./robotRows";
import { CAD_SURFACE_CLASS } from "./surface";
import { type CadActions, wouldDropWork } from "./useCadActions";

type OpenCopy = NonNullable<CadLocalCopyStatus["copy"]>;

const groupOf = ({ path }: CadAssemblyPiece) => pieceId(path.slice(0, -1));

/** What is picked, when that is one part or several of the same. Null for anything else. */
export const pickedPart = ({ pieces }: CadAssembly, lit: ReadonlyArray<string>) => {
  const wanted = new Set(lit);
  const [piece, ...others] = pieces.filter(({ path }) => wanted.has(pieceId(path)));
  const isSame = ({ shape }: CadAssemblyPiece) =>
    shape !== null && shape.source === piece?.shape?.source && shape.partId === piece.shape.partId;
  if (piece === undefined || !others.every(isSame)) return null;
  const isTogether = others.every((other) => groupOf(other) === groupOf(piece));
  return { piece, count: others.length + 1, group: isTogether ? groupOf(piece) : null };
};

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
export function ShowPartButton(props: { readonly copy: OpenCopy; readonly onClick: () => void }) {
  const gt = useGT();
  const name = props.copy.onshape?.name ?? gt`New part`;
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      className="min-w-0"
      aria-label={gt`Back to ${{ name }}`}
      onClick={props.onClick}
    >
      <BoxIcon aria-hidden />
      <span className="truncate">{name}</span>
    </Button>
  );
}

/** What the user clicked, where it is and whose it is, and the way into it. */
export function PickedPart(props: {
  readonly picked: NonNullable<ReturnType<typeof pickedPart>>;
  readonly assembly: CadAssembly;
  /** Null while the list is still the one from before a sync. */
  readonly status: CadAssemblyStatus | null;
  /** The part that is open beside the robot, null when there is none. */
  readonly copy: OpenCopy | null;
  readonly actions: CadActions;
  /** Signed out, only the part that is open already can be shown. */
  readonly isSignedIn: boolean;
  readonly onOpen: (url: string, name: string) => void;
  readonly onShowPart: () => void;
}) {
  const { assembly, status, copy, actions, onShowPart } = props;
  const { piece, count } = props.picked;
  const gt = useGT();
  const m = useMessages();
  const name = nameAmong(assembly.pieces, piece);
  const group = assembly.pieces.find(({ path }) => pieceId(path) === props.picked.group);
  const studio = studioOf(assembly, piece);
  const note = status && noteOf(piece, status);
  const open = copy?.onshape?.source;
  const isOpenAlready =
    studio !== null &&
    open?.documentId === studio.documentId &&
    open.workspaceId === studio.workspaceId &&
    open.elementId === studio.elementId;

  const isOpening = actions.pending === "open-part";
  return (
    <div className={cn(CAD_SURFACE_CLASS, "flex max-w-full items-center gap-3 px-3 py-2")}>
      <div role="status" className="min-w-0">
        <p className="font-medium wrap-anywhere">
          {count === 1 ? name : gt`${{ count }} × ${{ name: withoutNumber(piece.name) }}`}
        </p>
        <p className="text-muted-foreground wrap-anywhere">
          {[
            group === undefined ? null : gt`In ${{ group: nameAmong(assembly.pieces, group) }}.`,
            piece.shape === null
              ? null
              : studio !== null
                ? gt`Yours.`
                : gt`From another document, at a fixed version. It can only be changed there.`,
            note === null ? null : m(PIECE_NOTES[note]),
          ]
            .filter((line) => line !== null)
            .join(" ")}
        </p>
      </div>
      {studio === null || (!props.isSignedIn && !isOpenAlready) ? null : (
        <Button
          size="xs"
          className="shrink-0"
          disabled={actions.pending !== null}
          onClick={() => {
            const { documentId, workspaceId, elementId } = studio;
            if (isOpenAlready) onShowPart();
            else
              props.onOpen(
                `https://cad.onshape.com/documents/${documentId}/w/${workspaceId}/e/${elementId}`,
                name,
              );
          }}
        >
          {isOpening ? <T>Opening</T> : <T>Open part</T>}
        </Button>
      )}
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
  return (
    <div className="flex items-center gap-2 border-b px-2 py-1">
      <Button
        size="xs"
        variant="ghost-muted"
        className="min-w-0"
        aria-label={gt`Back to ${{ name }}`}
        onClick={props.onBack}
      >
        <ArrowLeftIcon aria-hidden />
        <span className="truncate">{name}</span>
      </Button>
      {count === 0 ? null : (
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {gt`${plural(
            { count },
            { one: part`${{ count }} piece in it`, other: part`${{ count }} pieces in it` },
          )}`}
        </span>
      )}
    </div>
  );
}
