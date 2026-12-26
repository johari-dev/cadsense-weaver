import { type CadShapeSource, type CadThreadInput, CadRequestError } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import * as CadPlacedDrawing from "../assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "../assembly/CadPlacedParts.ts";
import { placeOf } from "../assembly/readAssembly.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { sameJson } from "../mirror/featureList.ts";
import { DriveError } from "./study.ts";

const storageFailed = () => new CadRequestError({ reason: "storage-failed" });

/** Local evidence only. Never learn a tab version or fetch a missing shape here. */
export const makeDriveParts = Effect.gen(function* () {
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const placed = yield* CadPlacedParts.CadPlacedParts;
  const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const digest = yield* Digest.Digest;
  const hash = (value: unknown) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(JSON.stringify(value)))
      .pipe(Effect.mapError(storageFailed));

  const snapshot = Effect.fn("CadDrives.snapshot")(function* (
    input: CadThreadInput,
    redraw = false,
  ) {
    const placing = yield* placed.read(input);
    const draft = placing.parts.some(({ part }) => part._tag === "draft")
      ? yield* rebuilds.rebuild(input).pipe(Effect.orElseSucceed(() => null))
      : null;
    // A local-only robot may not have a drawing yet, particularly after restart.
    if (redraw && placing.parts.length) yield* drawing.draw(input);
    const { assembly, revision } = yield* assemblies.read(input);
    const from = yield* assemblies.readFrom(input);
    const status = Option.getOrNull(yield* assemblies.status(input).pipe(Stream.runHead));
    if (
      !status ||
      !from ||
      !sameJson(from.ref, assembly.ref) ||
      !sameJson(status.ref, assembly.ref) ||
      !sameJson(placing.on, placeOf(assembly)) ||
      status.revision !== revision ||
      status.isLoading ||
      status.isDrawingBroken ||
      (status.robot
        ? !status.robot.isWhole || status.robot.revision !== revision
        : status.shapes.includes("ready"))
    )
      return yield* new DriveError({
        message: "The current robot is not ready. Read the robot again before checking its drive.",
      });

    const parts = new Map<string, unknown>();
    const names = new Map<string, string>();
    const missing = new Set(status.robot?.missing);
    // A tab may depend on another tab. Compare the actual model hash too. Without a
    // known tab version keep the stricter document version. Linked parts are pinned.
    const own = new Map<string, unknown>();
    const sourceKey = ({ elementId, configuration }: CadShapeSource) =>
      JSON.stringify([elementId, configuration]);
    for (const [index, source] of assembly.sources.entries()) {
      if (
        source.versionId !== null ||
        status.shapes[index] !== "ready" ||
        source.documentId !== assembly.ref.documentId
      )
        continue;
      const model = yield* assemblies.shapeOf({ ...input, source });
      if (model)
        own.set(sourceKey(source), [
          source.documentId,
          source.elementId,
          source.configuration,
          from.tabs.get(source.elementId) ?? ["document", source.microversionId],
          model,
        ]);
    }
    const sourceOf = (source: CadShapeSource) =>
      source.versionId !== null
        ? source
        : source.documentId === assembly.ref.documentId
          ? own.get(sourceKey(source))
          : undefined;
    for (const part of assembly.pieces) {
      const id = pieceId(part.path);
      if (
        part.kind !== "part" ||
        part.state !== "shown" ||
        !part.transform ||
        !part.shape ||
        status.shapes[part.shape.source] !== "ready" ||
        missing.has(id)
      )
        continue;
      const source = assembly.sources[part.shape.source];
      const shape = source && sourceOf(source);
      if (shape) {
        parts.set(id, ["synced", part.path, part.transform, shape, part.shape.partId]);
        names.set(id, part.name);
      }
    }

    // A damaged draft cannot vouch for any of its bodies. Independent parts still count.
    const local = draft
      ? yield* drawing.inDraft({
          ...input,
          parts: placing.parts,
          draftRevision: draft.draftRevision,
        })
      : { parts: placing.parts.filter(({ part }) => part._tag === "known"), isWhole: false };
    const drawn = new Map(status.robot?.placed.map(({ placedId, own }) => [placedId, own]));
    for (const { part, place, placedId, name } of local.parts) {
      const transform = drawn.get(placedId);
      if (!transform || missing.has(placedId)) continue;
      if (part._tag === "known") {
        const source = sourceOf(part.source);
        if (source) parts.set(placedId, ["placed", place, transform, source, part.partId]);
      } else if (local.isWhole && draft?.modelId && !draft.stop) {
        parts.set(placedId, ["draft", place, transform, part, draft.modelId]);
      }
      if (parts.has(placedId)) names.set(placedId, name);
    }

    const key = yield* hash([input.threadId, placing.on]);
    // Every edit invalidates writers, even if the user moved a part back. A fresh
    // read compares just the evidence for each group to decide what remains true.
    const cad = yield* hash([
      key,
      revision,
      assembly.ref,
      placing.revision,
      draft?.draftRevision,
      [...parts],
    ]);
    return {
      key,
      cad,
      parts,
      names,
      placements: placing.parts,
    };
  });
  return { hash, snapshot };
});
