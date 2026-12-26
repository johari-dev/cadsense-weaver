import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CadMilestone, CadMilestoneId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { moveAlong } from "../moveAlong";
import { cadEnvironment } from "./cadEnvironment";
import { cadFailureText } from "./cadErrorText";
import { CadHoldToSee } from "./CadHoldToSee";
import type { LookedAtMilestone } from "./CadMilestones";

/** One camera, one live draft. Only Use changes the draft. */
export function CadOptions(props: {
  readonly threadRef: ScopedThreadRef;
  readonly items: ReadonlyArray<CadMilestone>;
  readonly lookingAt: LookedAtMilestone | null;
  readonly revision: number;
  readonly onLookAt: (id: CadMilestoneId | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const choose = useAtomCommand(cadEnvironment.restoreMilestone, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const {
    lookingAt,
    revision,
    threadRef: { threadId, environmentId },
  } = props;
  const active = lookingAt?.milestone;
  const selected = active?.option;
  const beforeSync = props.items[0]?.option?.beforeSync;
  const ready =
    lookingAt?.isShown &&
    lookingAt.isOnScreen &&
    !lookingAt.hold?.isHeld &&
    lookingAt.result?.modelId &&
    !lookingAt.result.stop;
  const applyChoice = async () => {
    if (!active || !ready || busy || !active.canRestore || selected?.isCurrent) return;
    setBusy(true);
    const result = await choose({
      environmentId,
      input: { threadId, revision, milestoneId: active.milestoneId },
    });
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandOutcomeUnknown(result)) return props.onClose();
    setError(squashAtomCommandFailure(result));
  };
  return (
    <section className="flex flex-col gap-2 p-1" aria-label={gt`Design options`}>
      <div className="flex items-center gap-1">
        <div
          className="grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(min(6rem,100%),1fr))] gap-1"
          role="group"
          aria-label={gt`Preview options`}
          onKeyDown={(event) => {
            moveAlong(event);
            if (event.defaultPrevented) {
              const next = event.currentTarget.ownerDocument.activeElement;
              if (next instanceof HTMLButtonElement && event.currentTarget.contains(next))
                next.click();
            }
          }}
        >
          {props.items.map(
            ({ name, option, milestoneId }) =>
              option && (
                <button
                  type="button"
                  key={milestoneId}
                  aria-pressed={active?.milestoneId === milestoneId}
                  aria-label={gt`Preview ${{ letter: option.letter }} · ${{ name: name ?? "" }}`}
                  className="flex min-w-0 cursor-pointer flex-col items-center gap-0.5 rounded-md px-2 py-1.5 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default aria-pressed:bg-info/15 aria-pressed:font-medium aria-pressed:text-info-foreground"
                  disabled={busy || beforeSync}
                  onClick={() => {
                    setError(null);
                    props.onLookAt(milestoneId);
                  }}
                >
                  <span className="max-w-full truncate">
                    {option.letter} · {name}
                  </span>
                  {option.volumeMm3 !== null && (
                    <span className="text-xs tabular-nums opacity-80">
                      {Number((option.volumeMm3 / 1000).toPrecision(4))} cm³
                    </span>
                  )}
                </button>
              ),
          )}
        </div>
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Close options`}
          onClick={props.onClose}
          disabled={busy}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      {beforeSync ? (
        <p role="status" className="text-muted-foreground">
          <T>These options are from before the last sync. Ask for new ones.</T>
        </p>
      ) : selected && active && lookingAt ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" className="min-w-28 flex-1 wrap-anywhere text-muted-foreground">
              {lookingAt.failure !== null ? (
                cadFailureText(lookingAt.failure, messages)
              ) : lookingAt.result?.modelId && !lookingAt.isShown && !lookingAt.isOnScreen ? (
                <T>Another shape is in use. Press the option again to see it.</T>
              ) : !active.canRestore ? (
                <T>Your draft changed. Undo the edits or ask for new options.</T>
              ) : selected.isCurrent ? (
                <T>In your draft</T>
              ) : (
                (lookingAt.result?.stop?.message ??
                (lookingAt.result === null ? <T>Building preview</T> : selected.tradeoff))
              )}
            </p>
            {lookingAt.hold && <CadHoldToSee {...lookingAt.hold} />}
            {active.canRestore && !selected.isCurrent && (
              <Button
                size="xs"
                disabled={!ready || busy}
                onClick={() => void applyChoice()}
              >{gt`Use ${{ letter: selected.letter }}`}</Button>
            )}
          </div>
          {error !== null && (
            <p role="alert" className="text-destructive-foreground">
              {cadFailureText(error, messages)}
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}
