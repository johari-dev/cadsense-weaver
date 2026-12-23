import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { textDirection } from "../../textDirection";
import { type CadChange, cadChanges, fieldLabel } from "./cadChanges";

const KIND_ICONS = { added: PlusIcon, edited: PencilIcon, deleted: Trash2Icon };

/** Everything the change does, a line for each part. */
function ChangeDetail({ change }: { readonly change: CadChange }) {
  const gt = useGT();
  switch (change.kind) {
    case "added":
      return <T>Added</T>;
    case "deleted":
      return <T>Deleted</T>;
    case "edited":
      return (
        <>
          {change.values.map(({ field, from, to }) => (
            <span key={field} className="block truncate">
              {change.values.length > 1 ? `${fieldLabel(field)} ` : null}
              <span className="sr-only">{gt`Was ${{ value: from }}`}</span>
              <del aria-hidden>{from}</del> <span className="text-foreground">{to}</span>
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

/** Every change in the draft, in the order Apply sends them, whether a person or an agent made it. */
export function CadChangeList(props: {
  readonly operations: ReadonlyArray<CadOperation>;
  readonly baseFeatures: ReadonlyArray<OnshapeFeature>;
}) {
  const gt = useGT();
  return (
    <ul
      aria-label={gt`Changes`}
      // Scrolls, so the keyboard must be able to reach it.
      tabIndex={0}
      className="max-h-56 min-h-0 overflow-y-auto overscroll-contain rounded-md text-start text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {cadChanges(props.operations, props.baseFeatures).map((change) => {
        const Icon = KIND_ICONS[change.kind];
        return (
          <li
            // A feature that changed place is deleted and added.
            key={`${change.kind} ${change.featureId}`}
            className="flex min-h-7 items-center gap-2 px-3 py-1 [contain-intrinsic-size:auto_1.75rem] [content-visibility:auto]"
          >
            <Icon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
            <span className="min-w-0 truncate" dir={textDirection(change.name)}>
              {change.name}
            </span>
            <span className="ms-auto max-w-3/5 shrink-0 text-end text-muted-foreground tabular-nums">
              <ChangeDetail change={change} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}
