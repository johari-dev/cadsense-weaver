import type { CadAssembly, CadPlacedPart } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { holdTargetOf, type NotHoldable } from "@t3tools/shared/cadHoldTarget";
import { T, useGT } from "gt-react";
import { LinkIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { IconButton } from "../edit/CadFeatureCard";
import { nameAmong } from "./robotRows";

/** Why a click did not choose what holds the new part. */
export type NotChosen =
  | NotHoldable
  | "a-new-part"
  | "a-bought-part"
  | "not-as-drawn"
  | "changed-meanwhile";

/** What the picked new parts are held to: one part for all of them, not the same for all, or nothing. */
const holdOf = (assembly: CadAssembly, picked: ReadonlyArray<CadPlacedPart>) => {
  const [first, ...others] = picked;
  const hold = first?.hold;
  const isSame = (one: CadPlacedPart) => JSON.stringify(one.hold) === JSON.stringify(hold);
  if (!others.every(isSame)) return { _tag: "not-one" } as const;
  if (hold === undefined) return { _tag: "none" } as const;
  const piece = assembly.pieces.find(({ path }) => pieceId(path) === hold.to);
  const now = holdTargetOf(assembly, hold.to);
  // After a sync another part can be there, or it can be in a group by now.
  const isThere = typeof now !== "string" && JSON.stringify(now) === JSON.stringify(hold);
  return piece && isThere
    ? ({ _tag: "part", id: hold.to, name: nameAmong(assembly.pieces, piece) } as const)
    : ({ _tag: "gone" } as const);
};

/** One line on the card of a new part: what it stays with, and the way to choose it on the model or in the list. */
export function HoldRow(props: {
  readonly assembly: CadAssembly;
  readonly picked: ReadonlyArray<CadPlacedPart>;
  readonly isChoosing: boolean;
  readonly notChosen: NotChosen | null;
  readonly onChoose: (isChoosing: boolean) => void;
  readonly onLetGo: () => void;
  /** Lights up others beside what is picked, none for an empty list. */
  readonly onPoint: (ids: ReadonlyArray<string>) => void;
}) {
  const { onChoose, onLetGo, onPoint, notChosen } = props;
  const gt = useGT();
  const hold = holdOf(props.assembly, props.picked);
  const [isPointed, setPointed] = useState(false);
  const holder = hold._tag === "part" && !props.isChoosing ? hold.id : null;
  if (isPointed && holder === null) setPointed(false);
  const pointedAt = isPointed ? holder : null;
  const point = useEffectEvent(onPoint);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer is lit up outside React, and a button that goes away under the mouse sends no leave
  useEffect(() => {
    if (pointedAt === null) return;
    point([pointedAt]);
    return () => point([]);
  }, [pointedAt]);
  const whyNot = (reason: NotChosen) => {
    switch (reason) {
      case "a-new-part":
        return gt`A new part cannot hold another one yet.`;
      case "a-bought-part":
        return gt`That part is not in the assembly.`;
      case "changed-meanwhile":
        return gt`The assembly has just changed. Choose again.`;
      case "not-as-drawn":
        return gt`The model is not up to date. Choose it in the list.`;
      case "a-group":
      case "inside-a-group":
        return gt`It is inside a group. Only parts outside of groups can hold a new one.`;
      case "copy-of-a-pattern":
        return gt`A pattern made it. Choose another part.`;
      case "in-a-mate-group":
        return gt`It is held in an Onshape group already. Choose another part.`;
      case "mates-not-read":
      case "mates-not-known":
        return gt`Its mates are not known. Sync, or choose another part.`;
      case "not-shown":
      case "no-such-piece":
        return gt`That part cannot hold a new one.`;
    }
  };
  const how = gt`It stays with that part as it is now, as a group in Onshape. If that moves anything else, the send stops.`;
  if (props.isChoosing)
    return (
      <div className="flex items-center gap-2">
        <div role="status" className="flex min-w-0 flex-1 items-center gap-1.5">
          <LinkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          {notChosen === null ? (
            <T>Click the part that holds it</T>
          ) : (
            <span className="text-warning-foreground">{whyNot(notChosen)}</span>
          )}
        </div>
        <Button size="xs" variant="ghost-muted" onClick={() => onChoose(false)}>
          <T>Cancel</T>
        </Button>
      </div>
    );
  if (hold._tag === "none")
    return (
      <SharedTooltipTrigger
        label={`${gt`Hold it to a part of the assembly.`} ${how}`}
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            className="self-start"
            onClick={() => onChoose(true)}
          >
            <LinkIcon aria-hidden />
            <T>Hold</T>
          </Button>
        }
      />
    );
  const Icon = hold._tag === "gone" ? TriangleAlertIcon : LinkIcon;
  return (
    <div role="group" aria-label={gt`What holds it`} className="flex items-center gap-1.5">
      <Icon
        aria-hidden
        className={
          hold._tag === "gone"
            ? "size-3.5 shrink-0 text-warning-foreground"
            : "size-3.5 shrink-0 text-muted-foreground"
        }
      />
      {hold._tag === "part" ? <T>Held with</T> : null}
      <SharedTooltipTrigger
        label={`${gt`Choose another part.`} ${how}`}
        render={
          <Button
            size="xs"
            variant="outline"
            className="min-w-0"
            onClick={() => onChoose(true)}
            onPointerEnter={() => setPointed(holder !== null)}
            onPointerLeave={() => setPointed(false)}
            onFocus={() => setPointed(holder !== null)}
            onBlur={() => setPointed(false)}
          >
            <span className="truncate">
              {hold._tag === "part"
                ? hold.name
                : hold._tag === "not-one"
                  ? gt`Not all held by one part`
                  : gt`What held it is gone or changed`}
            </span>
          </Button>
        }
      />
      <IconButton icon={XIcon} label={gt`Let it go`} onClick={onLetGo} />
    </div>
  );
}
