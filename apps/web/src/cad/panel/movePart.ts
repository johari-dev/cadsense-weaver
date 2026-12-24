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
export const moved = (place: CadPlace, direction: Direction, by: number) =>
  at(place, add(originOf(place), DIRECTIONS[direction], by));

/** A quarter turn, counterclockwise when the direction points at you, about a line through `middle`. */
export const turned = (place: CadPlace, direction: Direction, middle: Vec3): CadPlace => {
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
  /** Where its middle was when the user picked it, from which the number counts. */
  readonly from: Vec3;
  readonly direction: Direction;
  /** Where it is while the user drags it, and until the server has it there. */
  readonly place: CadPlace | null;
}

/**
 * One picked new part that the user can move. `own` is how it lies in its shape's file, which has every part
 * around its middle.
 */
export function useMovePart(
  newParts: Pick<NewParts, "edit">,
  picked: { readonly part: NewParts["parts"][number]; readonly own: ReadonlyArray<number> } | null,
) {
  const [moving, setMoving] = useState<Moving | null>(null);
  /** Counts the moves, because only the last one may let go of the place. */
  const last = useRef(0);
  const middleAt = (place: CadPlace, own: ReadonlyArray<number>): Vec3 => {
    const [x, y, z] = [own[12]!, own[13]!, own[14]!];
    const [px, py, pz] = [0, 1, 2].map(
      (row) => place[row]! * x + place[4 + row]! * y + place[8 + row]! * z + place[12 + row]!,
    ) as [number, number, number];
    return [px, py, pz];
  };
  const id = picked?.part.placedId ?? null;
  if (id === null && moving !== null) setMoving(null);
  if (picked !== null && moving?.id !== id) {
    const from = middleAt(picked.part.place, picked.own);
    setMoving({ id: picked.part.placedId, from, direction: 2, place: null });
  }
  if (picked === null || moving === null || moving.id !== id) return null;

  const { part, own } = picked;
  const { direction, from } = moving;
  const place = moving.place ?? part.place;
  const middle = middleAt(place, own);
  const save = (next: CadPlace) => {
    const nth = (last.current += 1);
    setMoving((now) => now && { ...now, place: next });
    const move = { _tag: "move", placedId: part.placedId, place: next } as const;
    // Refused, it goes back to where somebody else has put it, and the list says why.
    void newParts.edit([move]).then(() => {
      if (nth === last.current) setMoving((now) => now && { ...now, place: null });
    });
  };
  /** How far its middle is from where it was picked, in meters. */
  const by = (along: Direction) => dot(subtract(middle, from), DIRECTIONS[along]);
  return {
    place,
    middle,
    direction,
    by: by(direction),
    setDirection: (next: Direction) => setMoving({ ...moving, direction: next }),
    /** So far from where it was picked. */
    moveTo: (to: number) => save(moved(place, direction, to - by(direction))),
    nudge: (along: Direction, step: number) => {
      if (along !== direction) setMoving({ ...moving, direction: along });
      save(moved(place, along, step));
    },
    /** While the user drags it. Not saved before `drop`. */
    drag: (along: Direction, start: CadPlace, pulled: number) =>
      setMoving({ ...moving, direction: along, place: moved(start, along, pulled) }),
    drop: () => {
      if (moving.place !== null) save(moving.place);
    },
    turn: () => save(turned(place, direction, middle)),
  };
}
export type MovePart = NonNullable<ReturnType<typeof useMovePart>>;
