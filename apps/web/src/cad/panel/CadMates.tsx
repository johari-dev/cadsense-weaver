import type { CadAssembly, CadAssemblyPiece } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import {
  BoxIcon,
  CircleDashedIcon,
  CircleQuestionMarkIcon,
  EqualIcon,
  LinkIcon,
  type LucideIcon,
  MoveHorizontalIcon,
  MoveIcon,
  PinIcon,
  Rotate3dIcon,
  RotateCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { PartDetail } from "./CadRobotPart";
import {
  findingsOf,
  linesOfPart,
  type MateFinding,
  type MateLine,
  MOST_NAMES,
  type OtherSide,
} from "./mateLines";

type Joint = Extract<MateLine, { readonly _tag: "joint" }>;
type Attached = Extract<MateLine, { readonly _tag: "attached" }>;
interface Words {
  readonly icon: LucideIcon;
  /** Orange or red for what somebody should look at. */
  readonly tone?: "warning" | "error";
  readonly text: string;
  /** The whole of it, in the tooltip. */
  readonly detail: string;
}

const JOINT_ICONS: Record<Joint["kind"], LucideIcon> = {
  revolute: RotateCwIcon,
  slider: MoveHorizontalIcon,
  cylindrical: RotateCwIcon,
  "pin-slot": MoveHorizontalIcon,
  planar: MoveIcon,
  ball: Rotate3dIcon,
  parallel: EqualIcon,
};
/** One that everything hangs on can have dozens. */
const MOST_JOINTS = 3;
/** In place of a line's key, for all of those that are left out. */
const MORE = "more";

/** The first few names, and how many more there are. */
function useListed() {
  const gt = useGT();
  return (all: ReadonlyArray<string>, inAll?: number) => {
    const count = inAll ?? all.length;
    const names = all.slice(0, MOST_NAMES).join(", ");
    const more = count - MOST_NAMES;
    return more <= 0 ? names : gt`${{ names }} and ${{ count: more }} more`;
  };
}

function useMateWords() {
  const gt = useGT();
  const listed = useListed();
  const allows = (kind: Joint["kind"], name: string) => {
    switch (kind) {
      case "revolute":
        return gt`Turns on ${{ name }}`;
      case "slider":
        return gt`Slides on ${{ name }}`;
      case "cylindrical":
        return gt`Turns and slides on ${{ name }}`;
      case "pin-slot":
        return gt`Turns and slides in a slot on ${{ name }}`;
      case "planar":
        return gt`Moves flat on ${{ name }}`;
      case "ball":
        return gt`Turns every way on ${{ name }}`;
      case "parallel":
        return gt`Stays parallel to ${{ name }}`;
    }
  };
  const nameOf = (to: OtherSide) => {
    switch (to._tag) {
      case "piece":
        return to.name;
      case "origin":
        return gt`the assembly's origin`;
      case "group-origin":
        return gt`the origin of ${{ name: to.name }}`;
      case "unlisted":
        return gt`a sketch or surface`;
    }
  };
  return (line: MateLine): Words => {
    switch (line._tag) {
      case "trouble": {
        const { state, names } = line;
        const isOne = names.length === 1;
        return state === "broken"
          ? {
              icon: TriangleAlertIcon,
              tone: "error",
              text: isOne
                ? gt`${{ name: names[0]! }} is broken`
                : gt`${{ count: names.length }} mates are broken`,
              detail: gt`Broken in Onshape: ${{ names: listed(names) }}. It can only be mended there.`,
            }
          : {
              icon: TriangleAlertIcon,
              tone: "warning",
              text: isOne
                ? gt`Warning for ${{ name: names[0]! }}`
                : gt`${{ count: names.length }} mates have warnings`,
              detail: gt`Onshape warns about ${{ names: listed(names) }}.`,
            };
      }
      case "joint": {
        const { kind, to, names, isSure } = line;
        const detail = isSure
          ? gt`What ${{ names: listed(names) }} allows in Onshape. Weaver did not try it.`
          : gt`What ${{ names: listed(names) }} allows in Onshape. Onshape did not say whether it works.`;
        return { icon: JOINT_ICONS[kind], text: allows(kind, nameOf(to)), detail };
      }
      case "attached": {
        const how = gt`Fastened in Onshape by ${{ names: listed(line.names) }}.`;
        return {
          icon: LinkIcon,
          text: gt`Fastened to ${{ name: nameOf(line.to) }}`,
          detail: line.isSure ? how : `${how} ${gt`Onshape did not say whether it works.`}`,
        };
      }
      case "held": {
        const how = gt`Fastened or grouped in Onshape, directly or through other parts.`;
        return {
          icon: LinkIcon,
          text: gt`${plural(
            { count: line.ids.length },
            {
              one: part`Held with ${{ count: line.ids.length }} part`,
              other: part`Held with ${{ count: line.ids.length }} parts`,
            },
          )}`,
          detail: line.isSure
            ? how
            : `${how} ${gt`Onshape did not say whether every one of these mates works.`}`,
        };
      }
      case "fixed":
        return { icon: PinIcon, text: gt`Fixed`, detail: gt`Fixed in place in Onshape.` };
      case "around":
        return {
          icon: BoxIcon,
          text: gt`${{ name: line.name }} has a mate`,
          detail: gt`The mate is on the whole group. Whether this part moves in it is not known.`,
        };
      case "no-mate":
        return {
          icon: CircleDashedIcon,
          text: gt`No mate`,
          detail: gt`No mate or group in Onshape names this part, and it is not fixed.`,
        };
      case "resting":
        return {
          icon: CircleDashedIcon,
          text: gt`No working mate`,
          detail: gt`Its mates are switched off, broken, or wait for a part that is switched off or gone.`,
        };
      case "not-known":
        return {
          icon: CircleQuestionMarkIcon,
          text: gt`Not known what holds it`,
          detail: gt`Onshape did not say enough about the mates of this part.`,
        };
      case "not-read":
        return {
          icon: CircleQuestionMarkIcon,
          text: gt`Mates not read`,
          detail: gt`Sync to try reading them.`,
        };
    }
  };
}

/** What holds one part, under its name. Resting on a line lights up the parts that it is about. */
export function PartMates(props: {
  readonly assembly: CadAssembly;
  readonly piece: CadAssemblyPiece;
  readonly onPoint: (ids: ReadonlyArray<string>) => void;
}) {
  const { assembly, piece, onPoint } = props;
  const gt = useGT();
  const wordsOf = useMateWords();
  const listed = useListed();
  const lines = linesOfPart(assembly, piece);
  const isSide = (line: MateLine) => line._tag === "joint" || line._tag === "attached";
  const more = lines.filter((line): line is Joint | Attached => isSide(line)).slice(MOST_JOINTS);
  const shown = lines.filter((line) => !more.some(({ key }) => key === line.key));
  /** The line that the mouse or the keyboard is on. It can say something else after a sync, or be gone. */
  const [pointed, setPointed] = useState<string | null>(null);
  const line = shown.find(({ key }) => key === pointed);
  const isOnMore = pointed === MORE && more.length > 0;
  // Or it would light up again by itself when it comes back.
  if (pointed !== null && line === undefined && !isOnMore) setPointed(null);
  const ids = isOnMore
    ? [...new Set(more.flatMap((one) => one.ids))]
    : line !== undefined && "ids" in line
      ? line.ids
      : [];
  /** For the element of a line, by its key. */
  const pointing = (key: string) => ({
    onPointerEnter: () => setPointed(key),
    onPointerLeave: () => setPointed(null),
    onFocus: () => setPointed(key),
    onBlur: () => setPointed(null),
  });
  const point = useEffectEvent(onPoint);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer is lit up outside React, and a line that goes away under the mouse sends no leave
  useEffect(() => {
    point(ids);
    return () => point([]);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new list in every render
  }, [ids.join("\n")]);
  if (lines.length === 0) return null;
  return (
    // In a low window it gives the directions of a cut their room.
    <ul className="flex max-h-36 min-w-0 flex-col items-start overflow-y-auto overscroll-contain [@media(max-height:36rem)]:max-h-[calc(9rem-var(--cad-compass,0px))]">
      {shown.map((line) => {
        const { icon: Icon, tone, text, detail } = wordsOf(line);
        return (
          <li key={line.key} className="max-w-full" {...pointing(line.key)}>
            {/* Beside the card, or it would cover the other lines. */}
            <PartDetail label={`${text}. ${detail}`} detail={detail} side="right">
              <Icon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground",
                  tone === "error" && "text-destructive-foreground",
                  tone === "warning" && "text-warning-foreground",
                )}
              />
              <span className="font-normal">{text}</span>
            </PartDetail>
          </li>
        );
      })}
      {more.length === 0 ? null : (
        <li className="max-w-full" {...pointing(MORE)}>
          <PartDetail
            side="right"
            label={gt`Also ${{ names: listed(more.flatMap(({ names }) => names)) }}.`}
          >
            <span className="font-normal text-muted-foreground">
              {gt`${{ count: more.length }} more`}
            </span>
          </PartDetail>
        </li>
      )}
    </ul>
  );
}

const FINDING_ICONS: Record<MateFinding["_tag"], LucideIcon> = {
  broken: TriangleAlertIcon,
  warning: TriangleAlertIcon,
  "no-mate": CircleDashedIcon,
  resting: CircleDashedIcon,
  "not-known": CircleQuestionMarkIcon,
};

/** A mark beside the count of the parts, only when something about the mates needs a look. */
export function MatesMark(props: {
  readonly assembly: CadAssembly;
  /** Lights up the parts of one line. */
  readonly onShow: (ids: ReadonlyArray<string>) => void;
}) {
  const { assembly, onShow } = props;
  const gt = useGT();
  const listed = useListed();
  const { toLookAt, findings } = findingsOf(assembly);
  if (toLookAt === 0) return null;
  const wordsOf = ({ _tag, ...found }: MateFinding) => {
    const names = listed(found.names, found.count);
    switch (_tag) {
      case "broken":
        return gt`Broken: ${{ names }}`;
      case "warning":
        return gt`Warning: ${{ names }}`;
      case "no-mate":
        return gt`No mate: ${{ names }}`;
      case "resting":
        return gt`No working mate: ${{ names }}`;
      case "not-known":
        return gt`Not known: ${{ names }}`;
    }
  };
  const label = gt`Mates that need a look`;
  return (
    <Popover>
      <SharedTooltipTrigger
        label={label}
        render={
          <PopoverTrigger
            render={
              <Button
                variant="ghost-warning"
                size="compact"
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                aria-label={label}
              />
            }
          />
        }
      >
        <TriangleAlertIcon aria-hidden />
        <span className="tabular-nums">{toLookAt}</span>
      </SharedTooltipTrigger>
      <PopoverPopup align="start" padding="compact" className="max-w-80">
        <ul aria-label={label} className="flex flex-col gap-0.5 text-xs">
          {findings.map((finding) => {
            const Icon = FINDING_ICONS[finding._tag];
            return (
              <li key={finding._tag}>
                <button
                  type="button"
                  className="flex w-full items-start gap-2 rounded px-1 py-1 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  onClick={() => onShow(finding.ids)}
                >
                  <Icon
                    aria-hidden
                    className={cn(
                      "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
                      finding._tag === "broken" && "text-destructive-foreground",
                      finding._tag === "warning" && "text-warning-foreground",
                    )}
                  />
                  <span className="min-w-0 wrap-anywhere">{wordsOf(finding)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}
