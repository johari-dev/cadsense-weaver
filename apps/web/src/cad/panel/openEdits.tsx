import { T } from "gt-react";
import { useRef, useState } from "react";

import type { RunEdit, UpdateDraft } from "../edit/cadEditing";

const frame = () => new Promise<void>((resolve) => setTimeout(resolve, 16));
/** A field closes in a moment once its text is saved. */
const FRAMES_TO_CLOSE = 30;
/** In milliseconds. Whoever clicked is told then that nothing was sent. */
const MOST_TO_WAIT = 15_000;

/** An edit that has begun. Once given up, nobody waits for it, and what it still saves goes nowhere unseen. */
interface RunningEdit {
  isGivenUp: boolean;
}

interface Edits {
  /** How many fields have text that is not saved. */
  typing: number;
  last: Promise<unknown>;
  /** Those that are not through. One can have something to read before it is saved. */
  readonly running: Set<RunningEdit>;
  /** How many were refused, such as an undo. */
  refused: number;
  /** The revisions that the user's saves here made. */
  readonly saved: Set<number>;
}

/**
 * What the user has typed in the part and the draft does not have yet. A click on Send leaves the field, which
 * saves it only then, so the draft on screen is the one from before.
 */
export function useOpenEdits(threadKey: string, updateDraft: UpdateDraft) {
  /** By thread, because the panel stays from one to the next, and an answer can be late. */
  const all = useRef(new Map<string, Edits>());
  const editsHere = () => {
    const known = all.current.get(threadKey);
    if (known) return known;
    const edits: Edits = {
      typing: 0,
      last: Promise.resolve(),
      running: new Set(),
      refused: 0,
      saved: new Set(),
    };
    all.current.set(threadKey, edits);
    return edits;
  };
  const saverOf =
    (edits: Edits, edit: RunningEdit): UpdateDraft =>
    (input) => {
      const saving = updateDraft(input).then((result) => {
        if (result._tag === "Success" && !edit.isGivenUp) edits.saved.add(result.value.revision);
        return result;
      });
      if (!edit.isGivenUp) edits.last = saving;
      return saving;
    };
  const [stoppedIn, setStoppedIn] = useState<string | null>(null);
  return {
    /** The last click on Send here sent nothing, because of an open edit. */
    isStopped: stoppedIn === threadKey,
    /** For a save that is an edit by itself. */
    updateDraft: ((input) => {
      const edits = editsHere();
      const edit = { isGivenUp: false };
      edits.running.add(edit);
      return saverOf(edits, edit)(input).finally(() => edits.running.delete(edit));
    }) satisfies UpdateDraft,
    /** For an edit that does more than save, from its beginning. `run` answers with why it was not saved, or null. */
    runEdit: ((run) => {
      const edits = editsHere();
      const edit = { isGivenUp: false };
      edits.running.add(edit);
      const running = run(saverOf(edits, edit));
      void running
        .then(
          (problem) => problem !== null,
          () => true,
        )
        .then((isRefused) => {
          edits.running.delete(edit);
          if (isRefused && !edit.isGivenUp) edits.refused += 1;
        });
      return running;
    }) satisfies RunEdit,
    /** For a field while it has text that is not saved. Call what it returns once that is over. */
    startTyping: () => {
      const edits = editsHere();
      edits.typing += 1;
      return () => void (edits.typing -= 1);
    },
    /**
     * Waits until all that was there at the click is saved, and gives the revision that has it: `shown`, or the
     * user's own edits right after it. With somebody else's edit between them it stays at one from before, which
     * the server refuses. Null while a field still has text, because it is wrong, was refused or needs an answer.
     * Also when the user goes on meanwhile, whose next edit they have not sent, or when no answer comes.
     */
    settle: async (shown: number, page: Document) => {
      const edits = editsHere();
      const { refused } = edits;
      setStoppedIn(null);
      let hasGoneOn = false;
      const goOn = () => void (hasGoneOn = true);
      const events = ["pointerdown", "keydown", "beforeinput"] as const;
      for (const event of events) page.addEventListener(event, goOn, true);
      const until = performance.now() + MOST_TO_WAIT;
      const isLate = () => performance.now() > until;
      let saving: Promise<unknown>;
      do {
        // The field starts to save only after the click that leaves it, and a second edit after the first.
        await frame();
        saving = edits.last;
        let isDone = false;
        void saving.finally(() => (isDone = true));
        while ((!isDone || edits.running.size > 0) && !hasGoneOn && !isLate()) await frame();
        // The next click need not wait for it again. It sends what is on screen then.
        if (isLate()) {
          for (const edit of edits.running) edit.isGivenUp = true;
          edits.running.clear();
          // An edit can have begun to save since this round started, so not only when this one is not through.
          edits.last = saving = Promise.resolve();
        }
        await frame();
      } while (saving !== edits.last && !hasGoneOn && !isLate());
      for (let nth = 0; edits.typing > 0 && nth < FRAMES_TO_CLOSE; nth += 1) await frame();
      for (const event of events) page.removeEventListener(event, goOn, true);
      if (
        hasGoneOn ||
        isLate() ||
        saving !== edits.last ||
        edits.running.size > 0 ||
        edits.typing > 0 ||
        // What it was to take out or put in is not what goes to Onshape then.
        edits.refused !== refused
      ) {
        setStoppedIn(threadKey);
        return null;
      }
      let revision = shown;
      while (edits.saved.has(revision + 1)) revision += 1;
      return revision;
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
