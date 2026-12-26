import type { CadAssembly, CadHold } from "@t3tools/contracts";

import { pieceId } from "./cadAssembly.ts";
import { holdsOf, namedBy } from "./cadHolds.ts";

/**
 * Why a new part cannot be held to a piece. Each of them could tie together or move what the user did not mean, or
 * nobody has seen what Onshape does then.
 */
export type NotHoldable =
  | "mates-not-read"
  | "no-such-piece"
  | "a-group"
  | "inside-a-group"
  | "not-shown"
  | "copy-of-a-pattern"
  | "in-a-mate-group"
  | "mates-not-known";

/** What a new part is held to, or why it cannot be. */
export const holdTargetOf = (
  { pieces, sources, mates }: Pick<CadAssembly, "pieces" | "sources" | "mates">,
  id: string,
): CadHold | NotHoldable => {
  const piece = pieces.find(({ path }) => pieceId(path) === id);
  if (piece === undefined) return "no-such-piece";
  if (piece.kind === "group") return "a-group";
  if (piece.path.length > 1) return "inside-a-group";
  const { shape, state, transform } = piece;
  if (state !== "shown" || transform === null || shape === null) return "not-shown";
  if (mates === undefined) return "mates-not-read";
  const isIt = (path: ReadonlyArray<string>) => pieceId(path) === id;
  if (mates.patterns.some(({ from }) => from.some(({ copies }) => copies.some(isIt))))
    return "copy-of-a-pattern";
  // Also in one that is off, because somebody can switch it on again.
  if (mates.features.some((one) => one._tag === "group" && namedBy(one).some(isIt)))
    return "in-a-mate-group";
  if (mates.notKnown.owners.some((owner) => owner.length === 0) || mates.notKnown.unread > 0)
    return "mates-not-known";
  // Of a mate in a module real Onshape never says whether it works, and that would rule out nearly everything.
  const { unconfirmed = [] } = holdsOf({ pieces, mates }).bodyOf(piece.path) ?? {};
  if (unconfirmed.some(({ owner }) => owner.length === 0)) return "mates-not-known";
  const { documentId, elementId, versionId, configuration } = sources[shape.source]!;
  const what = { documentId, elementId, versionId, configuration, partId: shape.partId };
  return { to: id, what };
};
