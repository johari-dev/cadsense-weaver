import type { CadPlace } from "@t3tools/contracts";
import { useRef, useState } from "react";

import { add, dot, subtract } from "../viewer/cadCamera";
import type { Vec3 } from "../viewer/cadViewerTypes";
import type { NewParts } from "./newParts";

/** Of the robot, as its front view shows them. */
export const DIRECTIONS = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
] as const satisfies ReadonlyArray<Vec3>;
export type Direction = 0 | 1 | 2;

const originOf = (place: CadPlace): Vec3 => [place[12]!, place[13]!, place[14]!];
const at = (place: CadPlace, [x, y, z]: Vec3): CadPlace => [...place.slice(0, 12), x, y, z, 1];
const moved = (place: CadPlace, direction: Direction, by: number) =>
  at(place, add(originOf(place), DIRECTIONS[direction], by));

/** A quarter turn, counterclockwise when the direction points at you, about a line through `middle`. */
const turned = (place: CadPlace, direction: Direction, middle: Vec3): CadPlace => {
  const [a, b] = [(direction + 1) % 3, (direction + 2) % 3] as [Direction, Direction];
  const turn = (vector: Vec3): Vec3 => {
    const next: [number, number, number] = [...vector];
    // Plus zero, or there would be a minus zero, which is not the same place to compare.
    next[a] = 0 - vector[b];
    next[b] = vector[a] + 0;
    return next;
  };
  const column = (from: number): Vec3 => [place[from]!, place[from + 1]!, place[from + 2]!];
  const axes = [0, 4, 8].flatMap((from) => [...turn(column(from)), 0]);
  return at([...axes, 0, 0, 0, 1], add(middle, turn(subtract(originOf(place), middle))));
};

/** What the user typed, in millimeters. Null for anything else, and for more than Onshape could mean. */
export const millimetersIn = (text: string) => {
  const number = /^\s*([+-−]?\d*(?:[.,]\d*)?)\s*(?:mm)?\s*$/.exec(text)?.[1];
  if (number === undefined || !/\d/.test(number)) return null;
  const value = Number(number.replace("−", "-").replace(",", "."));
  return Number.isFinite(value) && Math.abs(value) < 100_000 ? value : null;
};

interface Moving {
  readonly id: string;
  /** Where its middle was when the user picked it, from which the numbers count. */
  readonly from: Vec3;
  readonly direction: Direction;
  /** Where the user holds it, which is not saved yet. */
  readonly dragged: CadPlace | null;
  /** Where the last edit puts it, until the server has answered. */
  readonly saving: CadPlace | null;
}

/** Where the middle of a part is. `own` is how it lies in its shape's file, which has it around its middle. */
const middleAt = (place: CadPlace, own: ReadonlyArray<number>): Vec3 => {
  const [x, y, z] = [own[12]!, own[13]!, own[14]!];
  const along = (row: number) =>
    place[row]! * x + place[4 + row]! * y + place[8 + row]! * z + place[12 + row]!;
  return [along(0), along(1), along(2)];
};

/** One picked new part that the user can move. Every edit is refused if somebody else has moved it meanwhile. */
export function useMovePart(
  newParts: Pick<NewParts, "move">,
  picked: { readonly part: NewParts["parts"][number]; readonly own: ReadonlyArray<number> } | null,
) {
  const [moving, setMoving] = useState<Moving | null>(null);
  /** Counts the edits, because only the last one may let go of its place. */
  const last = useRef(0);
  const id = picked?.part.placedId ?? null;
  if (id === null && moving !== null) setMoving(null);
  if (picked !== null && moving?.id !== id) {
    const from = middleAt(picked.part.place, picked.own);
    const { placedId } = picked.part;
    setMoving({ id: placedId, from, direction: 2, dragged: null, saving: null });
  }
  if (picked === null || moving === null || moving.id !== id) return null;

  const { part, own } = picked;
  const { direction, from } = moving;
  /** Of this part only, because the user can have picked another one since. */
  const change = (fields: Partial<Moving>) =>
    setMoving((now) => (now?.id === id ? { ...now, ...fields } : now));
  const place = moving.dragged ?? moving.saving ?? part.place;
  /** `seen` is where the user saw it before. Refused, it goes back to where the list has it, which says why. */
  const save = (seen: CadPlace, next: CadPlace, along = direction) => {
    const nth = (last.current += 1);
    change({ direction: along, dragged: null, saving: next });
    void newParts.move(part.placedId, seen, next).then(() => {
      if (nth === last.current) change({ saving: null });
    });
  };
  /** How far the middle of a part at `at` is from where it was picked, in meters. */
  const byOf = (at: CadPlace, along: Direction) =>
    dot(subtract(middleAt(at, own), from), DIRECTIONS[along]);
  return {
    id: part.placedId,
    place,
    middleOf: (at: CadPlace) => middleAt(at, own),
    direction,
    by: (along: Direction) => byOf(place, along),
    setDirection: (next: Direction) => change({ direction: next }),
    /** So far from where it was picked. `seen` is where it was when the user began to type. */
    moveTo: (seen: CadPlace, to: number) => {
      const by = to - byOf(seen, direction);
      if (Math.abs(by) > 1e-9) save(seen, moved(seen, direction, by));
    },
    nudge: (along: Direction, step: number) => {
      if (moving.dragged === null) save(place, moved(place, along, step), along);
    },
    /** While the user drags it from `start`. Not saved before `drop`. */
    drag: (along: Direction, start: CadPlace, pulled: number) =>
      change({ direction: along, dragged: moved(start, along, pulled) }),
    drop: (along: Direction, start: CadPlace, pulled: number) =>
      pulled === 0 ? change({ dragged: null }) : save(start, moved(start, along, pulled), along),
    /** Lets go of it where it was before the drag. */
    cancel: () => change({ dragged: null }),
    turn: () => save(place, turned(place, direction, middleAt(place, own))),
  };
}
export type MovePart = NonNullable<ReturnType<typeof useMovePart>>;
