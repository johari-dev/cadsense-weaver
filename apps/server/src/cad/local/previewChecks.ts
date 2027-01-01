// oxlint-disable-next-line effecttsgo/node-builtin-import -- content keys, as for the original model
import * as NodeCrypto from "node:crypto";

import type { CadDraft, CadLocalResult } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { BuildRequest } from "./workerMessages.ts";

type Original = Pick<BuildRequest, "features" | "variables" | "mayFail" | "sketchText" | "onshape">;
type PartialModel = NonNullable<CadLocalResult["partly"]>;
const records = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    same: Schema.Array(Schema.String),
    differs: Schema.Array(Schema.String),
  }),
);
const digest = (input: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");

/** Agreement concerns only this exact input and output. A disagreement bars any
 * of the unseen custom features from being assumed independent of the edited sizes. */
function keysFor(draft: CadDraft, original: Original, engine: string, partly: PartialModel) {
  const source = draft.manifest?.source;
  if (!source) return null;
  if (partly.bodyPreview && !draft.variableChanges.length) {
    const exact = digest([engine, source, draft.workingFeatures, partly.modelId]);
    return { exact, risks: [exact] };
  }
  if (!draft.variableChanges.length) return null;
  const omitted = new Set(
    partly.features.filter((f) => f.status === "NOT_BUILT").map((f) => f.featureId),
  );
  const risks = draft.workingFeatures.flatMap(({ featureId, namespace, featureType }) =>
    namespace && omitted.has(featureId)
      ? draft.variableChanges.map(({ elementId, name }) =>
          digest([source.documentId, source.elementId, namespace, featureType, elementId, name]),
        )
      : [],
  );
  if (!risks.length && !partly.bodyPreview) return null;
  const exact = digest([
    engine,
    source,
    original,
    draft.workingFeatures,
    draft.variableTables,
    draft.variableStudios,
    draft.variableChanges,
    partly.modelId,
    partly.made,
  ]);
  return { risks: partly.bodyPreview ? [...risks, exact] : risks, exact };
}

export const previewChecks = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const saved = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(records)),
    Effect.orElseSucceed(() => null),
  );
  const same = new Set(saved?.same);
  const differs = new Set(saved?.differs);
  const writing = yield* Semaphore.make(1);
  const pending = new WeakMap<PartialModel, NonNullable<ReturnType<typeof keysFor>>>();
  const blocked = (partly: PartialModel) =>
    pending.get(partly)?.risks.some((key) => differs.has(key)) ?? false;

  const assess = (
    draft: CadDraft,
    original: Original,
    engine: string,
    result: CadLocalResult,
    // A name or color changes the file hash, never the geometry we checked.
    geometryId?: string,
  ): CadLocalResult => {
    const { partly, ...without } = result;
    if (!partly?.bodyPreview && partly?.level !== "probable") return result;
    const keys = keysFor(
      draft,
      original,
      engine,
      geometryId ? { ...partly, modelId: geometryId } : partly,
    );
    if (!keys) return result;
    if (keys.risks.some((key) => differs.has(key))) return without;
    const { missesParts: _, ...rest } = partly;
    // Only the picture is proven. The original stop and feature statuses stay in place.
    const shown =
      !partly.bodyPreview && same.has(keys.exact)
        ? { ...rest, level: "proven" as const, doubtful: [] }
        : partly;
    pending.set(shown, keys);
    return { ...result, partly: shown };
  };
  const remember = Effect.fnUntraced(function* (partly: PartialModel, result: "same" | "differs") {
    const check = pending.get(partly);
    if (!check || (partly.bodyPreview && result === "same")) return;
    const { exact, risks } = check;
    if (result === "differs") {
      for (const key of risks) differs.add(key);
      same.delete(exact);
    } else if (!risks.some((key) => differs.has(key))) {
      same.add(exact);
      if (same.size > 256) same.delete(same.values().next().value!);
    }
    yield* writing
      .withPermit(
        Effect.suspend(() =>
          Schema.encodeEffect(records)({ version: 1, same: [...same], differs: [...differs] }).pipe(
            Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
          ),
        ),
      )
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.ignore({ log: true }),
      );
  });
  return { assess, remember, blocked };
});
