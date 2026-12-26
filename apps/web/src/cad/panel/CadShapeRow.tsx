import type {
  CadBatch,
  CadLocalCopyStatus,
  CadLocalRebuild,
  CadLocalResult,
  CadMilestone,
  CadMilestoneId,
  CadModelSource,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  FlagIcon,
  LaptopIcon,
  type LucideIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import type { InUse } from "./followAgent";
import { useLookBack } from "./lookBack";
import { differs } from "./CadShapeCheck";
import { type CadShape, isFromSameBase, missingFeatures, modelRevision } from "./cadStage";
import { moveAlong } from "../moveAlong";
import {
  CompareMilestone,
  type LookedAtMilestone,
  SaveMilestone,
  useMilestoneName,
} from "./CadMilestones";
import { cadPanelSlots } from "./slots";
import { CAD_SURFACE_CLASS } from "./surface";

type LocalCopy = NonNullable<CadLocalCopyStatus["copy"]>;

/** What is on screen, and whether that is what was chosen last, or still loads. Null for nothing. */
type Seen = { readonly shape: CadShape; readonly isCurrent: boolean } | null;

const FOLDED_KEY = "t3code:cad-shapes-folded";
const NAMES_SHOWN = 3;
const MilestoneIds = Schema.Array(Schema.String);
const NO_IDS: ReadonlyArray<string> = [];

const TILE_CLASS =
  "group relative flex cursor-pointer flex-col items-center gap-1 rounded-md text-muted-foreground outline-none hover:text-foreground disabled:pointer-events-none aria-pressed:font-medium aria-pressed:text-foreground aria-expanded:font-medium aria-expanded:text-foreground";
const PICTURE_CLASS =
  "flex h-11 w-15 items-center justify-center overflow-hidden rounded-md border bg-background group-disabled:border-dashed group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-inset group-aria-pressed:border-info group-aria-pressed:ring-1 group-aria-pressed:ring-info group-aria-pressed:ring-inset group-aria-expanded:border-muted-foreground";

/**
 * Everything the draft has been, as small pictures under the model: main, the milestones, now and the
 * temporary branch. Pressing one shows its shape. A milestone also opens what changed since, and its
 * shape follows once this computer has rebuilt it.
 */
export function CadShapeRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly copy: LocalCopy;
  readonly batch: CadBatch | null;
  readonly rebuild: CadLocalRebuild;
  /** Of this Part Studio, oldest first. */
  readonly milestones: ReadonlyArray<CadMilestone>;
  readonly lookingAt: LookedAtMilestone | null;
  readonly onLookAt: (milestone: CadMilestoneId | null) => void;
  /** Said when the list of milestones could not be read, so that none of them seems lost. */
  readonly milestonesProblem: ReactNode;
  /** The user has pressed Merge, and the batch does not say so yet. */
  readonly isMerging: boolean;
  readonly shapes: ReadonlyArray<CadModelSource>;
  readonly shown: CadShape;
  readonly seen: Seen;
  readonly onShow: (shape: CadShape) => void;
}) {
  const { copy, batch, rebuild, milestones, lookingAt, onLookAt, shapes, shown } = props;
  const gt = useGT();
  const news = useLocalNews(copy, rebuild, shapes, shown, props.seen);
  const milestoneName = useMilestoneName();
  const [folded, setFolded] = useLocalStorage(FOLDED_KEY, false, Schema.Boolean);
  /** Milestones whose picture lacks something. Kept in this browser, like the pictures. */
  const [incompleteIds, setIncompleteIds] = useLocalStorage(
    `t3code:cad-incomplete-milestones:${scopedThreadKey(props.threadRef)}`,
    NO_IDS,
    MilestoneIds,
  );
  /** The chat asked for it, so it is there although the pictures are folded away. */
  const latestId = useLookBack(props.threadRef, (now) => now.latestId);
  const isAsked = lookingAt !== null && lookingAt.milestone.milestoneId === latestId;
  /** The form that saves one is open under the pictures. */
  const [isSaving, setSaving] = useState(false);
  const canSave =
    copy.operationCount > 0 &&
    !milestones.some((one) => one.name !== null && one.draftRevision === copy.draftRevision);
  // Closed for good, not hidden, or it would come back later and take what is typed elsewhere.
  // Nor over what the chat asks for: the name would be of the draft, which is not what is compared.
  if (isSaving && (!canSave || isAsked)) setSaving(false);
  const isOpen = isSaving || lookingAt !== null;
  const openedId = lookingAt?.milestone.milestoneId;
  const latestOpened = useRef(openedId);
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const holdsFocus = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets a late answer see what is open by then
  useEffect(() => {
    latestOpened.current = openedId;
  }, [openedId]);
  const answered = lookingAt?.result?.modelId ? lookingAt.result : null;
  const remember = useEffectEvent((id: string, isPartial: boolean) => {
    if (incompleteIds.includes(id) === isPartial) return;
    setIncompleteIds((ids) => (isPartial ? [...ids, id] : ids.filter((one) => one !== id)));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- its picture is stored from now on, and has to say for as long that something is missing
  useEffect(() => {
    if (openedId !== undefined && answered !== null) remember(openedId, answered.stop !== null);
  }, [openedId, answered]);
  const showNewest = useEffectEvent(() => {
    // Not while the user looks at an older one.
    if (!isOpen) strip.current?.scrollTo({ left: strip.current.scrollWidth });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the newest pictures are at the end, and the row is there again after unfolding or longer after a new milestone
  useEffect(() => {
    showNewest();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- both change how long the row is
  }, [folded, milestones.length]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a form or comparison goes away with the button that closed it, which drops the browser's focus to the page
  useEffect(() => {
    if (holdsFocus.current && root.current?.ownerDocument.activeElement?.tagName === "BODY") {
      strip.current?.querySelector<HTMLElement>("[tabindex='0']")?.focus();
    }
  });

  /** The newest finished rebuild is of an older draft. */
  const isBehind =
    copy.operationCount > 0 &&
    rebuild.result !== null &&
    rebuild.result.draftRevision !== copy.draftRevision;

  // While a tool holds this computer's shape, the newest rebuild may have none, and Now is off.
  // The draft from before a message has no tile at all.
  const isOffered =
    shown === "milestone"
      ? milestones.some(({ milestoneId }) => milestoneId === openedId)
      : shapes.some(({ _tag }) => _tag === shown);
  const tabStop = isOffered ? shown : shapes[0]?._tag;

  const tile = (shape: CadShape, name: string, label: string, badge?: ReactNode) => {
    const source = shapes.find(({ _tag }) => _tag === shape);
    const isShown = shape === shown;
    return (
      <button
        type="button"
        aria-label={label}
        aria-pressed={isShown}
        // One stop for the Tab key, because there can be a hundred milestones. Arrows do the rest.
        tabIndex={shape === tabStop ? 0 : -1}
        disabled={source === undefined}
        onClick={() => props.onShow(shape)}
        className={TILE_CLASS}
      >
        <span
          data-behind={shape === "local" && isBehind ? "" : undefined}
          className={cn(PICTURE_CLASS, "data-behind:*:opacity-35")}
        >
          {source === undefined ? null : (
            <cadPanelSlots.Picture
              threadRef={props.threadRef}
              source={source}
              revision={modelRevision(source, copy, batch)}
            />
          )}
        </span>
        {name}
        {badge}
      </button>
    );
  };
  const hasBranch = shapes.some(({ _tag }) => _tag === "batch");
  // A merge that is under way says nothing about whether the two agree.
  const isReady = batch?.state._tag === "ready-to-merge";
  const isAnother = isReady && differs(batch.state.shape);
  const isIncomplete = rebuild.result !== null && rebuild.result.stop !== null;
  // What this computer cannot show is no news about the shape Onshape built.
  const isDraftShown = shown === "synced" || shown === "local";
  const shownNews = !isDraftShown || (isOpen && !folded) ? null : news;

  return (
    <div
      ref={root}
      data-cad-in-use={(lookingAt === null ? undefined : "picked") satisfies InUse}
      // Never more than this of the panel, however much a milestone has to tell.
      className="flex max-h-3/5 shrink-0 gap-1 border-t p-2"
      onFocus={() => (holdsFocus.current = true)}
      onBlur={() => (holdsFocus.current = false)}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto">
        {folded ? null : (
          <div
            ref={strip}
            role="group"
            aria-label={gt`Shapes`}
            onKeyDown={moveAlong}
            className="flex shrink-0 gap-2 overflow-x-auto p-0.5"
          >
            {copy.onshape === null ? null : (
              <Place name={gt`Onshape`}>{tile("synced", gt`Main`, gt`Main, from Onshape`)}</Place>
            )}
            <Place name={gt`This computer`} icon={LaptopIcon}>
              {milestones.map((milestone, index) => {
                const { milestoneId } = milestone;
                const name = milestoneName(milestone);
                const source = { _tag: "milestone", milestoneId } as const;
                const isOpened = milestoneId === openedId;
                const isOnScreen = isOpened && lookingAt?.isShown === true;
                // Pressed again, it closes, unless the user went to another shape and comes back.
                const isBuilding = lookingAt?.result === null && lookingAt.failure === null;
                const canCome =
                  Boolean(lookingAt?.result?.modelId) ||
                  (isBuilding && lookingAt?.isWanted === false);
                const closes = isOnScreen || (isOpened && !canCome);
                const isPartial = incompleteIds.includes(milestoneId);
                return (
                  <button
                    key={milestoneId}
                    type="button"
                    aria-label={
                      isPartial
                        ? gt`${{ name }}, a milestone, incomplete`
                        : gt`${{ name }}, a milestone`
                    }
                    // Opened is not yet on screen: its shape may take minutes, or never come.
                    aria-pressed={isOnScreen}
                    aria-expanded={isOpened}
                    tabIndex={isOnScreen || (tabStop === undefined && index === 0) ? 0 : -1}
                    onClick={() => {
                      setSaving(false);
                      onLookAt(closes ? null : milestoneId);
                    }}
                    className={TILE_CLASS}
                  >
                    <span className={PICTURE_CLASS}>
                      <cadPanelSlots.Picture
                        threadRef={props.threadRef}
                        source={source}
                        revision={milestoneId}
                        fallback={
                          <FlagIcon
                            aria-hidden
                            className="size-4 group-aria-expanded:fill-current"
                          />
                        }
                      />
                    </span>
                    <span className="w-15 truncate text-center">{name}</span>
                    {isPartial ? (
                      <TileMark icon={TriangleAlertIcon} className="bg-warning text-black" />
                    ) : null}
                  </button>
                );
              })}
              {tile(
                "local",
                gt`Now`,
                [
                  gt`Now, from this computer`,
                  isBehind ? gt`Without your latest changes` : null,
                  isIncomplete ? gt`Incomplete` : null,
                ]
                  .filter((each) => each !== null)
                  .join(". "),
                isIncomplete ? (
                  <TileMark icon={TriangleAlertIcon} className="bg-warning text-black" />
                ) : null,
              )}
            </Place>
            <Place name={gt`Onshape`}>
              {hasBranch ? (
                tile(
                  "batch",
                  gt`Branch`,
                  isAnother
                    ? gt`Branch, from Onshape. It differs from the preview`
                    : gt`Branch, from Onshape`,
                  isAnother ? (
                    <TileMark icon={TriangleAlertIcon} className="bg-warning text-black" />
                  ) : isReady ? (
                    <TileMark icon={CheckIcon} className="bg-success text-black" />
                  ) : null,
                )
              ) : (
                <NoBranch
                  batch={
                    batch !== null &&
                    copy.onshape !== null &&
                    isFromSameBase(batch, copy.onshape.source)
                      ? batch
                      : null
                  }
                />
              )}
            </Place>
          </div>
        )}
        {/* In the page before it has anything to say, or screen readers miss the first news. */}
        <div
          role="status"
          className={cn("flex shrink-0 flex-col gap-0.5 px-1", !folded && "empty:-mt-2")}
        >
          {shownNews === null ? null : (
            <p
              className={cn(
                "font-medium",
                folded && "truncate leading-6",
                shownNews.isProblem && "text-warning-foreground",
              )}
            >
              {shownNews.title}
            </p>
          )}
          {folded || shownNews === null || shownNews.text === null ? null : (
            <p className="wrap-anywhere text-muted-foreground">{shownNews.text}</p>
          )}
        </div>
        {folded ? null : props.milestonesProblem}
        {folded && !isAsked ? null : isSaving && canSave ? (
          <SaveMilestone
            threadRef={props.threadRef}
            revision={copy.draftRevision}
            onClose={() => setSaving(false)}
          />
        ) : lookingAt === null ? null : (
          <CompareMilestone
            key={openedId}
            threadRef={props.threadRef}
            lookingAt={lookingAt}
            batch={batch}
            isMerging={props.isMerging}
            onClose={() => onLookAt(null)}
            // An answer can come after the user has opened something else.
            onWentBack={() => {
              if (latestOpened.current === openedId) onLookAt(null);
            }}
          />
        )}
      </div>
      {folded || !canSave ? null : (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="shrink-0"
          aria-label={gt`Save milestone`}
          aria-expanded={isSaving}
          title={gt`Save milestone`}
          onClick={() => {
            setSaving(!isSaving);
            onLookAt(null);
          }}
        >
          <FlagIcon aria-hidden />
        </Button>
      )}
      {/* One button for both, so it keeps the focus. */}
      <Button
        size={folded ? "xs" : "icon-xs"}
        variant="ghost-muted"
        aria-label={folded ? gt`Show shapes` : gt`Hide shapes`}
        aria-expanded={!folded}
        onClick={() => setFolded(!folded)}
      >
        {folded ? <T>Shapes</T> : null}
        <ChevronDownIcon aria-hidden className={folded ? "rotate-180" : undefined} />
      </Button>
    </div>
  );
}

/** Where the shapes beside each other come from. */
function Place(props: {
  readonly name: string;
  readonly icon?: LucideIcon;
  readonly children: ReactNode;
}) {
  const Icon = props.icon;
  return (
    <div className="flex shrink-0 flex-col gap-1 border-l border-dashed pl-2 first:border-l-0 first:pl-0">
      <span className="flex h-4 items-center gap-1 text-muted-foreground">
        {Icon === undefined ? null : <Icon aria-hidden className="size-3.5" />}
        {props.name}
      </span>
      <div className="flex gap-2">{props.children}</div>
    </div>
  );
}

function TileMark(props: { readonly icon: LucideIcon; readonly className: string }) {
  const Icon = props.icon;
  return (
    <span
      className={cn(
        "absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full",
        props.className,
      )}
    >
      <Icon aria-hidden className="size-2.5" strokeWidth={3} />
    </span>
  );
}

/** The branch's place while there is no shape of it to look at. Null once a sync settled the batch. */
function NoBranch({ batch }: { readonly batch: CadBatch | null }) {
  const gt = useGT();
  const isFailed = batch?.state._tag === "failed" || batch?.state._tag === "conflicted";
  const name = () => {
    switch (batch?.state._tag) {
      case "draft":
      case "applying":
        return gt`Sending`;
      case "checking":
        return gt`Checking`;
      case "conflicted":
      case "failed":
        return gt`Failed`;
      case "interrupted":
        return gt`Stopped`;
      case "merged-unverified":
      case "merged":
      case "merged-broken":
        return gt`Merged`;
      case "discarded":
        // Onshape never said what became of the merge.
        return batch.state.mayBeInMain ? gt`Not known` : gt`Not sent`;
      default:
        return gt`Not sent`;
    }
  };
  return (
    <div className="relative flex w-15 flex-col items-center gap-1 text-muted-foreground">
      <span className="h-11 w-15 rounded-md border border-dashed" />
      {name()}
      {isFailed ? <TileMark icon={XIcon} className="bg-destructive text-white" /> : null}
    </div>
  );
}

interface LocalNews {
  readonly title: string;
  readonly text: string | null;
  readonly isProblem: boolean;
}

/** What the user must know about the draft on this computer that no picture says. */
function useLocalNews(
  copy: LocalCopy,
  { result }: CadLocalRebuild,
  shapes: ReadonlyArray<CadModelSource>,
  shown: CadShape,
  seen: Seen,
): LocalNews | null {
  const gt = useGT();
  if (copy.operationCount === 0) return null;
  if (result === null || (result.modelId === null && result.draftRevision !== copy.draftRevision)) {
    return { title: gt`Building the shape with your changes`, text: null, isProblem: false };
  }
  const { stop } = result;
  const hasModel = result.modelId !== null;
  if (stop === null) {
    if (hasModel) return null;
    return {
      title: gt`Nothing solid to show`,
      text: gt`Your draft has no solid part, so there is no shape with your changes.`,
      isProblem: false,
    };
  }
  const names = result.leftOut.map(({ name }) => name);
  const listed = names.slice(0, NAMES_SHOWN).join(", ");
  const more = names.length - NAMES_SHOWN;
  const missing =
    names.length === 0
      ? null
      : more > 0
        ? gt`Your changes that are not shown: ${{ names: listed }} and ${{ count: more }} more.`
        : gt`Your changes that are not shown: ${{ names: listed }}.`;
  // By the shape on screen, which can be an older one of this computer's while a tool holds it.
  const instead =
    hasModel || shown === "local"
      ? null
      : copy.onshape === null || shapes.length === 0
        ? seen === null
          ? gt`So there is no shape to show.`
          : null
        : shown === "synced" && seen?.shape === "synced" && seen.isCurrent
          ? gt`So you see the part as it is in Onshape, without your changes.`
          : null;
  const hint = stop.reason === "failed" ? null : gt`Onshape may still build what is missing here.`;
  const count = missingFeatures(result).length;
  return {
    title: hasModel
      ? gt`${plural(
          { count },
          {
            one: part`${{ count }} feature cannot be shown here`,
            other: part`${{ count }} features cannot be shown here`,
          },
        )}`
      : gt`This computer cannot show your changes`,
    text: [stop.message, instead, hasModel ? missing : null, hint]
      .filter((each) => each !== null)
      .join(" "),
    isProblem: true,
  };
}

/** Says over the model where the shape on screen comes from and what it leaves out. */
export function CadShapeLabel(props: {
  readonly shown: CadModelSource;
  readonly copy: LocalCopy;
  /** The rebuild that made this computer's shape on screen. */
  readonly result: CadLocalResult | null;
  readonly milestone: CadMilestone | null;
}) {
  const { copy, result, shown, milestone } = props;
  const milestoneName = useMilestoneName();
  const gt = useGT();
  const isDraft = shown._tag === "local";
  const isLocal = isDraft || shown._tag === "milestone";
  const Icon = milestone !== null ? FlagIcon : isLocal ? LaptopIcon : CloudIcon;
  const count = isLocal && result !== null ? missingFeatures(result).length : 0;
  const isOlder = isDraft && shown.draftRevision !== copy.draftRevision;
  const leavesOut = [
    shown._tag === "synced" && copy.operationCount > 0 ? gt`Without your changes` : null,
    isOlder ? gt`Without your latest changes` : null,
    count === 0
      ? null
      : gt`${plural(
          { count },
          {
            one: part`${{ count }} feature not shown`,
            other: part`${{ count }} features not shown`,
          },
        )}`,
  ].filter((each) => each !== null);
  const place =
    shown._tag === "batch"
      ? gt`On the temporary branch`
      : isLocal
        ? gt`Not checked by Onshape`
        : gt`As last synced`;
  return (
    <p
      role="status"
      className={cn(
        CAD_SURFACE_CLASS,
        "flex max-w-full flex-wrap items-center justify-center gap-x-1.5 px-2.5 py-1.5",
        isLocal && "border-dashed",
      )}
    >
      <Icon aria-hidden className="size-3.5" />
      <span className="font-medium wrap-anywhere">
        {milestone !== null ? (
          gt`${{ name: milestoneName(milestone) }}, on this computer`
        ) : isLocal ? (
          <T>On this computer</T>
        ) : (
          <T>From Onshape</T>
        )}
      </span>
      {leavesOut.length === 0 ? (
        <span className="text-muted-foreground">{place}</span>
      ) : (
        leavesOut.map((each) => (
          <span key={each} className="text-warning-foreground">
            {each}
          </span>
        ))
      )}
    </p>
  );
}
