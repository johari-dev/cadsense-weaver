import type { CadLocalResult, CadOtherPartsGone } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** Which local drawing shows the draft that was sent, and which synced part each part built here stands for. */
export const DrawnDraft = Schema.Struct({
  modelId: Schema.String,
  /** All of it was built here, so none of its parts has Onshape's id. */
  isWhole: Schema.Boolean,
  /** The draft makes a part that this does not show. */
  missesParts: Schema.Boolean,
  made: Schema.Array(
    Schema.Struct({ partId: Schema.String, syncedPartId: Schema.optionalKey(Schema.String) }),
  ),
});
export type DrawnDraft = typeof DrawnDraft.Type;

/** An omitted or unchecked deletion could show the wrong copy even when counts agree. */
export const drawnDraft = ({ partly, stop, modelId, leftOut, coverage }: CadLocalResult) => {
  if ((partly?.leftOut ?? leftOut).length > 0 || coverage?.features.some((f) => f.unchecked))
    return null;
  const shown = partly?.modelId ?? (stop === null ? modelId : null);
  return shown === null
    ? null
    : ({
        modelId: shown,
        isWhole: partly === undefined,
        missesParts: partly?.missesParts === true,
        made: (partly?.made ?? []).map(({ partId, syncedPartId }) => ({
          partId,
          ...(syncedPartId !== undefined && { syncedPartId }),
        })),
      } satisfies DrawnDraft);
};

/**
 * The parts that the draft still shows here and the branch lacks. Another edit of the same send can give a part a new
 * id, as when a mirror is taken away. So a part without its old id is only counted: as many new ones make up for it,
 * unless a new one can be a part that this drawing misses. Undefined when nothing is missing.
 */
export const partsGone = (
  drawn: DrawnDraft,
  shown: ReadonlyArray<{ readonly partId: string; readonly name: string }>,
  lists: Record<"inMain" | "onBranch", ReadonlySet<string>>,
): CadOtherPartsGone | undefined => {
  const { inMain, onBranch } = lists;
  const synced = new Map(drawn.made.map((one) => [one.partId, one.syncedPartId]));
  const expected = shown.map(({ partId, name }) => ({ id: synced.get(partId) ?? partId, name }));
  const kept = drawn.isWhole ? [] : expected.filter(({ id }) => inMain.has(id));
  const replaced = expected.length - kept.length;
  const gone = kept.filter(({ id }) => !onBranch.has(id));
  const isKept = new Set(kept.map(({ id }) => id));
  const added = [...onBranch].filter((id) => !inMain.has(id)).length;
  // A replaced part can also have come back under an id that main had for another.
  const others = [...onBranch].filter((id) => inMain.has(id) && !isKept.has(id)).length;
  const spare = Math.max(0, added - replaced);
  // Any new id, or one that main used for another part, can belong to the one that seems gone.
  const isNamed = added === 0 && (replaced === 0 || others === 0);
  const names = isNamed ? gone.map(({ id, name }) => name.trim() || id) : [];
  const unnamed = Math.max(0, gone.length - (drawn.missesParts ? 0 : spare));
  const uncheckedCount = Math.max(0, replaced - added - others) + (isNamed ? 0 : unnamed);
  return names.length + uncheckedCount > 0 ? { names, uncheckedCount } : undefined;
};

type Listed = ReadonlyMap<string, { readonly bodyType: string; readonly name?: string | null }>;

/**
 * The same for a send without a deletion, such as one with a custom feature that takes a part away. Only when Onshape
 * has fewer solids than before, because an edit can give every part a new id. So a part that goes while another one
 * comes is not noticed. `drawn` is what the draft shows here, null when that is not known.
 */
export const fewerParts = (
  lists: { readonly inMain: Listed; readonly onBranch: Listed },
  drawn: { readonly draft: DrawnDraft; readonly shown: Parameters<typeof partsGone>[1] } | null,
): CadOtherPartsGone | undefined => {
  const idsOf = (parts: Listed, is: (bodyType: string) => boolean) =>
    new Set([...parts].flatMap(([id, { bodyType }]) => (is(bodyType) ? [id] : [])));
  const isSolid = (bodyType: string) => bodyType === "solid";
  const [inMain, onBranch] = [idsOf(lists.inMain, isSolid), idsOf(lists.onBranch, isSolid)];
  const count = inMain.size - onBranch.size;
  if (count <= 0) return undefined;
  if (drawn) {
    // The user has seen a part go that the drawing here lacks as well.
    // It also shows surfaces, and never curves.
    const isDrawn = (bodyType: string) => bodyType !== "wire";
    const gone = partsGone(drawn.draft, drawn.shown, {
      inMain: idsOf(lists.inMain, isDrawn),
      onBranch: idsOf(lists.onBranch, isDrawn),
    });
    return gone && { ...gone, fewer: true };
  }
  const isNamed = [...onBranch].every((id) => inMain.has(id));
  if (!isNamed) return { names: [], uncheckedCount: count, fewer: true };
  const names = [...inMain]
    .filter((id) => !onBranch.has(id))
    .map((id) => lists.inMain.get(id)?.name?.trim() || id);
  return { names, uncheckedCount: 0, fewer: true };
};
