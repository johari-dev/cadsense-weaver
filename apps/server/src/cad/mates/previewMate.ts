// oxlint-disable-next-line effecttsgo/node-builtin-import -- short content identifiers for local picks
import * as NodeCrypto from "node:crypto";
import { type CadAssembly, CadDraftMate, type CadPlacing } from "@t3tools/contracts";
import { combined, pieceId } from "@t3tools/shared/cadAssembly";
import { holdsOf, mateId } from "@t3tools/shared/cadHolds";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { MateGeometry } from "../assembly/CadPlacedDrawing.ts";
import { boxAt } from "../assembly/draftBodies.ts";
import { rigidPlace } from "../assembly/rigidPlace.ts";
import { sameJson } from "../mirror/featureList.ts";
import { matePose, type MateFit } from "./matePose.ts";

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
const canMove = (
  assembly: CadAssembly,
  placing: Pick<CadPlacing, "parts" | "mates">,
  id: string,
  onto: string,
) => {
  if (placing.mates?.some((m) => m.move.id === id || m.onto.id === id || m.move.id === onto))
    return false;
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

const asEnd = Schema.decodeUnknownOption(CadDraftMate.fields.move);

/** Use the same solver for the preview, the local edit and the frozen Send. */
function solveMate({
  move,
  onto,
  kind,
  flip,
  offsetMm,
  rangeMm,
}: Omit<CadDraftMate, "mateId" | "place">) {
  const offset = offsetMm / 1000;
  if (rangeMm && kind !== "slider") return "range";
  let fit: MateFit = { kind, offset, flip };
  if (move.second || onto.second) {
    const parallel = ({ target, second }: CadDraftMate["move"]) =>
      target.kind === "hole" &&
      second &&
      target.z.reduce((sum, n, i) => sum + n * second.z[i]!, 0) >= 1 - 1e-6;
    if (kind !== "fastened" || !move.second || !onto.second || !parallel(move) || !parallel(onto))
      return "pair";
    fit = { kind, offset, flip, pair: { from: move.second.at, to: onto.second.at } };
  } else if (rangeMm) {
    fit = { kind: "slider", offset, flip, range: [rangeMm[0] / 1000, rangeMm[1] / 1000] };
  }
  const pose = matePose(move.place, move.target, onto.target, fit);
  return pose ?? (fit.kind === "fastened" && fit.pair ? "pair" : rangeMm ? "range" : "invalid");
}

/** Check the preview again when storing it or taking it for Send. This is not the
 * geometry check on the branch, where the two bodies may have changed shape. */
export function mateProblem(
  assembly: CadAssembly,
  placing: Pick<CadPlacing, "parts" | "mates">,
  mate: Omit<CadDraftMate, "mateId">,
) {
  const { move, onto, robotAt } = mate;
  if (assembly.ref.microversionId !== robotAt) return "places-changed";
  for (const end of [move, onto]) {
    const part = placing.parts.find((p) => p.placedId === end.id);
    const piece = assembly.pieces.find((p) => pieceId(p.path) === end.id);
    const place =
      part?.place ??
      (piece?.kind === "part" && piece.state === "shown" && piece.shape ? piece.transform : null);
    if (!rigidPlace(end.place) || !sameJson(place, end.place)) return "places-changed";
  }
  if (move.id === onto.id || !canMove(assembly, placing, move.id, onto.id)) return "not-holdable";
  const pose = solveMate(mate);
  return typeof pose !== "string" && sameJson(pose.place, mate.place) ? null : "not-holdable";
}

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
  if (!canMove(assembly, placing, move.id, onto.id)) return "held";
  const resolve = ({ id, pick, second }: MatePreview["move"], geometry: MateGeometry) => {
    const choices = mateChoices(assembly, id, geometry);
    const target = choices.find((one) => one.pick === pick)?.seat;
    if (!target) return "changed";
    if (target.kind === "rim") return "direction";
    const other = choices.find((one) => one.pick === second)?.seat;
    if (second !== undefined && other?.kind !== "hole") return "pair";
    const { name, place } = geometry;
    const end = asEnd({ id, name, place, target, ...(other && { second: other }) });
    return Option.isSome(end) ? end.value : "invalid";
  };
  const left = resolve(move, moving);
  if (typeof left === "string") return left;
  const right = resolve(onto, fixed);
  if (typeof right === "string") return right;
  const proposal = {
    kind,
    offsetMm,
    flip,
    move: left,
    onto: right,
    robotAt: assembly.ref.microversionId,
    ...(rangeMm && { rangeMm }),
  };
  const pose = solveMate(proposal);
  if (typeof pose === "string") return pose;
  const transform = combined(pose.delta, moving.transform);
  const [a, b] = [left.target, right.target];
  const tooWide =
    (a.kind === "shaft" && b.kind === "hole" && a.radius > b.radius + 1e-6) ||
    (b.kind === "shaft" && a.kind === "hole" && b.radius > a.radius + 1e-6);
  return {
    mate: { ...proposal, place: pose.place },
    pose,
    transform,
    tooWide,
    box: boxAt(transform, moving.bounds),
  };
}
