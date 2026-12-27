// oxlint-disable-next-line effecttsgo/node-builtin-import -- short content identifiers for local picks
import * as NodeCrypto from "node:crypto";
import type { CadAssembly, CadPlacing } from "@t3tools/contracts";
import { combined, pieceId } from "@t3tools/shared/cadAssembly";
import { holdsOf, mateId } from "@t3tools/shared/cadHolds";
import * as Schema from "effect/Schema";

import type { MateGeometry } from "../assembly/CadPlacedDrawing.ts";
import { boxAt } from "../assembly/draftBodies.ts";
import { matePose, type MateFit } from "./matePose.ts";
import { dot } from "./vectors.ts";

const End = Schema.Struct({
  id: Schema.String,
  pick: Schema.String,
  second: Schema.optionalKey(Schema.String),
});
export const MatePreview = Schema.Struct({
  kind: Schema.Literals(["fastened", "revolute", "slider"]),
  move: End,
  onto: End,
  flip: Schema.optionalKey(Schema.Boolean),
  offsetMm: Schema.optionalKey(Schema.Finite),
  rangeMm: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite])),
});
export type MatePreview = typeof MatePreview.Type;

/** Pick codes are good for the shape and pose that were described, never just a face number. */
export function mateChoices(assembly: CadAssembly, id: string, geometry: MateGeometry) {
  const { pieces } = assembly;
  // Onshape's saved frames belong to the synced body, never its replacement in the draft.
  const mates = geometry.draft?.replaced ? undefined : assembly.mates;
  const connectors = mates
    ? holdsOf({ pieces, mates }).active.flatMap((feature) =>
        feature._tag !== "mate" || feature.state !== "ok"
          ? []
          : feature.ends.flatMap(({ path, frame }, side) =>
              frame && pieceId(path) === id
                ? [
                    {
                      kind: "connector" as const,
                      name: feature.name,
                      id: mateId(feature),
                      side,
                      ...frame,
                    },
                  ]
                : [],
            ),
      )
    : [];
  const choices = [...connectors, ...geometry.targets];
  const stamp = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        assembly.ref,
        id,
        geometry.modelId,
        geometry.draft,
        geometry.placingRevision,
        geometry.place,
        geometry.transform,
        choices,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  return choices.map((seat, index) => ({ pick: `${stamp}-${index + 1}`, seat }));
}

/** The preview moves exactly one loose part. Never treat an unknown joint as a free part. */
const canMove = (assembly: CadAssembly, placing: CadPlacing, id: string) => {
  if (placing.parts.some((part) => part.hold?.to === id)) return false;
  const placed = placing.parts.find((one) => one.placedId === id);
  if (placed) return !placed.hold;
  const { mates, pieces } = assembly;
  if (!mates || mates.notKnown.unread || mates.notKnown.owners.some((path) => path.length === 0))
    return false;
  if (
    mates.patterns.some(
      (pattern) =>
        !pattern.isOff &&
        pattern.from.some(({ seed, copies }) =>
          [seed, ...copies].some((path) => pieceId(path) === id),
        ),
    )
  )
    return false;
  const holds = holdsOf({ pieces, mates });
  if (holds.active.some((feature) => feature._tag === "other" && feature.names === null))
    return false;
  return holds.unnamed.some(
    (piece) =>
      piece.kind === "part" &&
      piece.state === "shown" &&
      piece.path.length === 1 &&
      piece.path[0] === id,
  );
};

export function previewMate(
  assembly: CadAssembly,
  placing: CadPlacing,
  request: MatePreview,
  moving: MateGeometry,
  fixed: MateGeometry,
) {
  const { move, onto, kind, offsetMm = 0, flip = false, rangeMm } = request;
  if (
    moving.modelId !== fixed.modelId ||
    moving.draft?.draftRevision !== fixed.draft?.draftRevision ||
    moving.draft?.exact !== fixed.draft?.exact
  )
    return "changed";
  if (move.id === onto.id) return "same";
  if (!canMove(assembly, placing, move.id)) return "held";
  const from = mateChoices(assembly, move.id, moving);
  const to = mateChoices(assembly, onto.id, fixed);
  const a = from.find((one) => one.pick === move.pick)?.seat;
  const b = to.find((one) => one.pick === onto.pick)?.seat;
  if (!a || !b) return "changed";
  if (a.kind === "rim" || b.kind === "rim") return "direction";
  const offset = offsetMm / 1000;
  if (rangeMm && kind !== "slider") return "range";
  let fit: MateFit = { kind, offset, flip };
  if (move.second !== undefined || onto.second !== undefined) {
    const c = from.find((one) => one.pick === move.second)?.seat;
    const d = to.find((one) => one.pick === onto.second)?.seat;
    if (
      kind !== "fastened" ||
      a.kind !== "hole" ||
      b.kind !== "hole" ||
      c?.kind !== "hole" ||
      d?.kind !== "hole" ||
      dot(a.z, c.z) < 1 - 1e-6 ||
      dot(b.z, d.z) < 1 - 1e-6
    )
      return "pair";
    fit = { kind, offset, flip, pair: { from: c.at, to: d.at } };
  } else if (rangeMm) {
    fit = { kind: "slider", offset, flip, range: [rangeMm[0] / 1000, rangeMm[1] / 1000] };
  }
  const pose = matePose(moving.place, a, b, fit);
  if (!pose) return fit.kind === "fastened" && fit.pair ? "pair" : rangeMm ? "range" : "invalid";
  const transform = combined(pose.delta, moving.transform);
  const tooWide =
    (a.kind === "shaft" && b.kind === "hole" && a.radius > b.radius + 1e-6) ||
    (b.kind === "shaft" && a.kind === "hole" && b.radius > a.radius + 1e-6);
  return { pose, transform, tooWide, box: boxAt(transform, moving.bounds) };
}
