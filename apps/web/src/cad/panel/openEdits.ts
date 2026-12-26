import { useRef } from "react";

import type { UpdateDraft } from "../edit/cadEditing";

const frame = () => new Promise<void>((resolve) => setTimeout(resolve, 16));
/** A field closes in a moment once its text is saved. */
const FRAMES_TO_CLOSE = 30;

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
     * Waits until all is saved, and gives the revision that has it: `shown`, or the user's own edit after it. Null
     * while a field still has text, because it is wrong, was refused or needs an answer.
     */
    settle: async (shown: number) => {
      let saving: Promise<unknown>;
      do {
        // The field starts to save only after the click that leaves it.
        await frame();
        saving = last.current;
        await saving;
      } while (saving !== last.current);
      for (let nth = 0; typing.current > 0 && nth < FRAMES_TO_CLOSE; nth += 1) await frame();
      return typing.current > 0 ? null : Math.max(shown, newest.current);
    },
  };
}
export type OpenEdits = ReturnType<typeof useOpenEdits>;
