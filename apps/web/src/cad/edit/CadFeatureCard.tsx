import type {
  CadDraft,
  CadDraftVersionSummary,
  CadVariableStudio,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeVariableTable,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import {
  changeableStudioOf,
  expressionOf,
  studioInDocument,
  uncertainNames,
} from "@t3tools/shared/cadVariables";
import {
  BoxIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
  EyeIcon,
  EyeOffIcon,
  HistoryIcon,
  ListTreeIcon,
  LockIcon,
  type LucideIcon,
  PlusIcon,
  RefreshCwIcon,
  TablePropertiesIcon,
  Trash2Icon,
  TriangleAlertIcon,
  VariableIcon,
  XIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, Suspense, useId, useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import { PartDetail } from "../PartDetail";
import { CAD_ADDED_CLASS } from "../panel/surface";
import type { ReadVersion, VersionCache } from "./cadEditing";
import {
  type FeatureSize,
  inputsOf,
  type PartVariables,
  sizesOf,
  usedVariables,
  variablesOf,
} from "./cadFeatures";
import { featureIcon } from "./featureIcon";
import { CadStepName } from "./CadStepName";
import { SIZE_SYMBOLS } from "./CadSizeField";
import { sharedSizes } from "./sharedSizes";

const TABS = [
  { id: "features", label: msg("Features"), icon: ListTreeIcon },
  { id: "variables", label: msg("Variables"), icon: VariableIcon },
  { id: "versions", label: msg("Versions"), icon: HistoryIcon },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** A button with only an icon, named by its tooltip. */
export function IconButton(props: {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly side?: "right";
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={props.label}
            disabled={props.disabled ?? false}
            onClick={props.onClick}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <Icon />
      </TooltipTrigger>
      <TooltipPopup side={props.side}>{props.label}</TooltipPopup>
    </Tooltip>
  );
}

/** Suppress and delete, shown beside a feature wherever it is open. */
export function FeatureActions(props: {
  readonly feature: OnshapeFeature;
  readonly readOnly: boolean;
  readonly onSuppress: (feature: OnshapeFeature) => void;
  readonly onDelete: (feature: OnshapeFeature) => void;
}) {
  const { feature, readOnly } = props;
  const gt = useGT();
  const name = shownName(feature);
  return (
    <>
      <IconButton
        disabled={readOnly}
        icon={feature.suppressed === true ? EyeOffIcon : EyeIcon}
        label={feature.suppressed === true ? gt`Unsuppress ${{ name }}` : gt`Suppress ${{ name }}`}
        onClick={() => props.onSuppress(feature)}
      />
      <Button
        size="xs"
        variant="ghost"
        className="pointer-coarse:min-h-11"
        disabled={readOnly}
        aria-label={gt`Delete ${{ name }}`}
        onClick={() => props.onDelete(feature)}
      >
        <Trash2Icon aria-hidden />
        <T>Delete</T>
      </Button>
    </>
  );
}

interface CardProps {
  readonly draft: CadDraft;
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
  readonly versions: VersionCache;
  readonly readVersion: ReadVersion;
  readonly readOnly: boolean;
  readonly selectedId: string | null;
  /** What is wrong with a feature in Onshape, null when nothing is known. */
  readonly problemOf: (featureId: string) => string | null;
  /** The selected feature opens in the list. It stays closed while its sizes are on the model. */
  readonly expanded: boolean;
  readonly onSelect: (featureId: OnshapeFeatureId | null) => void;
  readonly onRestore: (revision: number) => void;
  readonly onClose: () => void;
  /** Undo and redo, where there is no toolbar for them. */
  readonly steps?: ReactNode;
  /** In a column of the panel, not over the corner of the model. */
  readonly isInColumn?: boolean;
  readonly used?: PartVariables | undefined;
  readonly renderSize: (feature: OnshapeFeature, size: FeatureSize) => ReactNode;
  readonly isTyping: (key: string) => boolean;
  /** The field for one row of a table. */
  readonly renderShared: (
    studio: CadVariableStudio,
    row: ReturnType<typeof sharedSizes>[number],
  ) => ReactNode;
  readonly renderDetails: (feature: OnshapeFeature) => ReactNode;
}

export function CadFeatureCard(props: CardProps) {
  const gt = useGT();
  const m = useMessages();
  const [tab, setTab] = useState<Tab>(
    props.isInColumn &&
      (props.draft.variableStudios.length ||
        props.draft.variableTables.some(({ variables }) => variables.length) ||
        props.draft.workingFeatures.some((f) => f.featureType === "assignVariable"))
      ? "variables"
      : "features",
  );
  return (
    <section
      aria-label={gt`Features and variables`}
      className={cn(
        "pointer-events-auto flex w-74 flex-col overflow-hidden rounded-xl border bg-card/92 shadow-xl",
        props.isInColumn
          ? "min-h-24 w-full shrink rounded-none border-0 bg-transparent shadow-none"
          : "absolute top-2.5 left-2.5 ml-(--cad-rail) max-h-[calc(100%-1.75rem-var(--cad-notes,5.25rem)-var(--cad-row,0px))] max-w-[calc(100%-1.25rem-var(--cad-rail,0px))] @max-2xl:z-10",
      )}
    >
      <div className="flex items-center gap-1 border-b px-2 py-1.5 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
        <ToggleGroup
          aria-label={gt`Show`}
          onValueChange={([next]) => {
            if (next === undefined) return;
            props.versions.retryFailed();
            setTab(next as Tab);
          }}
          value={[tab]}
        >
          {TABS.map(({ id, label, icon: Icon }) => {
            const sizes = props.isInColumn && id === "variables";
            const title = sizes ? gt`Sizes` : m(label);
            return (
              <SharedTooltipTrigger
                key={id}
                label={title}
                render={
                  <Toggle value={id} aria-label={title} className={sizes ? undefined : "w-10"}>
                    <Icon aria-hidden />
                    {sizes ? title : null}
                  </Toggle>
                }
              />
            );
          })}
        </ToggleGroup>
        <span className="flex-1" />
        {props.steps}
        {props.isInColumn ? null : (
          <IconButton icon={XIcon} label={gt`Close`} onClick={props.onClose} />
        )}
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        {tab === "features" ? <Features {...props} /> : null}
        {tab === "variables" ? <Variables {...props} /> : null}
        {tab === "versions" ? <Versions {...props} /> : null}
      </div>
    </section>
  );
}

function Features(props: CardProps) {
  const gt = useGT();
  const addedLabel = gt`Added`;
  const base = new Map(props.draft.baseFeatures.map((feature) => [feature.featureId, feature]));
  if (props.isInColumn && props.draft.workingFeatures.length === 0)
    return (
      <p className="px-2.5 py-3 text-muted-foreground text-xs">
        <T>This part has no features to change.</T>
      </p>
    );
  return (
    <ul>
      {props.draft.workingFeatures.map((feature) => {
        const selected = feature.featureId === props.selectedId;
        const Icon = featureIcon(feature.featureType);
        const [size] = sizesOf(feature).sizes;
        const before = base.get(feature.featureId);
        const added = before === undefined;
        const resized =
          before !== undefined &&
          size !== undefined &&
          sizesOf(before).sizes.find(({ key }) => key === size.key)?.expression !== size.expression;
        const suppressed = feature.suppressed === true;
        const problem = props.problemOf(feature.featureId);
        return (
          <li key={feature.featureId}>
            <button
              aria-expanded={selected && props.expanded}
              data-feature={feature.featureId}
              aria-description={added ? addedLabel : undefined}
              className={cn(
                "flex min-h-7 w-full items-center gap-2 px-2.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                selected && "bg-primary/18 hover:bg-primary/18",
                suppressed && "text-muted-foreground line-through",
              )}
              onClick={() => props.onSelect(selected && props.expanded ? null : feature.featureId)}
              type="button"
            >
              <Icon
                className={cn("size-3.5 shrink-0", resized ? "text-info" : "text-muted-foreground")}
              />
              <span className="min-w-0 flex-1 truncate">{shownName(feature)}</span>
              {added ? (
                <SharedTooltipTrigger
                  label={addedLabel}
                  render={
                    <span aria-hidden className={cn("shrink-0", CAD_ADDED_CLASS)}>
                      <PlusIcon className="size-3.5" />
                    </span>
                  }
                />
              ) : null}
              {problem === null ? null : (
                <SharedTooltipTrigger
                  label={problem}
                  render={
                    <span className="shrink-0">
                      <TriangleAlertIcon className="size-3.5 text-destructive-foreground" />
                      <span className="sr-only">
                        <T>Has a problem</T>
                      </span>
                    </span>
                  }
                />
              )}
              {suppressed ? <EyeOffIcon className="size-3 shrink-0" /> : null}
              {size === undefined || feature.featureType === "newSketch" ? null : (
                <span
                  className={cn(
                    "max-w-28 shrink-0 truncate tabular-nums",
                    resized ? "text-info" : "text-muted-foreground",
                  )}
                >
                  {size.label !== null && SIZE_SYMBOLS[size.label]} {size.expression}
                </span>
              )}
            </button>
            {selected && props.expanded ? (
              <div className="flex flex-col items-start gap-1.5 border-b bg-primary/6 px-2.5 py-2 text-xs">
                {props.renderDetails(feature)}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

const MOST_PART_SIZES = 6;

/** One variable, and what it is or a field to change it. */
function VariableRow(props: {
  readonly name: string;
  readonly description?: string | undefined;
  readonly note?: ReactNode;
  readonly children: ReactNode;
}) {
  const name = (
    <span className="flex min-w-0 flex-1 flex-col">
      {props.description ? (
        <span className="truncate leading-snug">{props.description}</span>
      ) : null}
      <span
        className={cn(
          "font-mono text-2xs",
          props.description !== undefined ? "truncate" : "wrap-anywhere",
          props.description && "text-muted-foreground",
        )}
      >
        #{props.name}
      </span>
      {props.note}
    </span>
  );
  return (
    <li className="flex min-h-7 min-w-0 items-center gap-2 px-2.5 py-0.5 text-xs">
      {props.description ? null : (
        <VariableIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      {props.description === undefined ? (
        name
      ) : (
        <PartDetail
          label={`${props.description} #${props.name}`.trim()}
          className="min-w-0 flex-1 font-normal"
        >
          {name}
        </PartDetail>
      )}
      {props.description === undefined ? (
        props.children
      ) : (
        <div className="flex min-w-0 max-w-[min(7rem,50%)] justify-end wrap-anywhere [&_s]:max-w-12 [&_s]:shrink-0 [&_s]:truncate [&>div]:min-w-0">
          {props.children}
        </div>
      )}
    </li>
  );
}

const PlainValue = ({ expression }: { readonly expression: string }) => (
  <span className="max-w-32 truncate text-muted-foreground tabular-nums">{expression}</span>
);

/** The variables of one place, under its name. */
function VariableGroup(props: {
  readonly icon: LucideIcon;
  readonly name: string;
  /** What kind of place it is, when the name does not say. */
  readonly kind?: string | undefined;
  readonly note?: string | null;
  readonly tooltip?: string | null;
  readonly children: ReactNode;
}) {
  const Icon = props.icon;
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="border-t border-border/60 pt-1.5 pb-1 first:border-t-0"
    >
      <h3 className="flex items-center gap-2 px-2.5 text-xs font-medium [&>svg]:size-3.5">
        <Icon aria-hidden className="shrink-0 text-muted-foreground" />
        <span id={headingId} className="min-w-0 flex-1 truncate">
          {props.tooltip ? (
            <PartDetail label={props.name} detail={props.tooltip} className="min-w-0">
              <span className="truncate">{props.name}</span>
            </PartDetail>
          ) : (
            props.name
          )}
        </span>
        {props.kind === undefined ? null : (
          <span className="shrink-0 font-normal text-muted-foreground">{props.kind}</span>
        )}
      </h3>
      {props.note ? (
        <p className="pr-2.5 pl-8 text-muted-foreground text-xs leading-snug wrap-anywhere">
          {props.note}
        </p>
      ) : null}
      <ul className="pt-0.5">{props.children}</ul>
    </section>
  );
}

/** More names than this would push the sizes out of sight. */
const NAMED_USERS = 3;

const usersText = (gt: ReturnType<typeof useGT>, { usedBy }: CadVariableStudio) => {
  if (usedBy === undefined) return gt`Other Part Studios may use it too.`;
  const [first, ...others] = usedBy.slice(0, NAMED_USERS);
  if (first === undefined) return null;
  const rest = usedBy.length - NAMED_USERS;
  if (rest > 0)
    return gt`Also available in ${{ names: [first, ...others].join(", ") }} and ${{ count: rest }} more`;
  const last = others.pop();
  return last === undefined
    ? gt`Also available in ${{ name: first }}`
    : gt`Also available in ${{ names: [first, ...others].join(", ") }} and ${{ name: last }}`;
};

const isOfOtherDocument = (
  { variableStudioReference: studio }: OnshapeVariableTable,
  documentId: string | undefined,
) =>
  typeof studio === "object" &&
  studio !== null &&
  "referenceDocumentId" in studio &&
  Boolean(studio.referenceDocumentId) &&
  studio.referenceDocumentId !== documentId;

function Variables(props: CardProps) {
  const { draft } = props;
  const gt = useGT();
  const [all, setAll] = useState(false);
  const [search, setSearch] = useState("");
  // Its own table can also list variables that no feature here defines.
  const own = variablesOf({
    ...draft,
    variableTables: draft.variableTables.filter((table) => !table.variableStudioReference),
  });
  const isSuppressed = new Set(
    draft.workingFeatures.flatMap((one) => (one.suppressed === true ? one.featureId : [])),
  );
  const ownNames = new Set(
    own.flatMap(({ name, featureId }) =>
      featureId !== null && isSuppressed.has(featureId) ? [] : name,
    ),
  );
  const isEditable = new Set(draft.variableStudios.map(({ elementId }) => elementId));
  /** The ones that can only be changed where they are. */
  const fixed = draft.variableTables.filter((table) => {
    const elementId = changeableStudioOf(table);
    return table.variableStudioReference && (elementId === null || !isEditable.has(elementId));
  });
  const features = new Map(draft.workingFeatures.map((feature) => [feature.featureId, feature]));
  if (own.length + fixed.length + draft.variableStudios.length === 0) {
    return (
      <p className="px-2.5 py-3 text-muted-foreground text-xs">
        <T>This Part Studio has no variables.</T>
      </p>
    );
  }
  const overridden = (name: string, mayChange = false) =>
    ownNames.has(name) ? (
      <span className="text-2xs text-muted-foreground leading-snug">
        <T>This part sets its own.</T>
      </span>
    ) : mayChange ? (
      <span className="text-2xs text-muted-foreground leading-snug">
        <T>May change with your new sizes.</T>
      </span>
    ) : null;
  const query = search.trim().toLowerCase();
  const changed: ReactNode[] = [];
  const used: ReactNode[] = [];
  const short = props.isInColumn && !all;
  const total =
    own.length +
    [...fixed, ...draft.variableStudios].reduce((sum, { variables }) => sum + variables.length, 0);
  const row = (
    key: string,
    name: string,
    detail: unknown,
    edited: boolean,
    reads: boolean,
    field: () => ReactNode,
    note?: ReactNode,
  ) => {
    const description = props.isInColumn
      ? typeof detail === "string"
        ? detail.trim()
        : ""
      : undefined;
    // Send can clear Changed before the new body tells us which sizes it uses.
    const hidden = !edited && (!reads || used.length >= MOST_PART_SIZES);
    if (
      short
        ? hidden && !props.isTyping(key)
        : !`#${name} ${description ?? ""}`.toLowerCase().includes(query)
    )
      return [];
    const item = (
      <VariableRow key={key} name={name} description={description} note={note}>
        {field()}
      </VariableRow>
    );
    if (!short) return [item];
    (edited || hidden ? changed : used).push(item);
    return [];
  };
  const shared = draft.variableStudios.map((studio) => {
    const sizes = sharedSizes(draft, studio);
    // A Part Studio may import only a subset of a table. Formulas inside the table resolve there.
    const imported = draft.variableTables.filter((t) => changeableStudioOf(t) === studio.elementId);
    const reads = new Set(
      imported.flatMap((t) =>
        t.variables.flatMap((v) => (props.used?.shared.has(v.name) ? v.name : [])),
      ),
    );
    for (const { name, size } of sizes.toReversed()) {
      if (reads.has(name)) for (const dep of usedVariables(size.expression)) reads.add(dep);
    }
    const rows = sizes.flatMap((r) =>
      row(
        `${studio.elementId} ${r.name}`,
        r.name,
        r.description,
        r.size.expression !== r.was,
        reads.has(r.name),
        () => props.renderShared(studio, r),
        overridden(r.name),
      ),
    );
    const users = usersText(gt, studio);
    return rows.length || !props.isInColumn ? (
      <VariableGroup
        key={studio.elementId}
        icon={TablePropertiesIcon}
        kind={gt`Variable Studio`}
        name={studio.name}
        note={props.isInColumn ? null : users}
        tooltip={props.isInColumn ? users : null}
      >
        {rows}
      </VariableGroup>
    ) : null;
  });
  const ownRows = own.flatMap(({ name, featureId, size, expression }) => {
    const feature = featureId === null ? undefined : features.get(featureId);
    const before = draft.baseFeatures.find((f) => f.featureId === featureId);
    const description =
      (feature && inputsOf(feature).get("description")) ||
      draft.variableTables
        .find((t) => !t.variableStudioReference)
        ?.variables.find((v) => v.name === name)?.description;
    return row(
      featureId ?? name,
      name,
      description,
      size !== null && (!before || sizesOf(before).sizes[0]?.expression !== expression),
      (featureId ? props.used?.local.has(featureId) : props.used?.shared.has(name)) ?? false,
      () =>
        feature && size ? props.renderSize(feature, size) : <PlainValue expression={expression} />,
    );
  });
  const locked = fixed.map((table, index) => {
    const uncertain = uncertainNames(draft, table);
    const documentId = draft.manifest?.source.documentId;
    const tab = documentId === undefined ? null : studioInDocument(table, documentId);
    const name = tab === null ? undefined : draft.manifest?.fixedStudioNames?.[tab];
    const rows = table.variables.flatMap((v) =>
      row(
        `fixed ${index} ${v.name}`,
        v.name,
        v.description,
        false,
        props.used?.shared.has(v.name) ?? false,
        () => <PlainValue expression={expressionOf(v) ?? "–"} />,
        overridden(v.name, uncertain.has(v.name)),
      ),
    );
    return rows.length || !props.isInColumn ? (
      <VariableGroup
        // oxlint-disable-next-line react/no-array-index-key -- Onshape does not name them, and nothing in them has state
        key={index}
        icon={LockIcon}
        kind={
          isOfOtherDocument(table, documentId)
            ? gt`Other document`
            : name === undefined
              ? undefined
              : gt`Variable Studio`
        }
        name={name ?? gt`Variable Studio`}
        note={gt`These can only be changed in Onshape.`}
      >
        {rows}
      </VariableGroup>
    ) : null;
  });
  if (short) {
    // Keep the same keyed fields mounted when a size moves between the two groups.
    const heading = (key: string, title: string, Icon: typeof BoxIcon) => (
      <li
        key={key}
        role="presentation"
        className="border-t border-border/60 px-2.5 pt-1.5 pb-0.5 first:border-t-0"
      >
        <h3 className="flex items-center gap-2 text-xs font-medium">
          <Icon aria-hidden className="size-3.5 text-muted-foreground" />
          {title}
        </h3>
      </li>
    );
    return (
      <>
        <ul className="pb-1">
          {[
            ...(changed.length
              ? [heading("changed-heading", gt`Changed`, VariableIcon), ...changed]
              : []),
            ...(used.length
              ? [heading("used-heading", gt`Used by this part`, BoxIcon), ...used]
              : []),
          ]}
        </ul>
        <button
          type="button"
          className="flex w-full items-center gap-1 border-t px-2.5 py-2 hover:bg-accent"
          onClick={() => setAll(true)}
        >
          <T>All sizes</T>
          <span className="ml-auto text-muted-foreground">{total}</span>
          <ChevronRightIcon className="size-3.5" />
        </button>
      </>
    );
  }
  return (
    <>
      {all ? (
        <div className="sticky top-0 z-10 flex items-center gap-1.5 border-b bg-card p-1.5">
          <IconButton
            icon={ChevronLeftIcon}
            label={gt`Sizes`}
            onClick={() => {
              setAll(false);
              setSearch("");
            }}
          />
          <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
          <input
            type="search"
            aria-label={gt`Search`}
            placeholder={gt`Search`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                if (!search) {
                  e.preventDefault();
                  props.onClose();
                }
              }
            }}
            className="min-w-0 flex-1 bg-transparent outline-none"
          />
        </div>
      ) : null}
      {!ownRows.length && !shared.some(Boolean) && !locked.some(Boolean) ? (
        <p className="p-2.5 text-muted-foreground">
          <T>No matching sizes</T>
        </p>
      ) : null}
      {shared}
      {ownRows.length === 0 ? null : draft.variableStudios.length + fixed.length === 0 ? (
        <ul className="py-1">{ownRows}</ul>
      ) : (
        <VariableGroup icon={BoxIcon} name={gt`This part`}>
          {ownRows}
        </VariableGroup>
      )}
      {locked}
    </>
  );
}

function Versions(props: CardProps) {
  const { history, versions, readVersion } = props;
  const gt = useGT();
  const authors = {
    user: gt`You`,
    agent: gt`Agent`,
    files: gt`File edit`,
  } satisfies Record<CadDraftVersionSummary["author"], string>;
  return (
    <ol className="py-1">
      {history.map((version, index) => {
        const before = history[index + 1];
        // Old versions are dropped from just above the synced one, whoever made them.
        const isTrimmed = before !== undefined && version.revision - before.revision > 1;
        return (
          <li
            key={version.revision}
            className={cn(
              "group flex min-h-9 items-center gap-2 px-2.5 text-xs",
              index === 0 && "bg-accent",
            )}
          >
            {before === undefined ? (
              <RefreshCwIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="truncate">
                {before === undefined ? (
                  <T>Synced from Onshape</T>
                ) : isTrimmed ? (
                  <T>Earlier edits</T>
                ) : (
                  <Suspense fallback={<T>Loading</T>}>
                    <CadStepName
                      compact
                      fallback={<T>Change could not be loaded</T>}
                      step={versions.step(
                        before.revision,
                        version.revision,
                        readVersion,
                        props.draft.variableStudios,
                      )}
                    />
                  </Suspense>
                )}
              </div>
              <div className="truncate text-2xs text-muted-foreground">
                {before === undefined || isTrimmed ? null : `${authors[version.author]} · `}
                <RelativeTime timestamp={version.savedAt} />
              </div>
            </div>
            {index === 0 ? (
              <span className="text-muted-foreground">
                <T>Now</T>
              </span>
            ) : (
              <Button
                disabled={props.readOnly}
                onClick={() => props.onRestore(version.revision)}
                size="xs"
                variant="outline"
              >
                <T>Restore</T>
              </Button>
            )}
          </li>
        );
      })}
    </ol>
  );
}
