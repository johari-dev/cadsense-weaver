import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CadAssembly,
  type CadAssemblyPiece,
  type CadAssemblyStatus,
  type CadBoughtPart,
  type CadPlace,
  type CadPlacedPart,
  type CadPlacing,
  CadRequestError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { combined } from "@t3tools/shared/cadAssembly";
import * as Schema from "effect/Schema";
import { useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import type { CadPlaces } from "../viewer/cadViewerTypes";
import { cadEnvironment } from "./cadEnvironment";

const NONE: CadPlacing["movedTooLate"] = [];

/** Whether something is about this robot. Right after another one is opened, the list is not. */
export const isOn = (on: CadPlacing["on"] | undefined, { ref }: Pick<CadAssembly, "ref">) =>
  on?.documentId === ref.documentId &&
  on.workspaceId === ref.workspaceId &&
  on.elementId === ref.elementId;

/** Give or take what the server rounds. */
const isSamePlace = (one: CadPlace, other: CadPlace) =>
  one.every((value, at) => Math.abs(value - other[at]!) < 1e-9);

/** The parts that were put on the robot here and are not in Onshape, and all that can be done with them. */
export function useNewParts(threadRef: ScopedThreadRef, assembly: CadAssembly) {
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(cadEnvironment.placing({ environmentId, input: { threadId } }));
  /** The answer to an edit, which can come before the server tells everybody. */
  const [answered, setAnswered] = useState<CadPlacing | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const update = useAtomCommand(cadEnvironment.updatePlacing, { reportFailure: false });
  const step = useAtomCommand(cadEnvironment.stepPlacing, { reportFailure: false });
  const newest = (...lists: ReadonlyArray<CadPlacing | null>) =>
    lists.reduce(
      (last, one) =>
        one !== null && isOn(one.on, assembly) && one.revision > (last?.revision ?? -1)
          ? one
          : last,
      null,
    );
  const placing = newest(query.data, answered);
  /** The list that the last edit left. */
  const last = useRef<Promise<CadPlacing | null>>(Promise.resolve(null));
  /** How many edits still wait for their answers. */
  const open = useRef(0);
  /** How many were refused or got no answer, so that what the user saw is not what there is. */
  const refused = useRef(0);

  /** One after the other, each on what the one before it left or what the user has seen since. */
  const run = (
    /** Null when there is nothing left to do. */
    call: (
      seen: CadPlacing,
    ) => ReturnType<typeof update> | ReturnType<typeof step> | CadRequestError | null,
  ) => {
    open.current += 1;
    last.current = last.current.then(async (left) => {
      const seen = newest(placing, left);
      const result = seen && (await call(seen));
      open.current -= 1;
      if (result === null) return seen;
      if (result._tag === "Success") {
        setAnswered(result.value);
        setFailure(null);
        return result.value;
      }
      // Without an answer the list says what became of it.
      const isUnknown = result._tag === "Failure" && isAtomCommandOutcomeUnknown(result);
      setFailure(
        isUnknown ? null : result._tag === "Failure" ? squashAtomCommandFailure(result) : result,
      );
      refused.current += 1;
      return seen;
    });
    return last.current;
  };
  return {
    isKnown: placing !== null,
    /** The list as it is on screen, to send. */
    placing,
    parts: placing?.parts ?? NONE,
    movedTooLate: placing?.movedTooLate ?? NONE,
    canUndo: placing?.canUndo ?? false,
    canRedo: placing?.canRedo ?? false,
    /** Whether a new part can be held to one of the assembly. */
    canHold: placing?.canHold === true,
    /** Of the last thing the user did. */
    failure,
    /** The list could not be read. What is known of it stays, and may be old. */
    broken: query.error === null ? null : { failure: query.failure, retry: query.refresh },
    /** Names the list as it is on screen, for `asOnScreen`. */
    look: () => refused.current,
    /** The list as the user saw it at `look`, with every edit of theirs. Null if one was refused since. */
    asOnScreen: async (seen: number) => {
      const list = open.current === 0 ? placing : await last.current;
      return refused.current === seen ? list : null;
    },
    /** Takes back what is still there by then. */
    takeBack: (these: ReadonlyArray<CadPlacedPart>) =>
      run(({ on, revision, parts, movedTooLate }) => {
        const known = new Set([...parts, ...movedTooLate].map(({ placedId }) => placedId));
        const edits = these.flatMap(({ placedId }) =>
          known.has(placedId) ? [{ _tag: "take-back", placedId } as const] : [],
        );
        const input = { threadId, on, revision, edits };
        return edits.length === 0 ? null : update({ environmentId, input });
      }),
    /** Puts a copy of a bought part there, and gives its id. Null when it was refused. */
    place: async ({ source, partId, name }: CadBoughtPart, place: CadPlace) => {
      const seen = refused.current;
      const known = new Set(placing?.parts.map(({ placedId }) => placedId));
      const list = await run(({ on, revision }) => {
        const part = { _tag: "known", source, partId } as const;
        const edits = [{ _tag: "place", part, name, place } as const];
        return update({ environmentId, input: { threadId, on, revision, edits } });
      });
      if (refused.current !== seen) return null;
      return list?.parts.findLast(({ placedId }) => !known.has(placedId))?.placedId ?? null;
    },
    /** Refused when it is not at `from` any more, where the user saw it. */
    move: (placedId: CadPlacedPart["placedId"], from: CadPlace, place: CadPlace) =>
      run(({ on, revision, parts }) => {
        const part = parts.find((one) => one.placedId === placedId);
        if (part === undefined) return null;
        if (!isSamePlace(part.place, from))
          return new CadRequestError({ reason: "places-changed" });
        const edits = [{ _tag: "move", placedId, place } as const];
        return update({ environmentId, input: { threadId, on, revision, edits } });
      }),
    /** Holds them to a part of the assembly as it is on screen, or lets them go with null. One step for all. */
    hold: (these: ReadonlyArray<CadPlacedPart>, to: string | null) =>
      run(({ on, revision, parts }) => {
        const known = new Set(parts.map(({ placedId }) => placedId));
        const edits = these.flatMap(({ placedId }) =>
          known.has(placedId) ? [{ _tag: "hold", placedId, to } as const] : [],
        );
        const robotAt = assembly.ref.microversionId;
        const input = { threadId, on, revision, robotAt, edits };
        return edits.length === 0 ? null : update({ environmentId, input });
      }),
    /**
     * On what the edits before it left, which the buttons may not know yet. Nothing if nothing is left, or
     * if one of those was refused: it was meant for that one, and not for the one before.
     */
    step: (which: "undo" | "redo") => {
      const seen = refused.current;
      return run(({ on, revision, canUndo, canRedo }) =>
        refused.current === seen && (which === "undo" ? canUndo : canRedo)
          ? step({ environmentId, input: { threadId, on, revision, step: which } })
          : null,
      );
    },
  };
}
export type NewParts = ReturnType<typeof useNewParts>;

/** Which of them have a shape in the robot's file, by their id, with the transform the file adds to it. */
export const drawnParts = ({ robot }: Pick<CadAssemblyStatus, "robot">) =>
  new Map(robot?.placed.map(({ placedId, own }) => [placedId, own]));

/** Where each of them is now. The file has them where they were when it was made. */
export const placesOf = (
  parts: ReadonlyArray<CadPlacedPart>,
  drawn: ReturnType<typeof drawnParts>,
): CadPlaces =>
  new Map(
    parts.flatMap(({ placedId, place }) => {
      const own = drawn.get(placedId);
      return own === undefined ? [] : [[placedId, combined(place, own)] as const];
    }),
  );

/** As pieces, for the list of parts. Alike when they are copies of one part. */
export const asPieces = (parts: ReadonlyArray<CadPlacedPart>): ReadonlyArray<CadAssemblyPiece> => {
  const kinds = new Map<string, number>();
  const named = new Map<string, number>();
  return parts.map(({ placedId, name, part }) => {
    const nth = (named.get(name) ?? 0) + 1;
    named.set(name, nth);
    const kind = JSON.stringify(part);
    const source = kinds.get(kind) ?? kinds.size;
    kinds.set(kind, source);
    return {
      path: [placedId],
      name: `${name} <${nth}>`,
      kind: "part",
      state: "shown",
      isHidden: false,
      transform: null,
      shape: { source, partId: "new" },
    };
  });
};

const ShownRobot = Schema.NullOr(Schema.String);
/**
 * Whether the rest of the robot is there to see beside the new parts, instead of faded. Remembered on this
 * device for as long as there are new parts on that robot.
 */
export function useShowsRobot(threadRef: ScopedThreadRef, assembly: CadAssembly) {
  const [shown, setShown] = useLocalStorage<string | null, string | null>(
    `t3code:cad-shows-robot:${scopedThreadKey(threadRef)}`,
    null,
    ShownRobot,
    { keepRejected: true },
  );
  const { documentId, workspaceId, elementId } = assembly.ref;
  const robot = `${documentId} ${workspaceId} ${elementId}`;
  const isShown = shown === robot;
  return {
    showsRobot: isShown,
    show: (isOn: boolean) => setShown(isOn ? robot : null),
    /** Call it when the last new part is gone. The next ones stand out again. */
    forget: () => {
      if (isShown) setShown(null);
    },
  };
}
