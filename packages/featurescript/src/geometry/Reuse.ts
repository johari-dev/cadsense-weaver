import * as NodeUtil from "node:util";
import type { SavedCuts } from "../builtins/cuts.ts";
import { identical as sameValue } from "../runtime/ModelContext.ts";
import type { Entity, GeometryState, Origin } from "./Model.ts";
import type { Oc } from "./occt.ts";
import type { SketchEntity, SketchPlane, Vec3 } from "./Sketch.ts";

export const matrixOf = (trsf: InstanceType<Oc["gp_Trsf"]>) => [
  trsf.ScaleFactor(),
  ...[1, 2, 3].flatMap((row) => [1, 2, 3, 4].map((column) => trsf.Value(row, column))),
];

type Resolved =
  | {
      sketch: SketchPlane;
      solved: readonly SketchEntity[];
      cuts: readonly Vec3[];
      onRegion: boolean;
    }
  | { extrude: Vec3; start: number; end: number; transform: number[] | null }
  | { revolve: Vec3; origin: Vec3; from: number; to: number }
  | { pattern: string[]; transforms: number[][]; copy: boolean }
  | { faces: string[]; transforms: number[][]; copy: boolean }
  | { boolean: string; tools: number }
  | { move: number[] }
  | { fillet: number };

type Input = Entity | readonly Origin[] | readonly string[] | undefined;

export interface SavedGeometry {
  readonly id: readonly string[];
  readonly parameters: Resolved;
  readonly next: number;
  readonly selection: readonly Entity[];
  readonly inputs: readonly Input[];
  readonly removed: readonly string[];
  readonly changes: GeometryState;
  readonly cuts?: SavedCuts;
}

// replaceBodies removes consumed entities, then appends results, even those keeping their ids.
// History maps only grow. Keep just the writes so an edit to another part survives a hit.
function writes<T>(before: ReadonlyMap<string, T>, after: ReadonlyMap<string, T>) {
  const result = new Map<string, T>();
  if (before !== after)
    for (const [id, value] of after) if (before.get(id) !== value) result.set(id, value);
  return result;
}

function apply<T>(
  current: ReadonlyMap<string, T>,
  changes: ReadonlyMap<string, T>,
  removed: readonly string[] = [],
) {
  if (!removed.length && !changes.size) return current;
  const result = new Map(current);
  for (const id of removed) result.delete(id);
  for (const [id, value] of changes) result.set(id, value);
  return result;
}

const identical = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);

// setProperty copies the body even when the feature writes the same name
// and appearance again. Require every other field, including the kernel shape,
// to be shared. History and the actual picked edges still match by identity.
function sameInput(now: Input, was: Input): boolean {
  if (now === was) return true;
  if (!now || !was || !("type" in now) || !("type" in was)) return false;
  if (now.type !== "BODY" || now.shape !== was.shape) return false;
  const keys = Object.keys(now) as (keyof Entity)[];
  return (
    keys.length === Object.keys(was).length &&
    keys.every(
      (key) => key === "properties" || (Object.hasOwn(was, key) && Object.is(now[key], was[key])),
    ) &&
    sameValue([...now.properties], [...was.properties])
  );
}

/**
 * A failed or inserted feature can shift every later allocation. Start at an operation
 * with no geometry inputs (e.g. a sketch on a fixed plane). Continue only through its
 * own outputs: every selected entity and every history entry must be the copy we made
 * from that exact input in this rebuild, with the same offset. Mixed ranges miss.
 */
export class ShiftedGeometry {
  private readonly copies = new WeakMap<object, { source: object; offset: number }>();

  replay(old: SavedGeometry, next: number, selection: readonly Entity[], inputs: readonly Input[]) {
    const offset = next - old.next;
    const matches = (now: readonly Input[], was: readonly Input[]) =>
      now.length === was.length &&
      now.every((item, i) => {
        if (item === undefined) return was[i] === undefined;
        const copy = this.copies.get(item);
        return copy?.offset === offset && copy.source === was[i];
      });
    if (!matches(selection, old.selection) || !matches(inputs, old.inputs)) return;

    // Only transient geometry IDs move. Feature IDs, sketch entity names and the
    // kernel shapes themselves stay put. Creation order moves with the allocation.
    const move = (id: string) => `T${Number(id.slice(1)) + offset}`;
    const ids = (from: readonly string[]) => from.map(move);
    const translated = <T extends object>(map: ReadonlyMap<string, T>, change: (item: T) => T) => {
      const result = new Map<string, T>();
      for (const [key, source] of map) {
        const copy = change(source);
        this.copies.set(copy, { source, offset });
        result.set(move(key), copy);
      }
      return result;
    };
    const { changes } = old;
    return {
      ...old,
      selection,
      inputs,
      next,
      removed: ids(old.removed),
      changes: {
        next: changes.next + offset,
        entities: translated(changes.entities, (e) => ({
          ...e,
          id: move(e.id),
          body: move(e.body),
          order: e.order + offset,
        })),
        origins: translated(changes.origins, (origins) =>
          origins.map((origin) => ({ ...origin, from: ids(origin.from) })),
        ),
        lineage: translated(changes.lineage, ids),
        continued: translated(changes.continued, ids),
      },
    };
  }
}

/**
 * One feature, one rebuild. Always run the feature and resolve its picks and bounds afresh.
 * Only the geometric step may be kept. It must read just the supplied parameters and bodies,
 * and only replace those bodies or append new ones, preserving history. Compare the input
 * bodies' entities and history in order, allowing equal property writes. Transient ids can refer
 * to different shapes on an edit.
 */
export class GeometryReuse {
  readonly built: SavedGeometry[] = [];
  private readonly previous: readonly SavedGeometry[];

  private readonly shifted: ShiftedGeometry;

  constructor(previous: readonly SavedGeometry[] = [], shifted = new ShiftedGeometry()) {
    this.previous = previous;
    this.shifted = shifted;
  }

  start(
    before: GeometryState,
    id: readonly string[],
    selection: readonly Entity[],
    parameters: Resolved,
  ) {
    const bodies = new Set(selection.map((entity) => entity.body));
    const inputs: Input[] = [];
    if (bodies.size)
      for (const entity of before.entities.values())
        if (bodies.has(entity.body))
          inputs.push(
            entity,
            before.origins.get(entity.id),
            before.lineage.get(entity.id),
            before.continued.get(entity.id),
          );
    const old = this.previous[this.built.length];
    let match: SavedGeometry | undefined;
    if (old && identical(old.id, id) && NodeUtil.isDeepStrictEqual(old.parameters, parameters)) {
      if (old.next !== before.next)
        match = this.shifted.replay(old, before.next, selection, inputs);
      else if (
        identical(old.selection, selection) &&
        inputs.length === old.inputs.length &&
        inputs.every((input, i) => sameInput(input, old.inputs[i]))
      )
        match = old;
    }
    if (match) {
      this.built.push(match);
      const { changes, removed } = match;
      return {
        kept: {
          next: changes.next,
          entities: apply(before.entities, changes.entities, removed),
          origins: apply(before.origins, changes.origins),
          lineage: apply(before.lineage, changes.lineage),
          continued: apply(before.continued, changes.continued),
        },
      };
    }
    return {
      cuts: old?.cuts,
      save: (after: GeometryState, cuts?: SavedCuts) => {
        const removed: string[] = [];
        for (const [id, entity] of before.entities)
          if (after.entities.get(id) !== entity) removed.push(id);
        this.built.push({
          id,
          parameters,
          next: before.next,
          selection,
          inputs,
          removed,
          ...(cuts?.size && { cuts }),
          changes: {
            next: after.next,
            entities: writes(before.entities, after.entities),
            origins: writes(before.origins, after.origins),
            lineage: writes(before.lineage, after.lineage),
            continued: writes(before.continued, after.continued),
          },
        });
      },
    };
  }
}
