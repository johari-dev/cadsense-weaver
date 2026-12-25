import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { T, useGT } from "gt-react";
import { PencilIcon, PlusIcon, TagIcon, Trash2Icon, VariableIcon } from "lucide-react";

import { cn } from "~/lib/utils";

import { textDirection } from "../../textDirection";
import type { ValueChange } from "../edit/sharedSizes";
import { type CadChange, cadChanges, fieldLabel, type LookChange } from "./cadChanges";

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

/** Every change in the draft, in the order Apply sends them, whether a person or an agent made it. */
export function CadChangeList(props: {
  readonly operations: ReadonlyArray<CadOperation>;
  readonly baseFeatures: ReadonlyArray<OnshapeFeature>;
  /** What it does to sizes in Variable Studios. */
  readonly values: ReadonlyArray<ValueChange>;
  readonly looks: ReadonlyArray<LookChange> | undefined;
}) {
  const gt = useGT();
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
      {cadChanges(props.operations, props.baseFeatures).map((change) => {
        const Icon = KIND_ICONS[change.kind];
        return (
          <li
            // A feature that changed place is deleted and added.
            key={`${change.kind} ${change.featureId}`}
            className={ROW_CLASS}
          >
            <Icon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
            <span className="min-w-0 truncate" dir={textDirection(change.name)}>
              {change.name}
            </span>
            <span className={DETAIL_CLASS}>
              <ChangeDetail change={change} />
            </span>
          </li>
        );
      })}
      {(props.looks ?? []).map(({ madeBy, nth, name, color, isGone }) => (
        <li key={`look ${madeBy} ${nth}`} className={ROW_CLASS}>
          <TagIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
          <span className="min-w-0 truncate" dir={textDirection(name ?? "")}>
            {name ?? makers.get(madeBy) ?? madeBy}
          </span>
          <span className={cn(DETAIL_CLASS, "flex items-center gap-1.5")}>
            {isGone ? (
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
      ))}
    </ul>
  );
}
