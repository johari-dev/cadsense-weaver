import { T } from "gt-react";
import { useRef, useState } from "react";

import type { RunEdit, UpdateDraft } from "../edit/cadEditing";

const MOST_TO_WAIT = 15_000;

interface RunningEdit {
  readonly done: Promise<boolean>;
  isGivenUp: boolean;
}

interface Edits {
  /** Fields with text. A click blurs the field before Send runs, starting the save unless it was invalid. */
  readonly fields: Set<() => boolean>;
  readonly running: Set<RunningEdit>;
  readonly saved: Set<number>;
  /** Linking the new part preserves its features and names, but assigns a revision. */
  linked?: { from: number; to: number };
  /** Later saves wait only for the server to take this click, never for the merge. */
  sending: Promise<void> | null;
}

/** Hold later saves until this click is accepted or fails, even if the request rejects. */
async function settleEdits(
  edits: Edits,
  shown: number,
  stop: () => null,
  setSettling: (active: boolean) => void,
  send?: (revision: number) => Promise<unknown>,
) {
  const pending = [...edits.running];
  const taken = Promise.withResolvers<void>();
  edits.sending = taken.promise;
  setSettling(true);
  try {
    if (pending.length) {
      const timeout = Promise.withResolvers<null>();
      const timer = setTimeout(() => timeout.resolve(null), MOST_TO_WAIT);
      const answers = await Promise.race([
        Promise.all(pending.map((edit) => edit.done)),
        timeout.promise,
      ]);
      clearTimeout(timer);
      if (!answers) {
        for (const edit of pending) {
          edit.isGivenUp = true;
          edits.running.delete(edit);
        }
        return stop();
      }
      if (answers.includes(false)) return stop();
    }
    let revision = shown;
    // A gap belongs to a different writer. Leave the server's exact revision check in force.
    while (edits.saved.has(revision + 1)) revision += 1;
    if (send) await send(revision);
    return revision;
  } finally {
    edits.sending = null;
    setSettling(false);
    taken.resolve();
  }
}

/**
 * What the user has typed in the part and the draft does not have yet. A click on Send leaves the field, which
 * saves it only then, so the draft on screen is the one from before.
 */
export function useOpenEdits(threadKey: string, updateDraft: UpdateDraft) {
  /** By thread, because the panel stays from one to the next, and an answer can be late. */
  const all = useRef(new Map<string, Edits>());
  const [size, setSize] = useState<{ threadKey: string; revision: number }>();
  const editsHere = () => {
    const known = all.current.get(threadKey);
    if (known) return known;
    const edits: Edits = {
      fields: new Set(),
      sending: null,
      running: new Set(),
      saved: new Set(),
    };
    all.current.set(threadKey, edits);
    return edits;
  };
  // Register before reading an undo version or joining the writer's queue, not when the write starts.
  const track = <A,>(run: (save: UpdateDraft) => Promise<A>, saved: (answer: A) => boolean) => {
    const edits = editsHere();
    const before = edits.sending;
    const complete = Promise.withResolvers<boolean>();
    const edit = { isGivenUp: false, done: complete.promise };
    edits.running.add(edit);
    const save: UpdateDraft = async (input) => {
      // Only follow our own setTarget response. The displayed revision may still be behind
      // or already include another writer. Undo must always use the history it read.
      const linked = edits.linked;
      const result = await updateDraft(
        linked && input.revision === linked.from && !input.step && !input.variableChanges
          ? { ...input, revision: linked.to }
          : input,
      );
      if (result._tag === "Success" && !edit.isGivenUp) {
        edits.saved.add(result.value.revision);
        if (input.variableChanges && !input.operations.length && !input.step && !input.partLooks)
          setSize({ threadKey, revision: result.value.revision });
      }
      return result;
    };
    // Wait before the writer builds the change, so it sees the preceding save.
    const answer = before ? before.then(() => run(save)) : run(save);
    void answer
      .then(
        (value) => complete.resolve(saved(value)),
        () => complete.resolve(false),
      )
      .finally(() => edits.running.delete(edit));
    return answer;
  };
  const [stoppedIn, setStoppedIn] = useState<string | null>(null);
  const [settlingIn, setSettlingIn] = useState<string | null>(null);
  return {
    /** A shared size saved here can have its drawing before readDraft returns. */
    savedSize: size?.threadKey === threadKey ? size.revision : undefined,
    isSettling: settlingIn === threadKey,
    isLinkRevision: (revision: number) => editsHere().linked?.to === revision,
    onLinked: (from: number, to: number) => {
      editsHere().linked = { from, to };
    },
    /** The last click on Send here sent nothing, because of an open edit. */
    isStopped: stoppedIn === threadKey,
    updateDraft: ((input) =>
      track(
        (save) => save(input),
        (result) => result._tag === "Success",
      )) satisfies UpdateDraft,
    runEdit: ((run) => track(run, (problem) => problem === null)) satisfies RunEdit,
    startTyping: (isSaving: () => boolean = () => false) => {
      const edits = editsHere();
      edits.fields.add(isSaving);
      return () => void edits.fields.delete(isSaving);
    },
    /** Only the edits already underway belong to this click. Later typing can continue immediately.
     * When sending, let the server capture this revision before another field saves over it. */
    settle: async (shown: number, send?: (revision: number) => Promise<unknown>) => {
      const edits = editsHere();
      if (edits.sending) return null;
      setStoppedIn(null);
      const stop = () => {
        setStoppedIn(threadKey);
        return null;
      };
      if ([...edits.fields].some((isSaving) => !isSaving())) return stop();
      const setSettling = (active: boolean) => {
        if (active) setSettlingIn(threadKey);
        else setSettlingIn((key) => (key === threadKey ? null : key));
      };
      return settleEdits(edits, shown, stop, setSettling, send);
    },
  };
}
export type OpenEdits = ReturnType<typeof useOpenEdits>;

/** After a click on Send that `settle` stopped. */
export const OpenEditNote = (props: { readonly className: string }) => (
  <p role="alert" className={props.className}>
    <T>An edit was not saved, so nothing was sent.</T>
  </p>
);
