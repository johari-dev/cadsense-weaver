import type {
  CadAssembly,
  CadAssemblyPiece,
  CadAssemblyStatus,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { CloudIcon, ListTreeIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { moveAlong } from "../moveAlong";
import type { CadViewer } from "../viewer/cadViewerTypes";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText, needsOnshapeOpened } from "./cadErrorText";
import { ActionFailure, Centered, RetryButton, useOnshapeSession } from "./CadNotes";
import { CadPartsList, type ClickedPart, PIECE_NOTES } from "./CadPartsList";
import { CadSection } from "./CadSection";
import { CadMeasure, CadViewTools } from "./CadViewTools";
import { countParts, nameAmong, noteOf } from "./robotRows";
import { OpenOnshapeButton } from "./OpenOnshapeButton";
import { SignInButton } from "./SignInButton";
import { type CadModelPhase, cadPanelSlots } from "./slots";
import { CAD_NOTE_CLASS, CAD_SURFACE_CLASS } from "./surface";
import { type CadActions, useCadActions } from "./useCadActions";

const SHOWN = { _tag: "assembly" } as const;
const NO_ROBOT = "none";

/** The thread's assembly, to look at. The model fills the panel and everything else floats over it. */
export function CadRobot(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly status: CadAssemblyStatus;
}) {
  const { threadRef, status } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const messages = useMessages();
  const pieces = useEnvironmentQuery(
    cadEnvironment.assemblyPieces({ environmentId, input: { threadId } }),
  );
  if (pieces.data === null) {
    return pieces.error === null ? (
      <Centered title={gt`Loading`} />
    ) : (
      <Centered
        title={gt`The CAD panel could not open`}
        text={cadFailureText(pieces.failure, messages)}
      >
        <RetryButton onClick={pieces.refresh} />
      </Centered>
    );
  }
  const { assembly, revision } = pieces.data;
  return (
    <cadPanelSlots.Robot
      threadRef={threadRef}
      visible={props.visible}
      source={SHOWN}
      revision={status.robot?.modelId ?? NO_ROBOT}
      facts={null}
    >
      {(phase, viewer) => (
        <OpenedRobot
          threadRef={threadRef}
          status={status}
          assembly={assembly}
          // The list comes a moment after the status, whose states are for the pieces of its own revision.
          isListCurrent={revision === status.revision}
          phase={phase}
          viewer={viewer}
        />
      )}
    </cadPanelSlots.Robot>
  );
}

/** Everything that floats over the robot. */
function OpenedRobot(props: {
  readonly threadRef: ScopedThreadRef;
  readonly status: CadAssemblyStatus;
  readonly assembly: CadAssembly;
  readonly isListCurrent: boolean;
  readonly phase: CadModelPhase;
  readonly viewer: CadViewer | null;
}) {
  const { status, assembly, phase, viewer, isListCurrent } = props;
  const gt = useGT();
  const session = useOnshapeSession(props.threadRef).data;
  const actions = useCadActions(
    props.threadRef,
    `${session?._tag}:${status.syncedAt}:${status.isLoading}`,
  );
  const [isListOpen, setListOpen] = useState(true);
  /** The ids of the parts that are lit up. */
  const [selected, setSelected] = useState<ReadonlyArray<string>>([]);
  const [clicked, setClicked] = useState<ClickedPart | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [cutting, setCutting] = useState(false);
  const [sectionBar, setSectionBar] = useState<HTMLElement | null>(null);

  // A sync can take a piece away, and its place may go to nobody.
  const known = new Set(assembly.pieces.map(({ path }) => pieceId(path)));
  const lit = measuring ? [] : selected.filter((id) => known.has(id));
  const showLit = useEffectEvent(() => viewer?.select(lit));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer draws outside React, and forgets what is lit up with every new file of the robot
  useEffect(() => {
    showLit();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another viewer or file has nothing lit up yet, and the list is a new one in every render
  }, [viewer, lit.join("\n")]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to clicks on the model, which the viewer draws outside React
  useEffect(() => {
    if (viewer === null) return;
    const stop = viewer.onSelect((pick) => {
      setSelected(pick === null ? [] : [pick.partId]);
      setClicked(pick && { id: pick.partId });
    });
    return () => {
      stop();
      // Threads share one viewer, so whatever is lit up here would stay lit in the next one.
      viewer.select([]);
    };
  }, [viewer]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a setting of the viewer, which a Part Studio after this one needs back as it was
  useEffect(() => {
    // A face's id says nothing here, because every copy of a part has the same ones.
    viewer?.setPickMode(measuring ? "geometry" : "part");
    return () => viewer?.setPickMode("geometry");
  }, [viewer, measuring]);

  /** Whether the user has turned or moved it. Until then a robot that grows is framed anew. */
  const isViewTheirs = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the canvas is no React element, and can be turned while its next file loads, when there is no viewer to ask
  useEffect(() => {
    const panel = root.current?.closest("section");
    const take = ({ target }: Event) => {
      if ((target as Element).tagName === "CANVAS") isViewTheirs.current = true;
    };
    panel?.addEventListener("pointerdown", take);
    panel?.addEventListener("wheel", take, { passive: true });
    return () => {
      panel?.removeEventListener("pointerdown", take);
      panel?.removeEventListener("wheel", take);
    };
  }, []);
  const { robot } = status;
  const last = useRef(robot);
  const frameAnew = useEffectEvent(() => {
    const before = last.current;
    last.current = robot;
    const hasGrown =
      before?.isWhole === false &&
      before.revision === robot?.revision &&
      before.modelId !== robot.modelId;
    if (hasGrown && !isViewTheirs.current) viewer?.setView("fit");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer keeps its view for every new file, and draws outside React
  useEffect(() => {
    if (viewer !== null) frameAnew();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once for each file that is on screen
  }, [viewer, robot?.modelId]);

  const count = countParts(assembly);
  const [one] = lit;
  const picked =
    lit.length === 1 ? assembly.pieces.find(({ path }) => pieceId(path) === one) : undefined;
  const isDone = !status.isLoading && !status.shapes.includes("waiting");
  const notes = (
    <>
      {status.isLoading ? <LoadingTag status={status} /> : null}
      <Notices status={status} isDone={isDone} phase={phase} actions={actions}>
        {session?._tag === "signed-out" ? <SignInButton /> : null}
      </Notices>
      {measuring && viewer !== null ? (
        <p role="status" className={CAD_NOTE_CLASS}>
          <T>Click one or two faces or edges. Curves are approximate.</T>
        </p>
      ) : null}
      {picked === undefined ? null : (
        <PickedPiece piece={picked} assembly={assembly} status={isListCurrent ? status : null} />
      )}
      {status.isLoading ? null : <RobotLabel status={status} phase={phase} />}
      {cutting ? (
        <div ref={setSectionBar} className="flex max-w-full flex-col items-center gap-1.5" />
      ) : null}
    </>
  );
  return (
    <div ref={root} className="pointer-events-none absolute inset-0">
      {cutting ? (
        <CadSection viewer={viewer} unit="mm" bar={sectionBar} onClose={() => setCutting(false)} />
      ) : null}
      {measuring && viewer !== null ? <CadMeasure viewer={viewer} unit="mm" /> : null}
      {isListOpen ? (
        <CadPartsList
          assembly={assembly}
          status={isListCurrent ? status : null}
          count={count}
          selected={lit}
          clicked={clicked}
          onSelect={(ids) => {
            setSelected(ids);
            setClicked(null);
          }}
          onClose={() => setListOpen(false)}
        />
      ) : (
        <Button
          className="pointer-events-auto absolute top-2.5 left-2.5"
          onClick={() => setListOpen(true)}
          size="compact"
          variant="ghost-muted"
        >
          <ListTreeIcon aria-hidden />
          {gt`${plural(
            { count },
            { one: part`${{ count }} part`, other: part`${{ count }} parts` },
          )}`}
        </Button>
      )}
      <div className="pointer-events-auto absolute top-2.5 right-2.5 flex">
        <SyncRobot status={status} actions={actions} />
      </div>
      <div className="absolute inset-x-2.5 bottom-2.5 flex flex-col items-center gap-2 *:pointer-events-auto">
        {notes}
        {viewer === null ? null : (
          <div
            role="toolbar"
            aria-label={gt`Model tools`}
            onKeyDown={moveAlong}
            className="flex items-center gap-0.5 rounded-xl border bg-card/92 p-1 shadow-xl"
          >
            <CadViewTools
              viewer={viewer}
              measuring={measuring}
              onMeasure={setMeasuring}
              cutting={cutting}
              onCut={setCutting}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/** What the user clicked, where it is and whose it is. */
function PickedPiece(props: {
  readonly piece: CadAssemblyPiece;
  readonly assembly: CadAssembly;
  readonly status: CadAssemblyStatus | null;
}) {
  const { piece, assembly, status } = props;
  const gt = useGT();
  const m = useMessages();
  const above = pieceId(piece.path.slice(0, -1));
  const group = assembly.pieces.find(({ path }) => pieceId(path) === above);
  const source = piece.shape && assembly.sources[piece.shape.source];
  const note = status && noteOf(piece, status);
  return (
    <div role="status" className={cn(CAD_SURFACE_CLASS, "max-w-full px-3 py-2")}>
      <p className="font-medium wrap-anywhere">{nameAmong(assembly.pieces, piece)}</p>
      <p className="text-muted-foreground wrap-anywhere">
        {[
          group === undefined ? null : gt`In ${{ group: nameAmong(assembly.pieces, group) }}.`,
          !source
            ? null
            : source.versionId === null && source.documentId === assembly.ref.documentId
              ? gt`Yours.`
              : gt`From another document, at a fixed version. It can only be changed there.`,
          note === null ? null : m(PIECE_NOTES[note]),
        ]
          .filter((line) => line !== null)
          .join(" ")}
      </p>
    </div>
  );
}

/** Reads the assembly from Onshape again. It is only looked at, so there is nothing to lose. */
function SyncRobot(props: { readonly status: CadAssemblyStatus; readonly actions: CadActions }) {
  const { status, actions } = props;
  const gt = useGT();
  const synced = useRelativeTimeState(status.syncedAt);
  const time = synced.status === "relative" ? synced.label : null;
  const isBusy = actions.pending !== null;
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      disabled={isBusy}
      aria-label={time === null ? gt`Sync` : gt`Synced ${{ time }}. Sync`}
      onClick={() => void actions.syncAssembly()}
    >
      <RefreshCwIcon aria-hidden />
      {isBusy ? (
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
  );
}

const progressOf = ({ shapes }: CadAssemblyStatus) => ({
  done: shapes.filter((state) => state !== "waiting").length,
  all: shapes.length,
});

function LoadingTag({ status }: { readonly status: CadAssemblyStatus }) {
  const gt = useGT();
  const { done, all } = progressOf(status);
  return (
    <div
      className={cn(CAD_SURFACE_CLASS, "flex max-w-full items-center gap-2 px-2.5 py-1.5")}
      role="progressbar"
      aria-label={gt`Loading parts`}
      aria-valuemin={0}
      aria-valuemax={all}
      aria-valuenow={done}
    >
      <span className="font-medium">
        <T>Loading parts</T>
      </span>
      <span className="text-muted-foreground tabular-nums">
        {gt`${plural(
          { all },
          {
            one: part`${{ done }} of ${{ all }} kind`,
            other: part`${{ done }} of ${{ all }} kinds`,
          },
        )}`}
      </span>
      <span aria-hidden className="h-0.75 w-30 overflow-hidden rounded-full bg-accent">
        <span
          className="block h-full bg-info"
          style={{ width: `${all === 0 ? 100 : (100 * done) / all}%` }}
        />
      </span>
    </div>
  );
}

/** Where it comes from, and what Weaver has not looked at. */
function RobotLabel(props: { readonly status: CadAssemblyStatus; readonly phase: CadModelPhase }) {
  const { status, phase } = props;
  // What is on screen until the browser has the newest file, if anything is, is the one before it.
  if (phase === "loading" || phase === "still") {
    return (
      <p role="status" className={CAD_NOTE_CLASS}>
        {phase === "still" ? (
          <T>Loading the model. This is your last view of it.</T>
        ) : (
          <T>Loading the newest model</T>
        )}
      </p>
    );
  }
  const isBefore = status.robot !== null && status.robot.revision !== status.revision;
  return (
    <p
      role="status"
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-w-full flex-wrap items-center justify-center gap-x-1.5 px-2.5 py-1.5",
      )}
    >
      <CloudIcon aria-hidden className="size-3.5" />
      <span className="font-medium">
        <T>From Onshape</T>
      </span>
      {isBefore ? (
        <span className="text-warning-foreground">
          <T>As before the last sync</T>
        </span>
      ) : null}
      <span className="text-muted-foreground">
        <T>Mates are not checked</T>
      </span>
    </p>
  );
}

/** Whatever keeps the robot from being whole, and the way on. */
function Notices(props: {
  readonly status: CadAssemblyStatus;
  readonly isDone: boolean;
  readonly phase: CadModelPhase;
  readonly actions: CadActions;
  readonly children: ReactNode;
}) {
  const { status, actions, isDone } = props;
  const gt = useGT();
  const messages = useMessages();
  const { all } = progressOf(status);
  const loaded = status.shapes.filter((state) => state === "ready" || state === "empty").length;
  const failed = status.shapes.filter((state) => state === "failed").length;
  const canGoOn = !status.isLoading && (!isDone || failed > 0);
  const lines = [
    status.isLoading || isDone
      ? null
      : gt`${plural(
          { all },
          {
            one: part`${{ done: loaded }} of ${{ all }} kind of part is loaded.`,
            other: part`${{ done: loaded }} of ${{ all }} kinds of parts are loaded.`,
          },
        )}`,
    status.stoppedBy === null ? null : messages(cadFailureText(status.stoppedBy, messages)),
    status.isLoading || failed === 0
      ? null
      : gt`${plural(
          { count: failed },
          {
            one: part`${{ count: failed }} kind of part could not be loaded.`,
            other: part`${{ count: failed }} kinds of parts could not be loaded.`,
          },
        )}`,
    status.isDrawingBroken
      ? gt`The parts could not be put together on this computer. Sync to try again.`
      : null,
    props.phase === "failed" ? gt`The model could not be shown.` : null,
    isDone && status.robot === null && !status.isDrawingBroken && failed === 0
      ? gt`Nothing in this assembly has a shape to show.`
      : null,
  ].filter((line) => line !== null);
  if (lines.length === 0 && actions.failed === null) return null;
  return (
    <div
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-w-full flex-col items-center gap-2 px-3 py-2 text-center",
      )}
    >
      {lines.length === 0 ? null : <p role="alert">{lines.join(" ")}</p>}
      {/* The last click can have failed for the same reason, and brings its own button. */}
      <OpenOnshapeButton
        error={needsOnshapeOpened(actions.failed?.error) ? null : status.stoppedBy}
      />
      <ActionFailure actions={actions} />
      {props.children}
      {!canGoOn ? null : (
        <Button
          size="xs"
          variant="outline"
          disabled={actions.pending !== null}
          onClick={() => void actions.syncAssembly()}
        >
          {isDone ? <T>Try again</T> : <T>Load the rest</T>}
        </Button>
      )}
    </div>
  );
}
