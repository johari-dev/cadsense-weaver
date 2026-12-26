import type { EnvironmentRpcInput } from "@t3tools/client-runtime/rpc";
import type { CAD_WS_METHODS, CadDrive, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, CrosshairIcon, Link2OffIcon, SlidersHorizontalIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useAtomCommand } from "../../state/use-atom-command";
import { AskAgent } from "./CadBatchCard";
import { CadConfirm } from "./CadConfirm";
import { cadEnvironment } from "./cadEnvironment";

type Change = EnvironmentRpcInput<typeof CAD_WS_METHODS.reviewDrive>["change"];

/** The caller remounts on a new revision. Only an echo on the live study can show an edit as saved. */
export function useDriveReview(
  { threadId, environmentId }: ScopedThreadRef,
  study: CadDrive.Study,
  paused: boolean,
  onSubmit: () => void,
) {
  const review = useAtomCommand(cadEnvironment.reviewDrive, { reportFailure: false });
  const [state, setState] = useState<"idle" | "waiting" | "failed">("idle");
  const [editing, setEditing] = useState(study.state === "proposed");
  const disabled = paused || state === "waiting";
  const submit = async (change: Change) => {
    if (disabled) return;
    onSubmit();
    setState("waiting");
    const result = await review({
      environmentId,
      input: { threadId, revision: study.revision, change },
    });
    if (result._tag === "Failure") setState("failed");
  };
  const proposal = study.proposal ?? study.confirmed!;
  return {
    editing,
    setEditing,
    disabled,
    failed: state === "failed",
    proposal,
    accept: () => void submit({ action: "accept" }),
    propose: (groups: CadDrive.Proposal["groups"]) =>
      void submit({ action: "propose", proposal: { ...proposal, groups } }),
  };
}
type Review = ReturnType<typeof useDriveReview>;

export function BeltRoute({
  group,
  review,
}: {
  readonly group: CadDrive.Group;
  readonly review: Review;
}) {
  const gt = useGT();
  const drive = group.drive;
  if (!drive || (drive.kind !== "open_belt" && drive.kind !== "crossed_belt")) return null;
  const choose = (kind: "open_belt" | "crossed_belt") => {
    const source = {
      kind: "assumption",
      detail: gt`You chose the belt routing. Any tooth counts are from the previous proposal.`,
    } as const;
    review.propose(
      review.proposal.groups.map((g) =>
        g.key === group.key ? { ...g, drive: { ...drive, kind, source } } : g,
      ),
    );
  };
  return (
    <div className="flex justify-end px-2 pt-1.5">
      <div className="flex max-w-full flex-wrap rounded-lg bg-background p-0.5">
        {(["crossed_belt", "open_belt"] as const).map((kind) => {
          const crossed = kind === "crossed_belt";
          const active = kind === drive.kind;
          return (
            <SharedTooltipTrigger
              key={kind}
              label={
                crossed
                  ? gt`The two belt runs cross between the pulleys.`
                  : gt`The two belt runs stay side by side.`
              }
              render={
                <Button
                  size="xs"
                  variant="ghost"
                  className="pointer-coarse:h-11"
                  data-pressed={active ? "" : undefined}
                  aria-pressed={active}
                  disabled={review.disabled}
                  onClick={() => {
                    if (!active) choose(kind);
                  }}
                >
                  <svg
                    aria-hidden
                    className="size-7 h-3.5"
                    viewBox="0 0 38 18"
                    stroke="currentColor"
                    fill="none"
                    strokeWidth="1.5"
                  >
                    <circle cx="7" cy="9" r="5" />
                    <circle cx="30" cy="9" r="7" />
                    <path
                      d={crossed ? "M9 4.4 L27 15.4 M9 13.6 L27 2.6" : "M7 4 L30 2 M7 14 L30 16"}
                    />
                  </svg>
                  {crossed ? gt`Crossed` : gt`Open`}
                </Button>
              }
            />
          );
        })}
      </div>
    </div>
  );
}

/** Link only what the user picked. The model, ratio and direction need their own evidence. */
export function MotorLink({
  input,
  review,
  picked,
  names,
}: {
  readonly input: CadDrive.Group;
  readonly review: Review;
  readonly picked: string | null;
  readonly names: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const [picking, setPicking] = useState(false);
  const { groups } = review.proposal;
  const bank = groups.find((g) => picked !== null && g.pieces.includes(picked));
  const canLink = picked !== null && (bank ? bank.kind === "motor" : groups.length < 40);
  const link = () => {
    if (!canLink || !picked) return;
    const keys = new Set(groups.map((group) => group.key));
    let n = 1;
    while (keys.has(`motor-${n}`)) n++;
    const source = {
      kind: "assumption",
      detail: gt`You linked this motor. The transmission is unknown.`,
    } as const;
    const motor: CadDrive.Group = bank ?? {
      kind: "motor",
      key: `motor-${n}`,
      pieces: [picked],
      source,
    };
    const drive = {
      from: motor.key,
      kind: "other",
      unit: input.kind === "shaft" ? "rev/rev" : "mm/rev",
      source,
    } as const;
    review.propose([
      ...(bank ? [] : [motor]),
      ...groups.map((group) => (group.key === input.key ? { ...group, drive } : group)),
    ]);
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
      <span className="flex items-center gap-1.5 text-warning-foreground">
        <Link2OffIcon className="size-3.5" aria-hidden />
        <T>No motor linked</T>
      </span>
      {!review.editing ? null : !picking ? (
        <Button size="xs" variant="outline" onClick={() => setPicking(true)}>
          <CrosshairIcon aria-hidden />
          <T>Pick motor</T>
        </Button>
      ) : (
        <>
          <span>
            {canLink
              ? `${bank?.key ?? names.get(picked) ?? picked} → ${input.key}`
              : gt`Select one motor in the assembly.`}
          </span>
          <Button size="xs" variant="outline" onClick={() => setPicking(false)}>
            <T>Cancel</T>
          </Button>
          <Button size="xs" disabled={!canLink || review.disabled} onClick={link}>
            <T>Link motor</T>
          </Button>
        </>
      )}
    </div>
  );
}

export function DriveFooter({
  review,
  study,
  names,
  threadRef,
  editable,
  onEdit,
}: {
  readonly review: Review;
  readonly study: CadDrive.Study;
  readonly names: ReadonlyMap<string, string>;
  readonly threadRef: ScopedThreadRef;
  readonly editable: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { groups, omissions } = review.proposal;
  const point = (mm: readonly number[]) => `@ (${mm.join(", ")}) mm`;
  const weight = (kg: number) => `${kg} kg`;
  const part = (id: string) => (names.has(id) ? `${names.get(id)} (${id})` : id);
  const evidence = (source: CadDrive.Group["source"]) => `${source.kind} · ${source.detail}`;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-t px-3 py-2">
      {review.failed ? (
        <p role="alert" className="text-warning-foreground">
          <T>Could not verify the change. Check the current drive before retrying.</T>
        </p>
      ) : null}
      {review.editing && editable ? (
        <span className="me-auto text-muted-foreground">
          <T>Fit and wiring unknown</T>
        </span>
      ) : (
        <AskAgent
          threadRef={threadRef}
          isOfOtherPart={false}
          text={gt`Inspect this assembly and revise the drive proposal.`}
        />
      )}
      {study.state === "proposed" ? (
        <SharedTooltipTrigger
          label={gt`Review the entire drive proposal before accepting it.`}
          render={
            <Button size="xs" disabled={review.disabled} onClick={() => setOpen(true)}>
              <CheckIcon aria-hidden />
              <T>Looks right</T>
            </Button>
          }
        />
      ) : editable ? (
        <Button size="xs" variant="outline" onClick={onEdit}>
          <SlidersHorizontalIcon aria-hidden />
          {review.editing ? gt`Done` : gt`Edit path`}
        </Button>
      ) : null}
      {open && !review.disabled ? (
        <CadConfirm
          open
          onOpenChange={setOpen}
          variant="default"
          title={gt`Accept the entire drive?`}
          description={gt`This saves all groups and omissions, including other outputs. It does not verify motion, fit or wiring.`}
          confirmLabel={gt`Accept drive`}
          onConfirm={review.accept}
        >
          <div className="min-h-0 max-h-[45dvh] space-y-2 overflow-y-auto text-start text-xs wrap-anywhere">
            {study.review.removed.length ? (
              <p className="text-warning-foreground">{gt`Removed · ${{ groups: study.review.removed.join(", ") }}`}</p>
            ) : null}
            <p>{gt`Parts outside this check · ${{ count: study.unlistedParts }}`}</p>
            {omissions.length ? (
              <p className="text-warning-foreground">{omissions.join(" · ")}</p>
            ) : null}
            {groups.map(
              ({ key, kind, pieces, source, axis, motor, drive, gaps, mass, carriedBy }) => (
                <div key={key} className="space-y-1 border-t pt-2">
                  <b>
                    {drive ? `${drive.from} → ` : ""}
                    {key} · {kind}
                  </b>
                  {drive ? (
                    <p>
                      {drive.kind === "other"
                        ? `${drive.magnitude ?? "?"} ${drive.unit} · ${drive.sense ?? "?"}`
                        : `${drive.kind.replaceAll("_", " ")} · ${drive.teeth ? `${drive.teeth.driver}T → ${drive.teeth.driven}T` : "?"}`}{" "}
                      · {evidence(drive.source)}
                    </p>
                  ) : null}
                  {motor ? (
                    <p>
                      {motor.model ?? "?"} · {motor.facing.join(", ")} · {evidence(motor.source)}
                    </p>
                  ) : null}
                  {carriedBy ? <p>{gt`Carried by ${{ carriedBy }}`}</p> : null}
                  {axis ? (
                    <p>
                      ({axis.direction.join(", ")}) {axis.atMm ? point(axis.atMm) : ""} ·{" "}
                      {evidence(axis.source)}
                    </p>
                  ) : null}
                  {mass ? (
                    <p>
                      {weight(mass.kg)} · {evidence(mass.source)}
                    </p>
                  ) : null}
                  <p>{evidence(source)}</p>
                  <p className="text-muted-foreground">{pieces.map(part).join(", ")}</p>
                  {gaps?.map(({ from, to }) => (
                    <p key={JSON.stringify([from, to])}>
                      {part(from)} → {part(to)}
                    </p>
                  ))}
                </div>
              ),
            )}
          </div>
        </CadConfirm>
      ) : null}
    </div>
  );
}

export function SpeedTrial({
  goal,
  canTry,
  onTry,
}: {
  readonly goal: CadDrive.Goal;
  readonly canTry: (speed: number) => boolean;
  readonly onTry: (goal: CadDrive.Goal) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState<string | null>(null);
  // Only the displayed locale's decimal mark is valid. Never read a thousands separator as a decimal.
  const format = new Intl.NumberFormat(useFormattingLocale(), {
    useGrouping: false,
    maximumSignificantDigits: 21,
  });
  const decimal = format.formatToParts(1.5).find((part) => part.type === "decimal")?.value ?? ".";
  const parts = text?.trim().split(decimal);
  const speed =
    parts && parts.length <= 2 && parts.every((s) => /^\d+$/.test(s)) ? Number(parts.join(".")) : 0;
  const valid = speed > 0 && Number.isFinite(speed) && canTry(speed);
  return text === null ? (
    <SharedTooltipTrigger
      label={gt`Try a speed here without changing the saved drive.`}
      render={
        <Button variant="outline" size="xs" onClick={() => setText(format.format(goal.speed))}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Edit goal</T>
        </Button>
      }
    />
  ) : (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        onTry({
          ...goal,
          speed,
          source: { kind: "assumption", detail: gt`Trial speed for this view only.` },
        });
        setText(null);
      }}
    >
      <input
        autoFocus
        aria-label={gt`Goal`}
        inputMode="decimal"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="w-20 rounded border bg-background px-2 py-1"
        aria-invalid={!valid}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setText(null);
          }
        }}
      />
      <span>{goal.unit}</span>
      <Button type="submit" size="xs" disabled={!valid}>
        <T>Try speed</T>
      </Button>
      <Button type="button" size="xs" variant="ghost" onClick={() => setText(null)}>
        <T>Cancel</T>
      </Button>
    </form>
  );
}
