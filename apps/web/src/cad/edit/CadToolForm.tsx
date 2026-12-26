import { CheckIcon, XIcon } from "lucide-react";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

import { IconButton } from "./CadFeatureCard";
import { SIZE_LABELS } from "./cadFeatures";
import { SIZE_SYMBOLS } from "./CadSizeField";
import {
  type FeatureTool,
  type FeatureToolKind,
  moveHole,
  SIZE_NAMES,
  positionText,
  type ToolProblem,
  unitOf,
} from "./featureTools";

export const TOOL_NAMES = {
  hole: msg("Add hole"),
  extrude: msg("Extrude a face"),
  fillet: msg("Add fillet"),
  chamfer: msg("Add chamfer"),
} satisfies Record<FeatureToolKind, unknown>;

/** What to click first, shown until something is picked. */
export const TOOL_PROMPTS = {
  hole: msg("Click a flat face where the hole goes."),
  extrude: msg("Click a flat face to extrude."),
  fillet: msg("Click the edges or faces to round."),
  chamfer: msg("Click the edges or faces to chamfer."),
} satisfies Record<FeatureToolKind, unknown>;

export const TOOL_PROBLEMS = {
  "pick-edge": msg("Pick an edge or a face first."),
  "edge-without-name": msg("Onshape did not name this edge. Pick a face beside it."),
  "pick-flat-face": msg("Pick a flat face."),
  "slanted-face": msg("Holes only go on level or upright faces for now. This one is slanted."),
  size: msg("Type a size."),
  "size-unit": msg("Add a unit to the size, such as 6 mm or 0.25 in."),
  comma: msg("Write this number without a comma, such as 1500 or 1.5."),
  position: msg("Type the position as a plain length, such as 12 mm."),
  "face-in-use": msg("Another new feature already uses this face. Send that one first."),
  "unnamed-face": msg(
    "This face cannot be used yet. On a shape from this computer, pick the flat start or end of the extrude that the part began with.",
  ),
  "unnamed-face-but-main": msg(
    "This face cannot be used yet on a shape from this computer. Pick the flat start or end of the extrude that the part began with. If the face is on Main too, choose Main, click it there, and pick the tool again.",
  ),
  "draft-moved": msg(
    "The draft has changed since. Close this and pick the face again on the new shape.",
  ),
  "variable-below": msg("This variable is defined further down. Send it first."),
  depth: msg("Type a depth, or drill through."),
  "depth-unit": msg("Add a unit to the depth, such as 6 mm or 0.25 in."),
} satisfies Record<ToolProblem, unknown>;

/** What to ask before saving a feature that this computer cannot build then, though it could have. */
export const PREVIEW_DOUBTS = {
  "not-built": msg(
    "This computer has not built the newest draft yet, so this will not be in the preview. Wait a moment, or press Enter to add it anyway.",
  ),
  "on-main": msg(
    "On Main, this will not be in the preview. Choose Now to add it there, or press Enter to add it here anyway.",
  ),
};

function ToolField(props: {
  readonly label: string;
  /** Shown instead of the label where space is short. */
  readonly mark?: string | undefined;
  readonly value: string;
  readonly invalid?: boolean;
  /** Its value is being saved. Unlike a disabled field, it keeps focus. */
  readonly readOnly: boolean;
  readonly onChange: (text: string) => void;
}) {
  return (
    <label className="inline-flex h-5.5 items-center gap-1.25 rounded-md border border-foreground/18 bg-card px-1.75 tabular-nums has-focus:border-primary has-focus:ring-2 has-focus:ring-inset has-focus:ring-primary/35">
      <span className="whitespace-nowrap text-muted-foreground">{props.mark ?? props.label}</span>
      <input
        aria-invalid={props.invalid ?? false}
        aria-label={props.label}
        autoComplete="off"
        className="field-sizing-content min-w-8 max-w-40 bg-transparent outline-none selection:bg-primary selection:text-primary-foreground"
        onChange={(event) => props.onChange(event.target.value)}
        onFocus={(event) => event.target.select()}
        readOnly={props.readOnly}
        spellCheck={false}
        value={props.value}
      />
    </label>
  );
}

/** Shows what is typed until the field is left, then the position the hole has. */
function PositionField(props: {
  readonly label: string;
  readonly mark: string;
  readonly value: string;
  readonly unread: string | undefined;
  readonly readOnly: boolean;
  readonly onMove: (text: string) => void;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <span onBlur={() => setTyped(null)}>
      <ToolField
        invalid={props.unread !== undefined}
        label={props.label}
        mark={props.mark}
        onChange={(text) => {
          setTyped(text);
          props.onMove(text);
        }}
        readOnly={props.readOnly}
        value={typed ?? props.unread ?? props.value}
      />
    </span>
  );
}

/** The inputs of the feature being added, beside the last thing picked for it. */
export function CadToolForm(props: {
  readonly tool: FeatureTool;
  readonly problem: string | null;
  /** Something to look at that does not stop the user. */
  readonly warning: string | null;
  readonly saving: boolean;
  readonly onChange: (tool: FeatureTool) => void;
  /** Only a new press of Enter can answer a question that the form shows. */
  readonly onAdd: (by: "enter" | "click") => void;
  readonly onCancel: () => void;
}) {
  const { tool, onChange } = props;
  const gt = useGT();
  const m = useMessages();
  const unit = unitOf(tool.size);
  return (
    <form
      aria-label={m(TOOL_NAMES[tool.kind])}
      className="flex max-w-80 flex-col items-start gap-1.5"
      noValidate
      onKeyDown={(event) => {
        const adds = (event.target as HTMLElement).closest("input, button[type=submit]") !== null;
        if (event.key === "Enter" && adds && !event.nativeEvent.isComposing) {
          // Otherwise the browser turns it into a click on the button.
          event.preventDefault();
          if (!event.repeat) props.onAdd("enter");
        }
        if (event.key !== "Escape") return;
        event.stopPropagation();
        props.onCancel();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        props.onAdd("click");
      }}
    >
      <div className="flex max-w-full flex-wrap items-center gap-1 rounded-xl border bg-card/92 p-1 shadow-xl">
        <ToolField
          label={m(SIZE_LABELS[SIZE_NAMES[tool.kind]])}
          mark={SIZE_SYMBOLS[SIZE_NAMES[tool.kind]]}
          onChange={(size) => onChange({ ...tool, size })}
          readOnly={props.saving}
          value={tool.size}
        />
        {tool.kind === "hole" ? (
          <>
            <ToggleGroup
              aria-label={gt`Hole depth`}
              onValueChange={([next]) => {
                if (next !== undefined) onChange({ ...tool, through: next === "through" });
              }}
              value={[tool.through ? "through" : "blind"]}
            >
              <Toggle value="through">
                <T>Through</T>
              </Toggle>
              <Toggle value="blind">
                <T>Blind</T>
              </Toggle>
            </ToggleGroup>
            {tool.through ? null : (
              <ToolField
                label={m(SIZE_LABELS.depth)}
                onChange={(depth) => onChange({ ...tool, depth })}
                readOnly={props.saving}
                value={tool.depth}
              />
            )}
          </>
        ) : null}
        {tool.kind === "extrude" ? (
          <ToggleGroup
            aria-label={gt`Extrude`}
            onValueChange={([next]) => {
              if (next !== undefined) {
                onChange({ ...tool, operation: next === "remove" ? "REMOVE" : "ADD" });
              }
            }}
            value={[tool.operation === "ADD" ? "add" : "remove"]}
          >
            <Toggle value="add">
              <T>Add material</T>
            </Toggle>
            <Toggle value="remove">
              <T>Cut</T>
            </Toggle>
          </ToggleGroup>
        ) : null}
        <Button
          // Not `disabled`, or it would lose the focus, and Enter could not answer a question.
          aria-disabled={props.saving}
          aria-label={m(TOOL_NAMES[tool.kind])}
          size="icon-xs"
          type="submit"
        >
          <CheckIcon />
        </Button>
        <IconButton icon={XIcon} label={gt`Cancel`} onClick={props.onCancel} />
      </div>
      {tool.kind === "hole" && tool.spot !== null ? (
        <div className="flex gap-1">
          {(["x", "y"] as const).map((axis) => (
            <PositionField
              key={axis}
              label={axis === "x" ? gt`Across, from the origin` : gt`Up, from the origin`}
              mark={axis === "x" ? gt`Across` : gt`Up`}
              onMove={(text) => onChange(moveHole(tool, axis, text, unit))}
              readOnly={props.saving}
              unread={tool.unread[axis]}
              value={positionText(tool.spot![axis], unit)}
            />
          ))}
        </div>
      ) : null}
      {tool.kind === "fillet" || tool.kind === "chamfer" ? (
        <p className="rounded-md bg-card/92 px-1.75 py-1 text-muted-foreground leading-snug">
          {gt`${plural(
            { count: tool.picks.length },
            {
              one: part`${{ count: tool.picks.length }} picked.`,
              other: part`${{ count: tool.picks.length }} picked.`,
            },
          )}`}{" "}
          <T>It also follows edges that continue smoothly.</T>
        </p>
      ) : null}
      {props.warning === null || props.problem !== null ? null : (
        <p
          className="rounded-md bg-card px-1.75 py-1 text-warning-foreground leading-snug"
          role="status"
        >
          {props.warning}
        </p>
      )}
      {props.problem === null ? null : (
        <p
          className="rounded-md bg-card px-1.75 py-1 text-destructive-foreground leading-snug"
          role="alert"
        >
          {props.problem}
        </p>
      )}
    </form>
  );
}
