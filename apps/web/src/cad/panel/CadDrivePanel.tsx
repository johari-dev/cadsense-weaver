import type {
  CadAssemblyStatus,
  CadDrive,
  CadLocalCopyStatus,
  CadPlacing,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { checkDrive, type DriveCheck } from "@t3tools/shared/cadDrive";
import * as Effect from "effect/Effect";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleQuestionMarkIcon,
  InfoIcon,
  RotateCcwIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { BelowModel } from "../CadToolRail";
import { cameraFrame, dot, subtract } from "../viewer/cadCamera";
import type { CadViewer, Vec3 } from "../viewer/cadViewerTypes";
import { cadEnvironment } from "./cadEnvironment";
import { AskAgent } from "./CadBatchCard";
import { BeltRoute, DriveFooter, MotorLink, SpeedTrial, useDriveReview } from "./CadDriveReview";

export function useDrivePanel(
  { environmentId, threadId }: ScopedThreadRef,
  status: CadAssemblyStatus,
  placing: CadPlacing | null,
  copy: CadLocalCopyStatus["copy"],
  moving: boolean,
) {
  const { robot, revision } = status;
  const query = useEnvironmentQuery(
    placing &&
      robot?.isWhole &&
      robot.revision === revision &&
      !status.isLoading &&
      !status.isDrawingBroken
      ? cadEnvironment.drive({
          environmentId,
          input: {
            threadId,
            drawing: {
              on: placing.on,
              assemblyRevision: revision,
              modelId: robot.modelId,
              placingRevision: placing.revision,
              draftRevision: placing.parts.some(({ part }) => part._tag === "draft")
                ? (copy?.draftRevision ?? null)
                : null,
            },
          },
        })
      : null,
  );
  // A live stream keeps waiting for the next edit after each successful value.
  const current = query.isSuccess && query.data?.study.state !== "empty" ? query.data : null;
  // Changing the frame height under a drag changes the distance measured from the pointer.
  // Reserve exactly the old card's space, hidden, until the new position has an answer.
  const paused = moving || (query.isPending && !query.isSuccess);
  const [before, setBefore] = useState(current);
  if (!paused && before !== current) setBefore(current);
  return { drive: paused ? before : current, paused };
}

type Point = (ids: ReadonlyArray<string>) => void;
interface DriveProps {
  readonly threadRef: ScopedThreadRef;
  readonly panel: CadDrive.Panel;
  readonly viewer: CadViewer;
  readonly selected: string | null;
  readonly names: ReadonlyMap<string, string>;
  readonly paused: boolean;
  readonly chosen: string | undefined;
  readonly onChoose: (output: string) => void;
  readonly layer: HTMLElement | null;
  readonly onPoint: Point;
}

export function DriveTool(
  props: DriveProps & {
    readonly open: boolean;
    readonly onOpen: (open: boolean) => void;
  },
) {
  const gt = useGT();
  const toggle = useRef<HTMLButtonElement>(null);
  const { open, onOpen, panel, threadRef } = props;
  const { study } = panel;
  const omissions = (study.proposal ?? study.confirmed)?.omissions ?? [];
  const limits = [
    gt`Arrows assume positive motor rotation. Wiring and fit are unknown.`,
    gt`Parts outside this check · ${{ count: study.unlistedParts }}`,
    ...omissions,
  ].join(" ");
  return (
    <>
      <SharedTooltipTrigger
        side="right"
        label={gt`Trace the drive through this assembly.`}
        render={
          <Button
            ref={toggle}
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Drive check`}
            aria-expanded={open}
            data-pressed={open ? "" : undefined}
            onClick={() => onOpen(!open)}
          >
            <WorkflowIcon aria-hidden />
          </Button>
        }
      />
      {open ? (
        <BelowModel>
          <section
            aria-label={gt`Drive`}
            inert={props.paused}
            style={{ visibility: props.paused ? "hidden" : "visible" }}
            data-cad-in-use="tool"
            className="min-h-0 overflow-y-auto overscroll-contain rounded-xl border bg-card text-xs tabular-nums wrap-anywhere"
          >
            <div className="flex items-center gap-2 border-b px-3 py-1.5 font-medium">
              <WorkflowIcon aria-hidden className="size-3.5 shrink-0" />
              <T>Drive</T>
              {study.state === "confirmed" ? (
                <SharedTooltipTrigger
                  label={gt`You accepted the drive description. Fit and wiring remain unknown.`}
                  render={
                    <span tabIndex={0} role="img" aria-label={gt`Accepted`}>
                      <CircleCheckIcon className="size-3.5 text-success-foreground" />
                    </span>
                  }
                />
              ) : (
                <span className="font-normal text-muted-foreground">
                  {study.state === "stale" ? (
                    <span className="text-warning-foreground">
                      <T>CAD changed</T>
                    </span>
                  ) : (
                    <T>Proposal</T>
                  )}
                </span>
              )}
              {study.state !== "stale" ? (
                <SharedTooltipTrigger
                  label={limits}
                  render={
                    <span
                      tabIndex={0}
                      role="img"
                      className="text-muted-foreground"
                      aria-label={limits}
                    >
                      <InfoIcon className="size-3.5" />
                    </span>
                  }
                />
              ) : null}
              <SharedTooltipTrigger
                label={gt`Close the drive check.`}
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    className="ms-auto pointer-coarse:size-11"
                    aria-label={gt`Close drive check`}
                    onClick={() => {
                      onOpen(false);
                      toggle.current?.focus();
                    }}
                  >
                    <XIcon aria-hidden />
                  </Button>
                }
              />
            </div>
            {study.state === "stale" ? (
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span>{gt`Inspect ${{ groups: study.review.reinspect.join(", ") }}`}</span>
                <AskAgent
                  threadRef={threadRef}
                  isOfOtherPart={false}
                  text={gt`Inspect the changed groups in the assembly and update the drive proposal.`}
                />
              </div>
            ) : (
              <DrivePath key={JSON.stringify([study.revision, panel.check])} {...props} />
            )}
          </section>
        </BelowModel>
      ) : null}
    </>
  );
}

type Check = typeof DriveCheck.Type;

// This is the agent tool's pure calculation. A failed check must never leave a previous number in place.
function calculate(study: CadDrive.Study, input: CadDrive.CheckInput): Check | null {
  const result = Effect.runSync(Effect.result(checkDrive(study, input)));
  return result._tag === "Success" ? result.success : null;
}

function pathFor(
  study: CadDrive.Study,
  check: CadDrive.CheckInput | null,
  output: string | undefined,
) {
  if (!output) return null;
  const result = calculate(
    study,
    check?.output === output ? check : { revision: study.revision, output },
  );
  if (!result) return null;
  return {
    result,
    rows: result.path.map((group) => ({
      group,
      motion: calculate(study, { revision: study.revision, output: group.key }),
    })),
  };
}

function isBelt({ drive }: CadDrive.Group) {
  return drive?.kind === "open_belt" || drive?.kind === "crossed_belt";
}

function DrivePath({
  panel: { study, check },
  onPoint,
  layer,
  viewer,
  chosen,
  onChoose,
  names,
  threadRef,
  selected,
  paused,
}: DriveProps) {
  const gt = useGT();
  const { groups } = study.proposal ?? study.confirmed!;
  const ends = groups.filter(
    (g) =>
      g.kind !== "fixed" &&
      (g.key === chosen ||
        g.key === check?.output ||
        !groups.some((other) => other.drive?.from === g.key)),
  );
  const output = ends.find(({ key }) => key === chosen)?.key ?? check?.output ?? ends.at(-1)?.key;
  const review = useDriveReview(threadRef, study, paused, () => {
    // A new revision clears the agent check. Keep the shaft the user just edited in view.
    if (output) onChoose(output);
  });
  const [trial, setTrial] = useState<CadDrive.Goal | null>(null);
  const checked = trial && check ? { ...check, goal: trial } : check;
  const path = pathFor(study, checked, output);
  const belt = path?.result.path.findLast(isBelt);
  const input = path?.result.path[0];
  const [expanded, setExpanded] = useState<string | null | undefined>();
  const row =
    expanded === undefined && review.editing && !path?.result.input.goal ? belt?.key : expanded;
  const canEdit = !!belt || (!!input && input.kind !== "motor");

  // A different path can replace a hovered row without a pointer-leave event.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the external viewer's transient highlight
  useEffect(() => () => onPoint([]), [onPoint]);
  const { goal, mode } = path?.result.input ?? {};
  const format = new Intl.NumberFormat(useFormattingLocale(), { maximumSignificantDigits: 5 });
  const gap = (value: number) => `≈ ${format.format(value)} mm`;
  const speed = (value: number) => `${format.format(value)} ${path?.result.speedUnit}`;
  return (
    <>
      {layer && path
        ? createPortal(
            path.rows.map(({ group, motion }) => {
              const sense = motion?.motorRatio?.sense;
              return group.kind === "shaft" && group.axis?.atMm && sense ? (
                <Turn
                  key={group.key}
                  viewer={viewer}
                  axis={group.axis}
                  reversed={sense === "negative"}
                  color={
                    motion.steps.length === 1 ? "text-info-foreground" : "text-success-foreground"
                  }
                />
              ) : null;
            }),
            layer,
          )
        : null}
      {ends.length > 1 ? (
        <div className="flex items-center gap-2 px-3 pt-2">
          <label className="flex min-w-0 items-center gap-2">
            <T>Output</T>
            <select
              className="min-w-0 truncate rounded border bg-card p-1"
              value={output}
              onChange={(event) => {
                onPoint([]);
                onChoose(event.target.value);
                setExpanded(undefined);
                setTrial(null);
              }}
            >
              {ends.map(({ key }) => (
                <option key={key}>{key}</option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {!path ? (
        <p className="px-3 py-2">
          <T>No drive path available</T>
        </p>
      ) : (
        <div className="p-1.5">
          {path.rows.map(({ group, motion }) => (
            <DriveRow
              key={group.key}
              group={group}
              motion={motion}
              expanded={row === group.key}
              review={review}
              onExpand={() => setExpanded(row === group.key ? null : group.key)}
              onPoint={onPoint}
            />
          ))}
          {input && input.kind !== "motor" ? (
            <MotorLink
              key={input.key}
              input={input}
              review={review}
              picked={selected && names.has(selected) ? selected : null}
              names={names}
            />
          ) : null}
          {goal ? (
            <div className="mt-1 space-y-1 border-t px-2 pt-2">
              <p className="flex flex-wrap justify-between gap-1">
                <span className="flex items-center gap-1">
                  <T>Goal</T>
                  <Basis source={goal.source} />
                </span>
                <b>{speed(goal.speed)}</b>
              </p>
              {path.result.unloadedSpeed !== null && path.result.table ? (
                <>
                  <p className="flex flex-wrap justify-between gap-1">
                    <span className="flex items-center gap-1">
                      <T>Unloaded max</T>
                      {mode ? <Basis source={mode.source} /> : null}
                    </span>
                    <span>
                      {path.result.table.volts} V · {mode?.value} ·{" "}
                      {speed(path.result.unloadedSpeed)}
                    </span>
                  </p>
                </>
              ) : (
                <p>
                  <T>Unloaded speed unknown</T>
                </p>
              )}
              {goal.load || goal.efficiency || goal.statorLimit ? (
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
                  {goal.load ? (
                    <span className="inline-flex items-center gap-1">
                      {format.format(goal.load.resistance)} {goal.load.unit}
                      <Basis source={goal.load.source} />
                    </span>
                  ) : null}
                  {goal.efficiency ? (
                    <span className="inline-flex items-center gap-1">
                      η {format.format(goal.efficiency.value)}
                      <Basis source={goal.efficiency.source} />
                    </span>
                  ) : null}
                  {goal.statorLimit ? (
                    <span className="inline-flex items-center gap-1">
                      {format.format(goal.statorLimit.amps)} A
                      <Basis source={goal.statorLimit.source} />
                    </span>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {path.result.requiredMotorRpm !== null && path.result.table ? (
                  <span className="text-muted-foreground">
                    {gt`Motor · ${{ required: format.format(path.result.requiredMotorRpm) }} rpm`}
                  </span>
                ) : null}
                {trial ? (
                  <span className="text-warning-foreground">
                    <T>Trial</T>
                  </span>
                ) : null}
                <SpeedTrial
                  goal={goal}
                  canTry={(speed) =>
                    calculate(study, { ...path.result.input, goal: { ...goal, speed } }) !== null
                  }
                  onTry={setTrial}
                />
              </div>
              {path.result.ruledOut.length ? (
                <details>
                  <summary className="cursor-pointer text-warning-foreground">
                    <T>Out of reach</T>
                  </summary>
                  {path.result.ruledOut.map((reason) => (
                    <p key={reason}>{reason}</p>
                  ))}
                </details>
              ) : (
                <p className="text-muted-foreground">
                  <T>Speed under load is unverified.</T>
                </p>
              )}
            </div>
          ) : null}
        </div>
      )}
      {study.gaps.length ? (
        <div className="space-y-1.5 border-t px-3 py-2">
          <p className="text-muted-foreground">
            <T>Estimated box gaps at this position</T>
          </p>
          {study.gaps.map(({ from, to, boxGapMm, closerBox, group }) => (
            <button
              type="button"
              key={JSON.stringify([group, from.id, to.id])}
              onPointerEnter={() => onPoint([from.id, to.id])}
              onPointerLeave={() => onPoint([])}
              onFocus={() => onPoint([from.id, to.id])}
              onBlur={() => onPoint([])}
              onClick={() => onPoint([from.id, to.id])}
              className="block w-full rounded text-start hover:bg-accent"
            >
              <span className="flex flex-wrap items-baseline justify-between gap-1">
                <span>
                  {from.name || from.id} → {to.name || to.id}
                </span>
                <b>{boxGapMm === null ? gt`Unknown` : gap(boxGapMm)}</b>
              </span>
              {closerBox ? (
                <span className="text-warning-foreground">{gt`Closer box · ${{ name: closerBox.name || closerBox.id }}`}</span>
              ) : null}
            </button>
          ))}
          <p className="text-warning-foreground">
            <T>Usable stroke unknown</T>
          </p>
        </div>
      ) : null}
      <DriveFooter
        review={review}
        threadRef={threadRef}
        names={names}
        study={study}
        editable={canEdit}
        onEdit={() => {
          review.setEditing(!review.editing);
          setExpanded(review.editing ? undefined : belt?.key);
        }}
      />
    </>
  );
}

function Basis({ source }: { readonly source: CadDrive.Group["source"] }) {
  const gt = useGT();
  const assumed = source.kind === "assumption";
  const Icon = assumed ? CircleQuestionMarkIcon : InfoIcon;
  const label = assumed ? gt`Assumption` + " · " + source.detail : source.detail;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span tabIndex={0} role="img" aria-label={label}>
          <Icon
            className={cn(
              "size-3.5",
              assumed ? "text-warning-foreground" : "text-muted-foreground",
            )}
          />
        </span>
      }
    />
  );
}

function DriveRow({
  review,
  group,
  motion,
  expanded,
  onExpand,
  onPoint,
}: {
  readonly group: CadDrive.Group;
  readonly review: ReturnType<typeof useDriveReview>;
  readonly motion: Check | null;
  readonly expanded: boolean;
  readonly onExpand: () => void;
  readonly onPoint: Point;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { drive, key, motor, pieces, axis } = group;
  const teeth = drive && drive.kind !== "other" ? drive.teeth : undefined;
  const step = motion?.steps.at(-1);
  const ratio = motion?.motorRatio ?? step;
  const value = ratio?.magnitude;
  const number = value?.toLocaleString(locale, { maximumSignificantDigits: 4 });
  const base = motion?.motorRatio ? gt`motor` : step?.from;
  const relative =
    ratio?.unit === "rev/rev" ? `${number}× ${base}` : `${number} ${ratio?.unit} · ${base}`;
  const label = !value
    ? gt`Ratio unknown`
    : ratio?.sense === "negative"
      ? gt`${{ relative }}, reversed`
      : ratio?.sense
        ? relative
        : gt`${{ relative }}, direction unknown`;
  const guessed = [group.source, drive?.source, axis?.source, motor?.source].some(
    (s) => s?.kind === "assumption",
  );
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <>
      <SharedTooltipTrigger
        label={gt`Inspect ${{ key }}. Signs follow the stated axes with carriers held still.`}
        render={
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onExpand}
            onPointerEnter={() => onPoint(pieces)}
            onPointerLeave={() => onPoint([])}
            onFocus={() => onPoint(pieces)}
            onBlur={() => onPoint([])}
            className={cn(
              "flex w-full items-center gap-1.5 rounded-md px-2 py-2 text-start hover:bg-accent pointer-coarse:min-h-11",
              expanded && "bg-accent",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                group.kind === "motor"
                  ? "bg-muted-foreground"
                  : motion?.steps.length === 1
                    ? "bg-info-foreground"
                    : "bg-success-foreground",
              )}
            />
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5">
              {motor?.model ? `${pieces.length} × ${motor.model}` : key}
              {guessed ? (
                <CircleQuestionMarkIcon
                  role="img"
                  aria-label={gt`Assumption`}
                  className="size-3.5 text-warning-foreground"
                />
              ) : null}
              {teeth ? (
                <span className="text-muted-foreground">
                  {teeth.driver}T → {teeth.driven}T
                </span>
              ) : null}
              {drive ? <span className="ms-auto font-medium">{label}</span> : null}
            </span>
            <Chevron aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          </button>
        }
      />
      {expanded && review.editing && isBelt(group) ? (
        <BeltRoute group={group} review={review} />
      ) : null}
      {expanded ? (
        <details className="space-y-1 px-2 py-1.5 text-muted-foreground">
          <summary className="cursor-pointer">
            <T>Details</T>
          </summary>
          <p>
            {key} · {group.source.detail}
          </p>
          {axis ? (
            <p>
              {axis.direction.join(", ")} · {axis.source.detail}
            </p>
          ) : null}
          {drive ? (
            <p>
              {drive.from} → {key} · {drive.kind.replaceAll("_", " ")} · {drive.source.detail}
            </p>
          ) : null}
          {value ? (
            <p>
              {value.toLocaleString(locale, { maximumSignificantDigits: 15 })} {ratio?.unit} ·{" "}
              {base}
            </p>
          ) : null}
          {motor ? (
            <p>
              {motor.facing.join(" · ")} · {motor.source.detail}
            </p>
          ) : null}
        </details>
      ) : null}
    </>
  );
}

// A positive turn looks counterclockwise only from the positive end of the axis.
function Turn({
  viewer,
  axis,
  reversed,
  color,
}: {
  readonly viewer: CadViewer;
  readonly axis: NonNullable<CadDrive.Group["axis"]>;
  readonly reversed: boolean;
  readonly color: string;
}) {
  const mark = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- project onto the viewer's last rendered camera, including during an orbit
  useLayoutEffect(() => {
    const [x, y, z] = axis.atMm!;
    const point: Vec3 = [x! / 1000, y! / 1000, z! / 1000];
    const [i, j, k] = axis.direction;
    const place = () => {
      const element = mark.current;
      if (!element) return;
      const camera = viewer.camera();
      const at = viewer.project(point);
      const toward = camera ? subtract(cameraFrame(camera).eye, point) : null;
      const facing = toward
        ? dot(toward, [i!, j!, k!]) / (Math.hypot(...toward) * Math.hypot(...axis.direction))
        : 0;
      // An edge-on shaft has no clear clockwise sense.
      element.hidden = !at || !(Math.abs(facing) > 0.1);
      if (!at) return;
      element.style.transform = `translate(${at.x - 12}px, ${at.y - 12}px) scaleX(${facing < 0 !== reversed ? -1 : 1})`;
    };
    place();
    return viewer.onViewChange(place);
  }, [axis, reversed, viewer]);
  return (
    <span
      ref={mark}
      className={cn("absolute start-0 top-0 rounded-full border bg-card/90 p-1 shadow-sm", color)}
    >
      <RotateCcwIcon className="size-3.5" />
    </span>
  );
}
