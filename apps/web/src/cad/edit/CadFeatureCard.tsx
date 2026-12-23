import type {
  CadDraft,
  CadDraftVersionSummary,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import {
  BoxIcon,
  CircleIcon,
  DiamondIcon,
  EyeIcon,
  EyeOffIcon,
  type LucideIcon,
  PencilIcon,
  RefreshCwIcon,
  Repeat2Icon,
  SquareRoundCornerIcon,
  Trash2Icon,
  TriangleAlertIcon,
  VariableIcon,
  XIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, Suspense, useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import type { ReadVersion, VersionCache } from "./cadEditing";
import { type FeatureSize, sizesOf, variablesOf } from "./cadFeatures";
import { CadStepName } from "./CadStepName";
import { SIZE_SYMBOLS } from "./CadSizeField";

const TABS = [
  { id: "features", label: msg("Features") },
  { id: "variables", label: msg("Variables") },
  { id: "versions", label: msg("Versions") },
] as const;
type Tab = (typeof TABS)[number]["id"];

const FEATURE_ICONS: Readonly<Record<string, LucideIcon>> = {
  newSketch: PencilIcon,
  extrude: BoxIcon,
  hole: CircleIcon,
  fillet: SquareRoundCornerIcon,
  chamfer: DiamondIcon,
  linearPattern: Repeat2Icon,
  circularPattern: Repeat2Icon,
  assignVariable: VariableIcon,
};

/** A button with only an icon, named by its tooltip. */
export function IconButton(props: {
  readonly label: string;
  readonly icon: LucideIcon;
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
      <TooltipPopup>{props.label}</TooltipPopup>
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
  const { name } = feature;
  return (
    <>
      <IconButton
        disabled={readOnly}
        icon={feature.suppressed === true ? EyeOffIcon : EyeIcon}
        label={feature.suppressed === true ? gt`Unsuppress ${{ name }}` : gt`Suppress ${{ name }}`}
        onClick={() => props.onSuppress(feature)}
      />
      <IconButton
        disabled={readOnly}
        icon={Trash2Icon}
        label={gt`Delete ${{ name }}`}
        onClick={() => props.onDelete(feature)}
      />
    </>
  );
}

interface CardProps {
  readonly draft: CadDraft;
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
  readonly versions: VersionCache;
  /** The features of the model on screen. */
  readonly modelFeatures: ReadonlyArray<OnshapeFeature>;
  readonly readVersion: ReadVersion;
  readonly readOnly: boolean;
  readonly selectedId: string | null;
  /** Features the last Apply found something wrong with. */
  readonly problemIds: ReadonlySet<string>;
  /** The selected feature opens in the list. It stays closed while its sizes are on the model. */
  readonly expanded: boolean;
  readonly onSelect: (featureId: OnshapeFeatureId | null) => void;
  readonly onRestore: (revision: number) => void;
  readonly onClose: () => void;
  readonly renderSize: (feature: OnshapeFeature, size: FeatureSize) => ReactNode;
  readonly renderDetails: (feature: OnshapeFeature) => ReactNode;
}

export function CadFeatureCard(props: CardProps) {
  const gt = useGT();
  const m = useMessages();
  const [tab, setTab] = useState<Tab>("features");
  return (
    <section
      aria-label={gt`Features and variables`}
      className="pointer-events-auto absolute top-2.5 left-2.5 flex max-h-[calc(100%-7rem)] w-74 @max-2xl:top-12 @max-2xl:z-10 @max-2xl:max-h-[calc(100%-9.5rem)] max-w-[calc(100%-1.25rem)] flex-col overflow-hidden rounded-xl border bg-card/92 shadow-xl"
    >
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        <ToggleGroup
          aria-label={gt`Show`}
          onValueChange={([next]) => {
            if (next === undefined) return;
            props.versions.retryFailed();
            setTab(next as Tab);
          }}
          value={[tab]}
        >
          {TABS.map(({ id, label }) => (
            <Toggle key={id} value={id}>
              {m(label)}
            </Toggle>
          ))}
        </ToggleGroup>
        <span className="flex-1" />
        <IconButton icon={XIcon} label={gt`Close`} onClick={props.onClose} />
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
  const base = new Map(props.draft.baseFeatures.map((feature) => [feature.featureId, feature]));
  return (
    <ul>
      {props.draft.workingFeatures.map((feature) => {
        const selected = feature.featureId === props.selectedId;
        const Icon = FEATURE_ICONS[feature.featureType] ?? BoxIcon;
        const [size] = sizesOf(feature).sizes;
        const before = base.get(feature.featureId);
        const added = before === undefined;
        const resized =
          before !== undefined &&
          size !== undefined &&
          sizesOf(before).sizes.find(({ key }) => key === size.key)?.expression !== size.expression;
        const suppressed = feature.suppressed === true;
        return (
          <li key={feature.featureId}>
            <button
              aria-expanded={selected && props.expanded}
              data-feature={feature.featureId}
              className={cn(
                "flex min-h-7 w-full items-center gap-2 px-2.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                selected && "bg-primary/18 hover:bg-primary/18",
                suppressed && "text-muted-foreground line-through",
              )}
              onClick={() => props.onSelect(selected && props.expanded ? null : feature.featureId)}
              type="button"
            >
              <Icon
                className={cn(
                  "size-3.5 shrink-0",
                  added || resized ? "text-info" : "text-muted-foreground",
                )}
              />
              <span className="min-w-0 flex-1 truncate">{feature.name}</span>
              {props.problemIds.has(feature.featureId) ? (
                <>
                  <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive-foreground" />
                  <span className="sr-only">
                    <T>Has a problem</T>
                  </span>
                </>
              ) : null}
              {suppressed ? <EyeOffIcon className="size-3 shrink-0" /> : null}
              {size === undefined || feature.featureType === "newSketch" ? null : (
                <span
                  className={cn(
                    "max-w-28 shrink-0 truncate tabular-nums",
                    added || resized ? "text-info" : "text-muted-foreground",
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

function Variables(props: CardProps) {
  const variables = variablesOf(props.draft);
  const features = new Map(
    props.draft.workingFeatures.map((feature) => [feature.featureId, feature]),
  );
  const synced = new Map(
    variablesOf({ ...props.draft, workingFeatures: props.modelFeatures }).map((variable) => [
      variable.featureId,
      variable.expression,
    ]),
  );
  const isChanged = variables.some(
    ({ featureId, expression }) => featureId !== null && synced.get(featureId) !== expression,
  );
  if (variables.length === 0) {
    return (
      <p className="px-2.5 py-3 text-muted-foreground text-xs">
        <T>This Part Studio has no variables.</T>
      </p>
    );
  }
  return (
    <>
      <ul className="py-1">
        {variables.map((variable) => {
          const feature =
            variable.featureId === null ? undefined : features.get(variable.featureId);
          return (
            <li
              key={variable.featureId ?? variable.name}
              className="flex min-h-7 items-center gap-2 px-2.5 py-0.5 text-xs"
            >
              <VariableIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-mono text-2xs">#{variable.name}</span>
              {feature === undefined || variable.size === null ? (
                <span className="max-w-32 truncate text-muted-foreground tabular-nums">
                  {variable.expression}
                </span>
              ) : (
                props.renderSize(feature, variable.size)
              )}
            </li>
          );
        })}
      </ul>
      {isChanged ? (
        <p className="px-2.5 pb-2 text-muted-foreground text-xs leading-snug">
          <T>The model still shows the old shape. It updates after Apply.</T>
        </p>
      ) : null}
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
                      fallback={<T>Change could not be loaded</T>}
                      step={versions.step(before.revision, version.revision, readVersion)}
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
