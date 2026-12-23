import { useMessages, useGT } from "gt-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";

import type { EditProblem } from "./cadEditing";
import { type FeatureSize, numberLength, SIZE_LABELS, typedExpression } from "./cadFeatures";

/** Short marks for sizes that drawings mark the same way everywhere. */
const SYMBOLS: Readonly<Record<string, string>> = { diameter: "⌀", radius: "R" };

/**
 * One size, ready to type. Enter or leaving the field saves, Escape puts the old value back. What the
 * user typed stays until it is saved.
 */
export function CadSizeField(props: {
  readonly featureName: string;
  readonly size: FeatureSize;
  /** The size as last synced, when the draft changes it. */
  readonly was: string | null;
  readonly readOnly: boolean;
  readonly autoFocus?: boolean;
  readonly unknownVariable: (expression: string) => string | null;
  readonly onSave: (expression: string) => Promise<EditProblem>;
  /** The field closed with text that was not saved, so its own message is gone. */
  readonly onLost: (problem: string) => void;
}) {
  const { size, was } = props;
  const gt = useGT();
  const m = useMessages();
  const messageId = useId();
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  /** `seen` is the saved value the user was looking at when they started typing. */
  const [typed, setTyped] = useState<{ text: string; seen: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const label = size.label === null ? size.parameterId : m(SIZE_LABELS[size.label]);
  const missing = typed === null ? null : props.unknownVariable(typed.text);
  const message =
    problem ??
    (missing === null ? null : gt`#${{ name: missing }} is not defined above this feature.`);

  const lose = (reason: string) =>
    props.onLost(gt`${{ size: `${props.featureName} ${label}` }} was not saved. ${{ reason }}`);
  const close = useEffectEvent(() => {
    if (problem !== null) lose(problem);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a click on the model closes the field, and only unmounting tells it so
  useEffect(() => () => close(), []);

  const save = async () => {
    if (typed === null || saving.current) return;
    if (typed.text.trim() === typed.seen.trim()) {
      setTyped(null);
      setProblem(null);
      return;
    }
    const next = typedExpression(typed.text, size);
    if ("problem" in next) {
      setProblem(
        next.problem === "empty"
          ? gt`Type a size, or press Escape to keep the old one.`
          : gt`Add a unit, such as 6 mm or 0.25 in.`,
      );
      return;
    }
    if (typed.seen !== size.expression) {
      setTyped({ ...typed, seen: size.expression });
      setProblem(
        gt`This changed to ${{ value: size.expression }} while you were typing. Press Enter to replace it.`,
      );
      return;
    }
    saving.current = true;
    const failure = await props.onSave(next.expression);
    saving.current = false;
    if (failure !== null && input.current === null) return lose(failure);
    setProblem(failure);
    // Anything typed during the save is newer, and starts from the value just saved.
    if (failure === null) {
      setTyped((now) =>
        now === null || now.text === typed.text ? null : { ...now, seen: next.expression },
      );
    }
  };

  return (
    <div className="flex flex-col items-start gap-1">
      <label
        className={cn(
          "inline-flex h-5.5 max-w-full items-center gap-1.25 rounded-md border border-foreground/18 bg-card px-1.75 text-foreground text-xs tabular-nums",
          "has-focus:border-primary has-focus:ring-2 has-focus:ring-inset has-focus:ring-primary/35",
          problem !== null && "border-destructive has-focus:border-destructive",
        )}
      >
        {/* A variable's name is already beside its value. */}
        {size.label === "value" ? null : (
          <span className="text-muted-foreground">
            {(size.label !== null && SYMBOLS[size.label]) || label}
          </span>
        )}
        {was === null || was === size.expression ? null : (
          <s className="text-muted-foreground">
            <span className="sr-only">{gt`Before:`} </span>
            {was}
          </s>
        )}
        {props.readOnly ? (
          <span className="truncate">{size.expression}</span>
        ) : (
          <input
            aria-describedby={message === null ? undefined : messageId}
            aria-invalid={problem !== null}
            aria-label={`${props.featureName} ${label}`}
            autoComplete="off"
            autoFocus={props.autoFocus ?? false}
            data-saved={typed === null ? "" : undefined}
            className="field-sizing-content min-w-6 max-w-56 bg-transparent outline-none selection:bg-primary selection:text-primary-foreground"
            onBlur={() => void save()}
            onChange={(event) => {
              setTyped({ text: event.target.value, seen: typed?.seen ?? size.expression });
              setProblem(null);
            }}
            onFocus={(event) => {
              // Typing replaces the number and keeps its unit.
              if (typed === null)
                event.target.setSelectionRange(0, numberLength(event.target.value));
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") void save();
              else if (event.key === "Escape" && typed !== null) {
                event.stopPropagation();
                setTyped(null);
                setProblem(null);
              }
            }}
            ref={input}
            spellCheck={false}
            value={typed?.text ?? size.expression}
          />
        )}
      </label>
      {message === null ? null : (
        <span
          className={cn(
            "max-w-56 rounded-md bg-card px-1.75 py-1 leading-snug",
            problem === null ? "text-warning-foreground" : "text-destructive-foreground",
          )}
          id={messageId}
          role={problem === null ? "status" : "alert"}
        >
          {message}
        </span>
      )}
    </div>
  );
}
