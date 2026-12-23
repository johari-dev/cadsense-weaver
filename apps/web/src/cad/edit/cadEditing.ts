import {
  type CadDraft,
  type CadDraftVersionSummary,
  type CadOperation,
  CadRequestError,
  type CadUpdateDraftInput,
  type CadUpdateDraftResult,
  type OnshapeFeature,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import type { useGT } from "gt-react";

type Vec3 = readonly [number, number, number];
type Unsubscribe = () => void;

export interface CadEditPick {
  readonly kind: "part" | "face" | "edge";
  readonly id: string;
  /** The clicked spot on the model. */
  readonly point: Vec3;
  /**
   * The features that made the face, in build order. Several when flush blocks merged into one face.
   * Empty or absent when nobody knows, which must be shown as unknown.
   */
  readonly featureIds?: ReadonlyArray<string>;
}

/** The part of the viewer that editing uses. */
export interface CadEditViewer {
  readonly select: (ids: ReadonlyArray<string>) => void;
  readonly onSelect: (listener: (pick: CadEditPick | null) => void) => Unsubscribe;
  /** CSS pixels from the canvas's top left. Null behind the camera. */
  readonly project: (point: Vec3) => { readonly x: number; readonly y: number } | null;
  readonly onViewChange: (listener: () => void) => Unsubscribe;
}

export type UpdateDraft = (
  input: CadUpdateDraftInput,
) => Promise<AtomCommandResult<CadUpdateDraftResult, unknown>>;

/** Null when the version could not be loaded. */
export type ReadVersion = (revision: number) => Promise<ReadonlyArray<OnshapeFeature> | null>;

/** Why an edit was not saved, in the user's language. Null when it was. */
export type EditProblem = string | null;

interface Shown {
  readonly draft: CadDraft;
  /** Newest first. */
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
}

/** Works out an edit from the draft as it is when the edit's turn comes, or says why it cannot. */
type BuildEdit = (
  shown: Shown,
) =>
  | ReadonlyArray<CadOperation>
  | { readonly problem: string }
  | Promise<ReadonlyArray<CadOperation> | { readonly problem: string }>;

const isRequestError = Schema.is(CadRequestError);

type SaveFailure = Extract<Awaited<ReturnType<UpdateDraft>>, { readonly _tag: "Failure" }>;

/** Says why a save failed. The translator is its own parameter so that the catalog finds the text. */
export const saveProblem = (gt: ReturnType<typeof useGT>, failure: SaveFailure): string => {
  if (isAtomCommandOutcomeUnknown(failure)) {
    return gt`The connection dropped, so this change may not be saved. Check it before trying again.`;
  }
  const error = squashAtomCommandFailure(failure);
  return isRequestError(error) && error.reason === "draft-changed"
    ? gt`The draft just changed somewhere else. Check it, then try again.`
    : gt`Not saved. ${{ reason: atomCommandFailureMessage(failure) }}`;
};

/**
 * Saves edits one at a time. Each waits until the draft on screen includes the one before it, so two
 * quick edits both land, and is refused if anyone else changed the draft since.
 */
export class DraftWriter {
  #shown: Shown;
  #savedRevision = 0;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #waiting = new Set<() => void>();

  constructor(shown: Shown) {
    this.#shown = shown;
  }

  show(shown: Shown) {
    this.#shown = shown;
    for (const check of this.#waiting) check();
  }

  run(
    input: {
      readonly threadId: ThreadId;
      readonly updateDraft: UpdateDraft;
      readonly explain: (failure: SaveFailure) => string;
      /** Also wait for the version list to catch up with the draft. */
      readonly needsHistory?: boolean;
    },
    build: BuildEdit,
  ): Promise<EditProblem> {
    const result = this.#queue.then(async () => {
      await this.#caughtUp(input.needsHistory ?? false);
      const shown = this.#shown;
      const edit = await build(shown);
      if ("problem" in edit) return edit.problem;
      if (edit.length === 0) return null;
      const saved = await input.updateDraft({
        threadId: input.threadId,
        revision: shown.draft.revision,
        operations: edit,
      });
      if (saved._tag === "Success") {
        this.#savedRevision = saved.value.revision;
        await this.#caughtUp(false);
        return null;
      }
      return input.explain(saved);
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  #caughtUp(withHistory: boolean): Promise<void> {
    const isCaughtUp = () =>
      this.#shown.draft.revision >= this.#savedRevision &&
      (!withHistory || this.#shown.history[0]?.revision === this.#shown.draft.revision);
    return new Promise((resolve) => {
      const check = () => {
        if (!isCaughtUp()) return;
        this.#waiting.delete(check);
        resolve();
      };
      this.#waiting.add(check);
      check();
    });
  }
}

/** Loads each saved version once. A saved version never changes. */
export class VersionCache {
  readonly #versions = new Map<number, Promise<ReadonlyArray<OnshapeFeature> | null>>();

  /** `use` needs the same promise on every render, so the draft on screen is kept here too. */
  current(draft: CadDraft) {
    const known = this.#versions.get(draft.revision) ?? Promise.resolve(draft.workingFeatures);
    this.#versions.set(draft.revision, known);
    return known;
  }

  load(revision: number, read: ReadVersion, options?: { readonly retry: boolean }) {
    const cached = this.#versions.get(revision);
    const loading =
      cached === undefined
        ? read(revision)
        : options?.retry
          ? cached.then((features) => features ?? read(revision))
          : cached;
    // A failed load is remembered too, or showing its name would ask again on every render.
    if (loading !== cached)
      this.#versions.set(
        revision,
        loading.catch(() => null),
      );
    return this.#versions.get(revision)!;
  }
}
