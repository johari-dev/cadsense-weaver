import { CadDrive } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { Whereabouts } from "../assembly/CadPlacedDrawing.ts";
import type { Box } from "../assembly/draftBodies.ts";

export function cited(group: CadDrive.Group) {
  return [...group.pieces, ...(group.gaps ?? []).map(({ to }) => to)];
}

// Shortest distance between the two world boxes, including diagonally separated boxes.
// Intersection only means the boxes cannot tell us how far apart the actual parts are.
function distance(a: Box, b: Box) {
  return Math.hypot(...a.min.map((low, i) => Math.max(0, low - b.max[i]!, b.min[i]! - a.max[i]!)));
}

export function positionGaps(groups: readonly CadDrive.Group[], locations: readonly Whereabouts[]) {
  const boxes = new Map(locations.map((box) => [box.id, box]));
  if (groups.some((group) => cited(group).some((id) => !boxes.has(id))))
    return Effect.fail(
      new CadDrive.DriveError({
        message: "A comparison part is missing from the drawing. Read the assembly again.",
      }),
    );

  const named = ({ id, name }: Whereabouts) => ({ id, name });
  return Effect.succeed(
    groups.flatMap(({ key, pieces, gaps }) =>
      (gaps ?? []).map(({ from, to }) => {
        const part = boxes.get(from)!;
        const target = boxes.get(to)!;
        const gap = distance(part, target);
        let nearest = part;
        let best = gap;
        for (const id of pieces) {
          const other = boxes.get(id)!;
          const d = distance(other, target);
          if (d < best) {
            nearest = other;
            best = d;
          }
        }
        const mm = Math.round(gap * 1_000_000) / 1_000;
        return {
          group: key,
          from: named(part),
          to: named(target),
          boxGapMm: Number.isFinite(mm) && mm > 0 ? mm : null,
          closerBox: nearest !== part && gap - best > 1e-6 ? named(nearest) : null,
        };
      }),
    ),
  );
}
