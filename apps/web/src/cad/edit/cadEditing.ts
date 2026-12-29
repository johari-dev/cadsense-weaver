import {
  type CadDraft,
  type CadDraftVersion,
  type CadDraftVersionSummary,
  type CadNamedFace,
  CadRequestError,
  type CadUpdateDraftInput,
  type CadUpdateDraftResult,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type { useGT } from "gt-react";

import { applyOperations, draftOperations, type DraftStep, draftStep } from "./cadFeatures";
import { valueChanges } from "./sharedSizes";

export type Vec3 = readonly [number, number, number];
type Unsubscribe = () => void;

export interface CadEditPick {
  readonly kind: "part" | "face" | "edge";
  readonly id: string;
  readonly partId: string;
  /** The outward direction of a flat face. Absent or null for anything else. */
  readonly normal?: Vec3 | null;
  /** The clicked spot on the model. */
  readonly point: Vec3;
  /**
   * The features that made the face, in build order. Several when flush blocks merged into one face.
   * Empty or absent when nobody knows, which must be shown as unknown.
   */
  readonly featureIds?: ReadonlyArray<string>;
  /**
   * How a feature names the face and its part, so that this computer can build it too: on its own shape,
   * whose ids Onshape does not know, and for a hole on Onshape's shape where the name is certain.
   */
  readonly named?: Omit<CadNamedFace, "faceId">;
}

export interface CadBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

/** A face or edge inside a circled area. */
export type CadEditFound = Pick<CadEditPick, "id" | "partId"> & {
  readonly kind: "face" | "edge";
  readonly featureIds: ReadonlyArray<string>;
};

/** Where a circled area is on one surface, in meters. */
export interface CadEditSpot {
  readonly partId: string;
  /** Null for the cut face of a section, which is no face of the model. */
  readonly faceId: string | null;
  readonly isSeeThrough: boolean;
  readonly middle: Vec3;
  /** False where the surface has a hole there, ends, or is behind something. */
  readonly isMiddleOnIt: boolean;
  /** The box around it. Null along an axis where the picture is too coarse to tell. */
  readonly min: CadReach;
  readonly max: CadReach;
}
export type CadReach = readonly [number | null, number | null, number | null];

/** CSS pixels from the canvas's top left. */
export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

/** A straight line through the model. `toward` has length one. */
export interface CadRay {
  readonly from: Vec3;
  readonly toward: Vec3;
}

/** Where a ray goes into a part or out of it, in meters from its start. */
export interface CadCrossing {
  readonly at: number;
  readonly enters: boolean;
}

/** A flat outline, its holes after it, swept along a vector. Drawn see-through over the old shape. */
export interface CadHintVolume {
  readonly effect: "cut" | "add";
  readonly loops: ReadonlyArray<ReadonlyArray<Vec3>>;
  readonly along: Vec3;
}

/** Where a feature's faces are, and on which parts. */
export interface CadFeatureBox extends CadBounds {
  readonly partIds: ReadonlyArray<string>;
}

/** The part of the viewer that editing uses. */
export interface CadEditViewer {
  readonly select: (ids: ReadonlyArray<string>) => void;
  readonly onSelect: (listener: (pick: CadEditPick | null) => void) => Unsubscribe;
  /** CSS pixels from the canvas's top left. Null behind the camera. */
  readonly project: (point: Vec3) => ScreenPoint | null;
  readonly onViewChange: (listener: () => void) => Unsubscribe;
  /** The box around the faces a feature made in the model on screen, or null when it made none. */
  readonly boundsOf: (featureId: string) => Promise<CadFeatureBox | null>;
  /** Every face and edge at least partly in sight inside a closed outline. */
  readonly pickInside: (
    outline: ReadonlyArray<ScreenPoint>,
  ) => Promise<ReadonlyArray<CadEditFound>>;
  /** Where the outline is on each surface in sight inside it, the largest first. */
  readonly spotsInside: (
    outline: ReadonlyArray<ScreenPoint>,
  ) => Promise<ReadonlyArray<CadEditSpot>>;
  /** Null when the model has no such part. */
  readonly crossings: (
    partId: string,
    rays: ReadonlyArray<CadRay>,
  ) => Promise<ReadonlyArray<ReadonlyArray<CadCrossing>> | null>;
  /** The closed loops around a flat face, the outer one first. Null for any other face. */
  readonly outlineOf: (faceId: string) => Promise<ReadonlyArray<ReadonlyArray<Vec3>> | null>;
  /** Shows what a size would change, until it is called again or another model is shown. */
  readonly setHint: (volumes: ReadonlyArray<CadHintVolume> | null) => void;
}

export type UpdateDraft = (
  input: CadUpdateDraftInput,
) => Promise<AtomCommandResult<CadUpdateDraftResult, unknown>>;
/** Runs one edit, which saves with what it is given. Answers with why it was not saved, null when it was. */
export type RunEdit = (
  run: (updateDraft: UpdateDraft) => Promise<string | null>,
) => Promise<string | null>;

/** What one version of the draft holds. */
type Content = Pick<CadDraftVersion, "workingFeatures" | "variableChanges" | "partLooks">;

/** Null when the version could not be loaded. */
export type ReadVersion = (revision: number) => Promise<Content | null>;

/** Why an edit was not saved, in the user's language. Null when it was. */
export type EditProblem = string | null;

interface Shown {
  /** Whether this writer saved a revision, which may be newer than what is on screen. */
  readonly isOwn: (revision: number) => boolean;
  readonly draft: CadDraft;
  /** Newest first. */
  readonly history: ReadonlyArray<CadDraftVersionSummary>;
}

/** Without `variableChanges` or `partLooks`, the draft's new values, names and colors stay as they are. */
type Edit = Pick<CadUpdateDraftInput, "operations" | "variableChanges" | "partLooks" | "step">;

/** Works out an edit from the draft as it is when the edit's turn comes, or says why it cannot. */
type BuildEdit = (
  shown: Shown,
) => Edit | { readonly problem: string } | Promise<Edit | { readonly problem: string }>;

const isRequestError = Schema.is(CadRequestError);

type SaveFailure = Extract<Awaited<ReturnType<UpdateDraft>>, { readonly _tag: "Failure" }>;

/** For an edit that would replace one the user has not seen. */
export const changedElsewhere = (gt: ReturnType<typeof useGT>) =>
  gt`The draft just changed somewhere else. Check it, then try again.`;

/** Says why a save failed. The translator is its own parameter so that the catalog finds the text. */
export const saveProblem = (gt: ReturnType<typeof useGT>, failure: SaveFailure): string => {
  if (isAtomCommandOutcomeUnknown(failure)) {
    return gt`The connection dropped, so this change may not be saved. Check it before trying again.`;
  }
  const error = squashAtomCommandFailure(failure);
  return isRequestError(error) && error.reason === "draft-changed"
    ? changedElsewhere(gt)
    : gt`Not saved. ${{ reason: atomCommandFailureMessage(failure) }}`;
};

/** How long an edit waits for the draft or version list on screen to catch up with the last save. */
const CATCH_UP_MS = 5_000;

/**
 * Saves edits one at a time. The server accepts a save only on top of the revision it was made from,
 * so after a save the next draft is known without waiting for it, and two quick edits both land. An
 * edit is refused when anyone else changed the draft since.
 */
export class DraftWriter {
  /** The newest draft known here, which may be ahead of the one on screen. */
  #latest: CadDraft;
  #shown: Omit<Shown, "isOwn">;
  readonly #own = new Set<number>();
  #queue: Promise<unknown> = Promise.resolve();
  readonly #waiting = new Set<() => void>();

  constructor(shown: Omit<Shown, "isOwn">) {
    this.#shown = shown;
    this.#latest = shown.draft;
  }

  show(shown: Omit<Shown, "isOwn">) {
    this.#shown = shown;
    if (shown.draft.revision >= this.#latest.revision) this.#latest = shown.draft;
    for (const check of this.#waiting) check();
  }

  async run(
    input: {
      readonly threadId: ThreadId;
      readonly updateDraft: UpdateDraft;
      readonly explain: (failure: SaveFailure) => string;
      /** Set for an edit that reads the version list. Says that the list did not arrive in time. */
      readonly historyProblem?: string;
      /** The server accepted the edit. The rows on screen may still be catching up. */
      readonly onCommitted?: (revision: number) => void;
    },
    build: BuildEdit,
  ): Promise<EditProblem> {
    const saving = this.#queue.then(async (): Promise<EditProblem> => {
      if (input.historyProblem !== undefined) {
        const arrived = await this.#until(
          () => this.#shown.history[0]?.revision === this.#latest.revision,
        );
        if (!arrived) return input.historyProblem;
      }
      const draft = this.#latest;
      const edit = await build({
        draft,
        history: this.#shown.history,
        isOwn: (revision) => this.#own.has(revision),
      });
      if ("problem" in edit) return edit.problem;
      const { partLooks: looksNow = [] } = draft;
      const { operations, variableChanges = draft.variableChanges, partLooks = looksNow } = edit;
      const isSame =
        operations.length === 0 &&
        Equal.equals(variableChanges, draft.variableChanges) &&
        Equal.equals(partLooks, looksNow);
      if (isSame && !edit.step) return null;
      const { revision } = draft;
      const saved = await input.updateDraft({
        threadId: input.threadId,
        revision,
        ...edit,
      });
      if (saved._tag === "Failure") return input.explain(saved);
      this.#own.add(saved.value.revision);
      input.onCommitted?.(saved.value.revision);
      // A document step or a save that crossed a merge can include changes
      // this writer hasn't seen. Never build the next edit on the old base.
      if (edit.step || saved.value.revision > revision + 1) {
        const arrived = await this.#until(() => this.#shown.draft.revision >= saved.value.revision);
        return arrived ? null : (input.historyProblem ?? null);
      }
      if (saved.value.revision > this.#latest.revision) {
        const workingFeatures = applyOperations(draft.workingFeatures, operations);
        this.#latest = {
          ...draft,
          revision: saved.value.revision,
          workingFeatures,
          operations: draftOperations(draft.baseFeatures, workingFeatures),
          variableChanges,
          partLooks,
        };
      }
      return null;
    });
    this.#queue = saving.catch(() => {});
    const problem = await saving;
    // Until then the screen still has the old values. The edit is saved whether or not this is late.
    if (problem === null) {
      const { revision } = this.#latest;
      await this.#until(() => this.#shown.draft.revision >= revision);
    }
    return problem;
  }

  #until(isReady: () => boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (ready: boolean) => {
        clearTimeout(timer);
        this.#waiting.delete(check);
        resolve(ready);
      };
      const check = () => {
        if (isReady()) settle(true);
      };
      const timer = setTimeout(() => settle(false), CATCH_UP_MS);
      this.#waiting.add(check);
      check();
    });
  }
}

/** How many loaded versions to keep. One can be most of a megabyte. */
const KEPT_VERSIONS = 4;

/** Loads saved versions and names the steps between them. A saved version never changes. */
export class VersionCache {
  readonly #versions = new Map<number, Promise<Content | null>>();
  readonly #steps = new Map<string, Promise<DraftStep | null>>();
  readonly #failed = new Set<string>();

  async load(revision: number, read: ReadVersion): Promise<Content | null> {
    const loading = this.#versions.get(revision) ?? read(revision).catch(() => null);
    this.#remember(revision, loading);
    const content = await loading;
    if (content === null) this.#versions.delete(revision);
    return content;
  }

  /**
   * The same promise for the same step, which `use` needs. Null when a version cannot be loaded. Versions
   * with new values are dropped when their tables change, so `studios` are the ones they were made on.
   */
  step(
    from: number,
    to: number,
    read: ReadVersion,
    studios: CadDraft["variableStudios"],
  ): Promise<DraftStep | null> {
    const key = `${from} ${to}`;
    const known = this.#steps.get(key);
    if (known) return known;
    const naming = Promise.all([this.load(from, read), this.load(to, read)]).then(
      ([before, after]) => {
        if (before && after)
          return draftStep(
            before.workingFeatures,
            after.workingFeatures,
            valueChanges(studios, after.variableChanges, before.variableChanges),
            Equal.equals(after.partLooks ?? [], before.partLooks ?? []),
          );
        this.#failed.add(key);
        return null;
      },
    );
    this.#steps.set(key, naming);
    return naming;
  }

  /** Forgets steps that did not load. Not done at once, or a render that waits for one never ends. */
  retryFailed() {
    for (const key of this.#failed) this.#steps.delete(key);
    this.#failed.clear();
  }

  #remember(revision: number, loading: Promise<Content | null>) {
    this.#versions.delete(revision);
    this.#versions.set(revision, loading);
    for (const old of this.#versions.keys()) {
      if (this.#versions.size <= KEPT_VERSIONS) return;
      this.#versions.delete(old);
    }
  }
}
