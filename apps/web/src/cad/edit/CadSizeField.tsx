import { useMessages, useGT } from "gt-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";

import type { EditProblem } from "./cadEditing";
import { type FeatureSize, isReadable, SIZE_LABELS, typedExpression } from "./cadFeatures";

/** What to ask before saving sizes that do not read as such, null when there are none. */
export const doubtAbout = (
  gt: ReturnType<typeof useGT>,
  doubtful: ReadonlyArray<string>,
): string | null =>
  doubtful.length === 0
    ? null
    : gt`Onshape may not understand ${{ value: doubtful.join(", ") }}. Press Enter to save it anyway.`;

/** Short marks for sizes that drawings mark the same way everywhere. */
export const SIZE_SYMBOLS: Readonly<Record<string, string>> = { diameter: "⌀", radius: "R" };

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
  readonly unknownVariable: (expression: string) => string | null;
  /** It is a size in a Variable Studio, and not in a feature. */
  readonly isShared?: boolean;
  /** The draft that supplied this row, which can be older than the drawing. */
  readonly rowRevision?: number;
  /** A standalone studio can show this revision before the size rows arrive. */
  readonly newestRevision?: number | undefined;
  /** `expected` is the value the user was replacing, so a change by anyone else is not overwritten. */
  readonly onSave: (
    expression: string,
    expected: string,
    onCommitted: (revision: number) => void,
  ) => Promise<EditProblem>;
  /** What the field holds now, null while it is empty, unfinished or as saved. */
  readonly onSizeChange: (expression: string | null) => void;
  /** The field closed with text that was not saved, so its own message is gone. */
  readonly onLost: (problem: string) => void;
  /** The user started typing. Call what it returns once the text is saved or gone. */
  readonly onTyping: (isSaving: () => boolean) => () => void;
}) {
  const { was } = props;
  const gt = useGT();
  const m = useMessages();
  const messageId = useId();
  const input = useRef<HTMLInputElement>(null);
  /** The newest value on its way to the draft. A later one can follow before it arrives. */
  const queued = useRef<{ readonly expression: string; text: string } | null>(null);
  // A successful save can finish between blur and click, before React closes the field.
  const savedText = useRef<string | null>(null);
  /** Set while the field warns that the size changed. Only Enter may then replace it. */
  const warned = useRef(false);
  /** The text the field is asking about. Only Enter may then save it. */
  const doubted = useRef<string | null>(null);
  /** `seen` is the saved value the user was looking at when they started typing. */
  const [typed, setTyped] = useState<{ text: string; seen: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [committed, setCommitted] = useState<{
    typed: NonNullable<typeof typed>;
    revision: number;
    expression: string;
  }>();
  // The writer can finish waiting before the rows arrive. Use the accepted
  // expression for display, units and the next save until the rows catch up.
  const size =
    committed && props.rowRevision !== undefined && props.rowRevision < committed.revision
      ? { ...props.size, expression: committed.expression }
      : props.size;

  const read = typed === null ? null : typedExpression(typed.text, size);
  const holds =
    read && "expression" in read && isReadable(read.expression) ? read.expression : null;
  const tell = useEffectEvent((next: string | null) => props.onSizeChange(next));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the model shows what is typed, and forgets it when the field closes
  useEffect(() => {
    if (holds === null) return;
    tell(holds);
    return () => tell(null);
  }, [holds]);

  const label = size.label === null ? size.parameterId : m(SIZE_LABELS[size.label]);
  const missing = typed === null ? null : props.unknownVariable(typed.text);
  const message =
    problem ??
    (missing === null
      ? null
      : props.isShared
        ? gt`#${{ name: missing }} is not defined higher up in this Variable Studio.`
        : gt`#${{ name: missing }} is not defined above this feature.`);

  /** The size that the text replaces: one on its way to the draft is newer than the one on screen. */
  const replaced = () => ({ ...size, expression: queued.current?.expression ?? size.expression });
  const lose = (reason: string) =>
    props.onLost(gt`${{ size: `${props.featureName} ${label}` }} was not saved. ${{ reason }}`);
  const close = useEffectEvent(() => {
    if (doubted.current !== null) lose(gt`The field closed before you pressed Enter.`);
    else if (problem !== null) lose(problem);
    else if (
      typed !== null &&
      (queued.current !== null || typed.text.trim() !== typed.seen.trim())
    ) {
      const next = typedExpression(typed.text, replaced());
      // A value on its way to the draft reports for itself.
      const isQueued = "expression" in next && queued.current?.expression === next.expression;
      if (!isQueued) lose(gt`The field closed before you pressed Enter.`);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a click on the model closes the field, and only unmounting tells it so
  useEffect(() => () => close(), []);
  const startTyping = useEffectEvent(() =>
    props.onTyping(() => (queued.current?.text ?? savedText.current) === input.current?.value),
  );
  // Only the exact text accepted by the server can release the model early.
  // Further typing, even in this same field, needs its own hold.
  const isTyping =
    typed !== null &&
    (committed?.typed !== typed ||
      props.newestRevision === undefined ||
      props.newestRevision < committed.revision);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the model for as long as the text is not saved, also if the field goes away
  useEffect(() => (isTyping ? startTyping() : undefined), [isTyping]);

  const save = async (by: "enter" | "blur") => {
    if (typed === null || (warned.current && by === "blur")) return;
    if (queued.current === null && typed.text.trim() === typed.seen.trim()) {
      setTyped(null);
      setProblem(null);
      return;
    }
    const next = typedExpression(typed.text, replaced());
    if ("problem" in next) {
      setProblem(
        next.problem === "empty"
          ? gt`Type a size, or press Escape to keep the old one.`
          : next.problem === "comma"
            ? gt`Write this number without a comma, such as 1500 or 1.5.`
            : gt`Add a unit, such as 6 mm or 0.25 in.`,
      );
      return;
    }
    const { expression } = next;
    // Enter and leaving the field both save.
    if (queued.current?.expression === expression) {
      // For example, blur after replacing “0.3” with “0.3 in” while Enter is saving it.
      queued.current.text = typed.text;
      return;
    }
    const doubt = doubtAbout(gt, isReadable(expression) ? [] : [expression]);
    if (doubt !== null && (by === "blur" || doubted.current !== expression)) {
      doubted.current = expression;
      setProblem(doubt);
      return;
    }
    if (queued.current === null && typed.seen !== size.expression) {
      warned.current = true;
      setTyped({ ...typed, seen: size.expression });
      setProblem(
        gt`This changed to ${{ value: size.expression }} while you were typing. Press Enter to replace it.`,
      );
      return;
    }
    warned.current = false;
    doubted.current = null;
    setProblem(null);
    const expected = queued.current?.expression ?? size.expression;
    const mine = { expression, text: typed.text };
    queued.current = mine;
    const failure = await props.onSave(expression, expected, (revision) => {
      setCommitted({ typed, revision, expression });
    });
    // A newer value is on its way, and reports for both.
    if (queued.current !== mine) return;
    queued.current = null;
    savedText.current = failure === null ? mine.text : null;
    if (failure !== null && input.current === null) return lose(failure);
    // What the field says about text typed since stays, unless there is something worse to say.
    if (failure !== null || input.current?.value === mine.text) {
      doubted.current = null;
      setProblem(failure);
    }
    // Anything typed since is newer, and starts from the value just saved.
    if (failure === null) {
      setTyped((now) =>
        now === null || now.text === mine.text ? null : { ...now, seen: expression },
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
            {(size.label !== null && SIZE_SYMBOLS[size.label]) || label}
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
            data-saved={typed === null ? "" : undefined}
            className="field-sizing-content min-w-6 max-w-56 bg-transparent outline-none selection:bg-primary selection:text-primary-foreground"
            onBlur={() => void save("blur")}
            onChange={(event) => {
              savedText.current = null;
              warned.current = false;
              doubted.current = null;
              setTyped({ text: event.target.value, seen: typed?.seen ?? size.expression });
              setProblem(null);
            }}
            onFocus={(event) => {
              // All of it, so that nothing old is left behind what is typed. A bare number gets its unit back.
              if (typed === null) event.target.select();
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                // Holding Enter must not answer the warning it just raised.
                if (!event.repeat) void save("enter");
              } else if (event.key === "Escape" && typed !== null) {
                event.stopPropagation();
                warned.current = false;
                doubted.current = null;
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
