import type {
  CadDraftDrawing,
  CadLocalResult,
  CadLocalRebuild,
  CadAssembly,
  CadDraft,
  CadPartStudioRef,
  CadModelHeader,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { solvePositions } from "../mates/solvePositions.ts";
import type { BuildRequest } from "./workerMessages.ts";
import type { BuiltPartly } from "./buildDraft.ts";

/** The full mapping stays on the server for a later Send. */
export type SizePicture = NonNullable<CadLocalRebuild["afterSend"]> &
  Pick<CadDraftDrawing, "partModelId" | "replacements"> & {
    readonly positions?: CadAssembly["pieces"];
    readonly partly?: NonNullable<CadLocalResult["partly"]>;
  };

/** An immutable drawing base, separate from the current draft and from Send. */
interface Studio {
  readonly source: CadPartStudioRef;
  readonly account: NonNullable<CadDraft["manifest"]>["accountId"];
  readonly studio: string;
  readonly request: NonNullable<BuildRequest["original"]>;
  readonly tables: CadDraft["variableStudios"];
  readonly visible: { modelId: string | null };
}

export type OriginalAssembly = Studio & {
  readonly assembly: CadAssembly;
  readonly shapes: readonly string[];
  readonly index: number;
  readonly robot: string;
};
export type OriginalPicture = OriginalAssembly | (Studio & { readonly assembly: null });
export type StudioPicture = NonNullable<CadLocalRebuild["partPicture"]> &
  Pick<SizePicture, "modelId" | "draftRevision" | "partly">;
export type Picture = SizePicture | StudioPicture;

/** Substitute all visible occurrences from the complete worker file. An ambiguous
 * mapping must not silently leave the old body behind. */
export const placePicture = (
  { assembly, index, shapes }: OriginalAssembly,
  { made, centers, baseCenters }: Omit<BuiltPartly, "file">,
  header: CadModelHeader,
) => {
  const moved = solvePositions(assembly, index, made, centers ?? [], baseCenters ?? []);
  if (!moved) return null;
  const parts = new Set(header.parts.map((p) => p.partId));
  const byId = new Map(made.map((p) => [p.syncedPartId, p.partId]));
  if (
    parts.size !== header.parts.length ||
    made.some(
      (p) =>
        !p.syncedPartId ||
        !parts.has(p.partId) ||
        (p.syncedPartId !== p.partId && parts.has(p.syncedPartId)),
    )
  )
    return null;
  const places = new Map(moved.map((p) => [p.id, p.place]));
  const pieces = [];
  let replaced = false;
  const replacements = [];
  for (const original of assembly.pieces) {
    const transform = places.get(pieceId(original.path));
    const piece = transform ? { ...original, transform } : original;
    if (piece.shape?.source !== index || piece.state !== "shown") {
      pieces.push(piece);
      continue;
    }
    const partId = byId.get(piece.shape.partId) ?? piece.shape.partId;
    if (!piece.transform || !parts.has(partId)) return null;
    replacements.push({ id: pieceId(piece.path), partId });
    replaced ||= byId.has(piece.shape.partId);
    pieces.push({ ...piece, shape: { source: shapes.length, partId } });
  }
  if (!replacements.length || (made.length && !replaced)) return null;
  return { pieces, moved, replacements };
};

/** Both ids cover the complete file, including bodies omitted from the change list
 * and the transforms of every occurrence in the assembled drawing. */
export const originalPicture = (
  original: { studio: string; robot: string },
  built: {
    studio: string;
    robot: string | null;
    sameInputs: boolean;
    made: readonly unknown[];
    moved: readonly unknown[];
  },
) =>
  built.sameInputs &&
  !built.made.length &&
  !built.moved.length &&
  original.studio === built.studio &&
  original.robot === built.robot;

type Draw = (current: () => boolean) => Effect.Effect<void>;

/** Interrupting the synchronous engine loses its prepared history. Finish the
 * short pass in flight and skip straight to the latest request. */
export const latestPicture = Effect.fnUntraced(function* () {
  const scope = yield* Effect.scope;
  let running: Fiber.Fiber<void> | undefined;
  let latest: Draw | undefined;
  const drain = Effect.gen(function* () {
    while (latest) {
      const draw = latest;
      yield* draw(() => latest === draw);
      if (latest === draw) latest = undefined;
    }
    running = undefined;
  });
  const submit = Effect.fn("CadLocalRebuilds.submitPicture")(function* (draw: Draw) {
    latest = draw;
    if (!running) running = yield* Effect.forkIn(Effect.interruptible(drain), scope);
  });
  const stop = Effect.suspend(() => {
    latest = undefined;
    const old = running;
    running = undefined;
    return old ? Fiber.interrupt(old) : Effect.void;
  });
  return { submit, stop };
});
