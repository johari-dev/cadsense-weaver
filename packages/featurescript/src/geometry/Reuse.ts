import * as NodeUtil from "node:util";
import type { SavedCuts } from "../builtins/cuts.ts";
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

/**
 * One feature, one rebuild. Always run the feature and resolve its picks and bounds afresh.
 * Only the geometric step may be kept. It must read just the supplied parameters and bodies,
 * and only replace those bodies or append new ones, preserving history. Compare the input
 * bodies' entities and history by identity in iteration order. Transient ids alone can refer
 * to different shapes on an edit.
 */
export class GeometryReuse {
  readonly built: SavedGeometry[] = [];
  private readonly previous: readonly SavedGeometry[];

  constructor(previous: readonly SavedGeometry[] = []) {
    this.previous = previous;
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
    if (
      old &&
      old.next === before.next &&
      identical(old.id, id) &&
      identical(old.selection, selection) &&
      identical(old.inputs, inputs) &&
      NodeUtil.isDeepStrictEqual(old.parameters, parameters)
    ) {
      this.built.push(old);
      const { changes, removed } = old;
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
