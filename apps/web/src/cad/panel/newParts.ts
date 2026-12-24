import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CadAssembly,
  CadAssemblyPiece,
  CadAssemblyStatus,
  CadPlacedPart,
  CadPlacing,
  CadPlacingEdit,
  ScopedThreadRef,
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

const NONE: CadPlacing["parts"] = [];

/** Whether the list belongs to the robot on screen. Right after another one is opened it does not. */
const isOf = (placing: CadPlacing | null, { ref }: CadAssembly) =>
  placing?.on.documentId === ref.documentId &&
  placing.on.workspaceId === ref.workspaceId &&
  placing.on.elementId === ref.elementId;

/** The parts that were put on the robot here and are not in Onshape, and all that can be done with them. */
export function useNewParts(threadRef: ScopedThreadRef, assembly: CadAssembly) {
  const { environmentId, threadId } = threadRef;
  const heard = useEnvironmentQuery(
    cadEnvironment.placing({ environmentId, input: { threadId } }),
  ).data;
  /** The answer to an edit, which can come before the server tells everybody. */
  const [answered, setAnswered] = useState<CadPlacing | null>(null);
  const [failure, setFailure] = useState<{ readonly error: unknown; readonly at: number } | null>(
    null,
  );
  const update = useAtomCommand(cadEnvironment.updatePlacing, { reportFailure: false });
  const step = useAtomCommand(cadEnvironment.stepPlacing, { reportFailure: false });
  const known = [heard, answered].filter((one) => isOf(one, assembly));
  const placing = known.reduce(
    (newest, one) => (one && one.revision > (newest?.revision ?? -1) ? one : newest),
    null,
  );
  /** One after the other, each on the list that the one before it left. */
  const last = useRef({ done: Promise.resolve(), placing });
  const seen = last.current.placing;
  if (placing !== null && (!isOf(seen, assembly) || placing.revision > (seen?.revision ?? -1)))
    last.current.placing = placing;

  const run = (
    call: (
      seen: Pick<CadPlacing, "on" | "revision">,
    ) => ReturnType<typeof update> | ReturnType<typeof step>,
  ) => {
    const next = last.current.done.then(async () => {
      const { placing } = last.current;
      if (placing === null) return;
      const { on, revision } = placing;
      const result = await call({ on, revision });
      if (result._tag === "Success") {
        last.current.placing = result.value;
        setAnswered(result.value);
        setFailure(null);
      } else if (!isAtomCommandOutcomeUnknown(result)) {
        setFailure({ error: squashAtomCommandFailure(result), at: revision });
      }
    });
    last.current.done = next;
    return next;
  };
  return {
    isKnown: placing !== null,
    parts: placing?.parts ?? NONE,
    canUndo: placing?.canUndo ?? false,
    canRedo: placing?.canRedo ?? false,
    /** Until the list changes, because that is what the user looks at to try again. */
    failure: failure !== null && failure.at === placing?.revision ? failure.error : null,
    edit: (edits: ReadonlyArray<CadPlacingEdit>) =>
      run((seen) => update({ environmentId, input: { threadId, ...seen, edits } })),
    step: (step_: "undo" | "redo") =>
      run((seen) => step({ environmentId, input: { threadId, ...seen, step: step_ } })),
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
  const kinds = [...new Set(parts.map(({ part }) => JSON.stringify(part)))];
  const named = new Map<string, number>();
  return parts.map(({ placedId, name, part }) => {
    const nth = (named.get(name) ?? 0) + 1;
    named.set(name, nth);
    return {
      path: [placedId],
      name: `${name} <${nth}>`,
      kind: "part",
      state: "shown",
      isHidden: false,
      transform: null,
      shape: { source: kinds.indexOf(JSON.stringify(part)), partId: "new" },
    };
  });
};

const ShownRobot = Schema.NullOr(Schema.String);
/**
 * Whether the rest of the robot is there to see beside the new parts, instead of faded. Remembered on this
 * device for as long as there are new parts on that robot.
 */
export function useShowsRobot(threadRef: ScopedThreadRef, assembly: CadAssembly, isIdle: boolean) {
  const [shown, setShown] = useLocalStorage<string | null, string | null>(
    `t3code:cad-shows-robot:${scopedThreadKey(threadRef)}`,
    null,
    ShownRobot,
    { keepRejected: true },
  );
  const { elementId } = assembly.ref;
  const isShown = shown === elementId;
  return {
    showsRobot: isShown,
    show: (isOn: boolean) => setShown(isOn ? elementId : null),
    /** Call it when the last new part is gone. The next ones stand out again. */
    forget: () => {
      if (isIdle && isShown) setShown(null);
    },
  };
}
