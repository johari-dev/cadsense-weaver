import type { CadOperation, CadPlan, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { PencilIcon, PlusIcon, TagIcon, Trash2Icon, VariableIcon } from "lucide-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

import { textDirection } from "../../textDirection";
import { changedElsewhere, type EditProblem } from "../edit/cadEditing";
import { featureIcon } from "../edit/featureIcon";
import type { ValueChange } from "../edit/sharedSizes";
import {
  type CadChange,
  cadChanges,
  fieldLabel,
  type LookChange,
  isSamePart,
  type OwnPart,
  type OwnParts,
  partRows,
} from "./cadChanges";
import { CAD_ADDED_CLASS } from "./surface";

const NOT_ASKED = () => () => {};

const KIND_ICONS = { added: PlusIcon, edited: PencilIcon, deleted: Trash2Icon };

/** Everything the change does, a line for each part. */
function ChangeDetail({ change }: { readonly change: CadChange }) {
  switch (change.kind) {
    case "added":
      return <T>Added</T>;
    case "deleted":
      return <T>Deleted</T>;
    case "edited":
      return (
        <>
          {change.values.map(({ field, from, to }) => (
            <span key={field} className="block wrap-anywhere">
              {change.values.length > 1 ? `${fieldLabel(field)} ` : null}
              <FromTo from={from} to={to} />
            </span>
          ))}
          {change.suppressed === null ? null : (
            <span className="block truncate">
              {change.suppressed ? <T>Suppressed</T> : <T>Unsuppressed</T>}
            </span>
          )}
          {change.other ? (
            <span className="block truncate">
              <T>Other settings changed</T>
            </span>
          ) : null}
        </>
      );
  }
}

const ROW_CLASS =
  "flex min-h-7 items-center gap-2 px-3 py-1 [contain-intrinsic-size:auto_1.75rem] [content-visibility:auto]";
const DETAIL_CLASS = "ms-auto max-w-3/5 shrink-0 text-end text-muted-foreground tabular-nums";

const FromTo = ({ from, to }: Pick<ValueChange, "from" | "to">) => {
  const gt = useGT();
  return (
    <>
      {from === null ? null : (
        <>
          <span className="sr-only">{gt`Was ${{ value: from }}`}</span>
          <del aria-hidden>{from}</del>{" "}
        </>
      )}
      <span className="text-foreground">{to ?? <T>Not in the draft now</T>}</span>
    </>
  );
};

/** Says why the name was not saved, null when it was. */
export type RenamePart = (part: OwnPart, name: string) => Promise<EditProblem>;

interface Typed {
  readonly text: string;
  /** The name that the user was looking at. */
  readonly seen: string;
  /** The part they opened it for. The name is for no other, also when one takes its place in the row. */
  readonly part: OwnPart;
}

/**
 * A name that becomes a field on a click. Enter or leaving the field saves, Escape puts the old one back. What the
 * user typed stays until it is saved.
 */
function PartName(props: {
  readonly name: string;
  /** The draft has it, and not only an older rebuild. */
  readonly isSaved: boolean;
  readonly part: OwnPart;
  readonly onRename: RenamePart;
  /** The field has a name that is not saved, until what this returns is called. */
  readonly onTyping: () => () => void;
  /** The row is gone, and with it a name that was not saved. */
  readonly onLost: (problem: string) => void;
}) {
  const { name, part } = props;
  const gt = useGT();
  const problemId = useId();
  const [typed, setTyped] = useState<Typed | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  /** The keyboard goes on where it was. */
  const [isLeftByKey, setIsLeftByKey] = useState(false);
  const isThere = useRef(true);
  const input = useRef<HTMLInputElement>(null);
  const lose = (text: string, reason: string) =>
    props.onLost(gt`${{ size: text }} was not saved. ${{ reason }}`);
  const leave = useEffectEvent(() => {
    // One on its way to the draft reports for itself.
    if (typed === null || isSaving || typed.text.trim() === typed.seen) return;
    lose(typed.text, gt`Its field closed.`);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the part can go while its name is typed, and only unmounting tells the field
  useEffect(() => {
    isThere.current = true;
    return () => {
      isThere.current = false;
      leave();
    };
  }, []);
  const isTyping = typed !== null && !isSaving;
  const startTyping = useEffectEvent(() => props.onTyping());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Send waits for text that is not saved, also if the field goes away
  useEffect(() => (isTyping ? startTyping() : undefined), [isTyping]);
  const close = (by: "key" | "blur") => {
    setIsLeftByKey(by === "key");
    setTyped(null);
    setProblem(null);
  };
  const save = async (by: "key" | "blur") => {
    if (typed === null || isSaving) return;
    const next = typed.text.trim();
    if (next === "" || next === typed.seen) return close(by);
    if (!isSamePart(part, typed.part)) return setProblem(changedElsewhere(gt));
    if (next === name && props.isSaved) return close(by);
    if (name !== typed.seen && name !== next) {
      setTyped({ ...typed, seen: name });
      return setProblem(
        gt`This changed to ${{ value: name }} while you were typing. Press Enter to replace it.`,
      );
    }
    setIsSaving(true);
    const failure = await props.onRename(part, next);
    if (!isThere.current) return failure === null ? undefined : lose(next, failure);
    setIsSaving(false);
    // The user can have gone on to something else meanwhile.
    const isStillHere = input.current?.ownerDocument.activeElement === input.current;
    if (failure === null) close(by === "key" && isStillHere ? "key" : "blur");
    else setProblem(failure);
  };
  if (typed === null)
    return (
      <button
        type="button"
        autoFocus={isLeftByKey}
        aria-label={gt`Rename ${{ name }}`}
        dir={textDirection(name)}
        onClick={() => setTyped({ text: name, seen: name, part })}
        className="-mx-1 flex min-w-0 items-center gap-1 rounded px-1 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="truncate">{name}</span>
        <PencilIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      </button>
    );
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <input
        // The click that opened it is what asks for the focus.
        autoFocus
        ref={input}
        aria-label={gt`Name of the part`}
        aria-invalid={problem !== null}
        aria-describedby={problem === null ? undefined : problemId}
        // Nothing newer can be typed than what is being saved.
        readOnly={isSaving}
        value={typed.text}
        maxLength={256}
        dir={textDirection(typed.text)}
        onFocus={(event) => event.target.select()}
        onChange={(event) => {
          setTyped({ ...typed, text: event.target.value });
          setProblem(null);
        }}
        onBlur={() => {
          // What was refused is not sent again until the user says so.
          if (problem === null) void save("blur");
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          // Holding Enter must not answer the warning it just raised.
          if (event.key === "Enter") {
            // The button that takes the focus would open the field again with the same key.
            event.preventDefault();
            if (!event.repeat) void save("key");
          }
          if (event.key !== "Escape") return;
          event.stopPropagation();
          if (!isSaving) close("key");
        }}
        className="h-6 w-full min-w-0 rounded border bg-background px-1.5 outline-none read-only:opacity-60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      />
      {problem === null ? null : (
        <span id={problemId} role="alert" className="py-0.5 text-warning-foreground">
          {problem}
        </span>
      )}
    </span>
  );
}

/** Every change in the draft, in the order they are sent, whether a person or an agent made it. */
export function CadChangeList(props: {
  readonly operations: ReadonlyArray<CadOperation>;
  readonly otherParts?: CadPlan["otherParts"];
  readonly baseFeatures: ReadonlyArray<OnshapeFeature>;
  /** What it does to sizes in Variable Studios. */
  readonly values: ReadonlyArray<ValueChange>;
  readonly looks: ReadonlyArray<LookChange> | undefined;
  /** With `onRename`, for the draft as it is now. Those without a name of their own are listed too. */
  readonly ownParts?: OwnParts | undefined;
  readonly onRename?: RenamePart;
  readonly onTyping?: () => () => void;
  /** Gets which name was not saved, and why, when its field is gone. */
  readonly onLostName?: (problem: string) => void;
}) {
  const gt = useGT();
  const { onRename, onLostName, onTyping = NOT_ASKED } = props;
  // A new design can be hundreds of additions. Keep their common action in view as they scroll.
  const additions =
    props.operations.length > 1 &&
    props.operations.every((op) => op._tag === "add-feature") &&
    props.values.length === 0 &&
    !props.looks?.length &&
    !props.ownParts?.length
      ? props.operations
      : null;
  const makers = new Map(
    [
      ...props.baseFeatures,
      ...props.operations.flatMap((one) => ("feature" in one ? one.feature : [])),
    ].map((one) => [one.featureId, shownName(one)]),
  );
  return (
    <ul
      aria-label={gt`Changes`}
      // Scrolls, so the keyboard must be able to reach it.
      tabIndex={0}
      className="max-h-56 min-h-0 overflow-y-auto overscroll-contain rounded-md text-start text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {additions === null ? null : (
        <li
          role="presentation"
          className="sticky top-0 z-10 flex items-center gap-2 border-y bg-popover px-3 py-1.5 tabular-nums"
        >
          <PlusIcon aria-hidden className={cn("size-3.5", CAD_ADDED_CLASS)} />
          <T>Added</T>
          <span>{additions.length}</span>
        </li>
      )}
      {props.otherParts?.map(({ source, name, count }) => (
        <li key={source.elementId} className={ROW_CLASS}>
          <PencilIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate" dir={textDirection(name)}>
            {name}
          </span>
          {count > 0 ? <span className={DETAIL_CLASS}>{count}</span> : null}
        </li>
      ))}
      {props.values.map(({ elementId, table, name, from, to }) => (
        <li key={`${elementId} ${name}`} className={ROW_CLASS}>
          <VariableIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate">#{name}</span>
            {table === null ? null : (
              <span className="truncate text-2xs text-muted-foreground" dir={textDirection(table)}>
                {table}
              </span>
            )}
          </span>
          <span className={cn(DETAIL_CLASS, "wrap-anywhere")}>
            <FromTo from={from} to={to} />
          </span>
        </li>
      ))}
      {cadChanges(props.operations, props.baseFeatures).map((change, index) => {
        const added = additions?.[index];
        const Icon = added ? featureIcon(added.feature.featureType) : KIND_ICONS[change.kind];
        return (
          <li
            // A feature that changed place is deleted and added.
            key={`${change.kind} ${change.featureId}`}
            className={ROW_CLASS}
          >
            <Icon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0",
                change.kind === "added" ? CAD_ADDED_CLASS : "text-info-foreground",
              )}
            />
            <span className="min-w-0 truncate" dir={textDirection(change.name)}>
              {change.name}
            </span>
            {added ? null : (
              <span className={DETAIL_CLASS}>
                <ChangeDetail change={change} />
              </span>
            )}
          </li>
        );
      })}
      {partRows(props.looks, onRename && props.ownParts).map(({ key, look, part }) => {
        const { madeBy, name, color, isGone } = look ?? {};
        const shown = name ?? (look === null ? part?.label : makers.get(madeBy!)) ?? madeBy ?? "";
        return (
          <li key={`part ${key}`} className={ROW_CLASS}>
            {part === undefined ? (
              <TagIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
            ) : (
              <SharedTooltipTrigger
                label={gt`New part`}
                render={
                  <span
                    role="img"
                    tabIndex={look === null ? undefined : 0}
                    aria-label={gt`New part`}
                    className={cn("shrink-0", CAD_ADDED_CLASS)}
                  >
                    <PlusIcon aria-hidden className="size-3.5" />
                  </span>
                }
              />
            )}
            {part === undefined || onRename === undefined ? (
              <span className="min-w-0 truncate" dir={textDirection(shown)}>
                {shown}
              </span>
            ) : (
              <PartName
                name={shown}
                part={part}
                isSaved={look?.name !== undefined}
                onRename={onRename}
                onTyping={onTyping}
                onLost={(problem) => onLostName?.(problem)}
              />
            )}
            <span className={cn(DETAIL_CLASS, "flex items-center gap-1.5")}>
              {look === null ? (
                <span aria-hidden>
                  <T>New part</T>
                </span>
              ) : isGone ? (
                <T>Not in the draft now</T>
              ) : name === undefined ? (
                <T>New color</T>
              ) : color === undefined ? (
                <T>New name</T>
              ) : (
                <T>New name and color</T>
              )}
              {color === undefined ? null : (
                <span
                  aria-hidden
                  className="size-3 rounded-full border border-border"
                  style={{ backgroundColor: `rgb(${color.join(" ")})` }}
                />
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
