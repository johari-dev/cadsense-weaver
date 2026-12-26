import { T } from "gt-react";
import { useRef } from "react";

import type { UpdateDraft } from "../edit/cadEditing";

const frame = () => new Promise<void>((resolve) => setTimeout(resolve, 16));
/** A field closes in a moment once its text is saved. */
const FRAMES_TO_CLOSE = 30;
/** In milliseconds. Whoever clicked is told then that nothing was sent. */
const MOST_TO_WAIT = 15_000;

/**
 * What the user has typed in the part and the draft does not have yet. A click on Send leaves the field, which
 * saves it only then, so the draft on screen is the one from before.
 */
export function useOpenEdits(updateDraft: UpdateDraft) {
  const typing = useRef(0);
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const newest = useRef(0);
  return {
    updateDraft: ((input) => {
      const saving = updateDraft(input).then((result) => {
        if (result._tag === "Success") newest.current = result.value.revision;
        return result;
      });
      last.current = saving;
      return saving;
    }) satisfies UpdateDraft,
    /** For a field while it has text that is not saved. Call what it returns once that is over. */
    startTyping: () => {
      typing.current += 1;
      return () => void (typing.current -= 1);
    },
    /**
     * Waits until all that was there at the click is saved, and gives the revision that has it: `shown`, or the
     * user's own edit after it. Null while a field still has text, because it is wrong, was refused or needs an
     * answer. Also when the user goes on meanwhile, whose next edit they have not sent, or when no answer comes.
     */
    settle: async (shown: number, page: Document) => {
      let hasGoneOn = false;
      const goOn = () => void (hasGoneOn = true);
      const events = ["pointerdown", "keydown", "beforeinput"] as const;
      for (const event of events) page.addEventListener(event, goOn, true);
      const until = performance.now() + MOST_TO_WAIT;
      const isInVain = () => hasGoneOn || performance.now() > until;
      let saving: Promise<unknown>;
      do {
        // The field starts to save only after the click that leaves it, and a second edit after the first.
        await frame();
        saving = last.current;
        let isDone = false;
        void saving.finally(() => (isDone = true));
        while (!isDone && !isInVain()) await frame();
        await frame();
      } while (saving !== last.current && !isInVain());
      for (let nth = 0; typing.current > 0 && nth < FRAMES_TO_CLOSE; nth += 1) await frame();
      for (const event of events) page.removeEventListener(event, goOn, true);
      return isInVain() || saving !== last.current || typing.current > 0
        ? null
        : Math.max(shown, newest.current);
    },
  };
}
export type OpenEdits = ReturnType<typeof useOpenEdits>;

/** After a click on Send that `settle` stopped. */
export const OpenEditNote = (props: { readonly className: string }) => (
  <p role="alert" className={props.className}>
    <T>A size or a name was not saved in time, so nothing was sent. Finish it, then send.</T>
  </p>
);
