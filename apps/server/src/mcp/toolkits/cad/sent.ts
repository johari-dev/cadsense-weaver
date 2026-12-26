import type {
  CadBatch,
  CadDraft,
  CadShapeCheck,
  CadShapePlace,
  ThreadId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";

/** Enough to see what they have in common. */
const MAX_PLACES = 12;

const inMillimeters = (meters: number) => Math.round(meters * 1e4) / 10;
const MATERIAL = {
  less: "Onshape has less material",
  more: "Onshape has more material",
  other: "Onshape's surface is another one",
} satisfies Record<CadShapePlace["material"], string>;

const NOT_COMPARED = {
  "not-built-here":
    "this computer could not build all of it, or does not build the original part as Onshape does",
  "no-shape": "Onshape did not give the shape of every part",
  "out-of-time": "it took too long",
  "copy-changed": "the local copy was synced or replaced meanwhile",
  "newer-main": "the part had changed in Onshape since the last sync",
} satisfies Record<Extract<CadShapeCheck, { _tag: "not-compared" }>["reason"], string>;

/** The last send of this draft, as long as it waits for the user's merge, and whether its shape is the one built here. */
const describeSent = (
  {
    plan,
    state,
    featureIds,
    mayBeInMain,
  }: Pick<CadBatch, "plan" | "state" | "featureIds" | "mayBeInMain">,
  { manifest, revision, workingFeatures }: CadDraft,
): ReadonlyArray<string> => {
  if (state._tag !== "ready-to-merge") return [];
  // An import can bring another part while the last one's branch is still open.
  if (manifest?.source.elementId !== plan.source.elementId) return [];
  const { shape } = state;
  const landed = mayBeInMain
    ? "A merge of it was sent, and nobody knows whether main has it."
    : "It is not merged.";
  const sent = `The user sent revision ${plan.draftRevision} of this draft, and Onshape rebuilt it on a temporary branch. ${landed}`;
  const since =
    revision === plan.draftRevision ? [] : ["The draft has changed since, so this may be fixed."];
  if (shape === undefined) return [sent];
  if (shape._tag === "same") return [sent, "Its shape there is the one that this computer built."];
  if (shape._tag === "not-compared")
    return [
      sent,
      `Nobody has compared its shape with the one built here: ${NOT_COMPARED[shape.reason]}.`,
    ];

  const names = new Map<string, string>(
    workingFeatures.map((feature) => [feature.featureId, shownName(feature)]),
  );
  const inDraft = new Map(Object.entries(featureIds).map(([own, given]) => [given, own] as const));
  const nameOf = (id: CadShapePlace["featureIds"][number]) => {
    const own = inDraft.get(id) ?? id;
    return `"${names.get(own) ?? "?"}" (${own})`;
  };
  const { places, placeCount, parts } = shape;
  const shown = places.slice(0, MAX_PLACES);
  return [
    sent,
    ...since,
    `Onshape's shape there differs from the one built here from the same features, in ${placeCount} ${placeCount === 1 ? "place" : "places"}. Onshape's is the real one, so a merge brings something the user did not see here.`,
    ...(parts.here === parts.onshape
      ? []
      : [`Onshape has ${parts.onshape} parts, and this computer ${parts.here}.`]),
    ...shown.map(({ min, max, off, material, featureIds: makers }) => {
      const middle = min.map((low, axis) => inMillimeters((low + max[axis]!) / 2)).join(", ");
      const size = min.map((low, axis) => inMillimeters(max[axis]! - low)).join(" x ");
      const by =
        makers.length === 0 ? "" : ` Made by ${makers.slice(0, 3).map(nameOf).join(", ")}.`;
      return `${MATERIAL[material]} around (${middle}) mm, in a box of ${size} mm, up to ${inMillimeters(off)} mm off.${by}`;
    }),
    ...(placeCount > shown.length
      ? [`${placeCount - shown.length} more places are not shown.`]
      : []),
    "Find what makes the difference, such as a pick that finds more in Onshape than it does here, and change the draft so that both agree.",
    mayBeInMain
      ? "Before anything is sent again, the user has to look in Onshape what main has."
      : "Then the user can discard the branch and send again.",
  ];
};

export const sentLines = Effect.fn("CadToolkit.sentLines")(function* (
  threadId: ThreadId,
  draft: CadDraft,
) {
  const batches = yield* CadBatches.CadBatches;
  const batch = yield* batches.latest({ threadId }).pipe(
    Stream.runHead,
    Effect.map((latest) => Option.getOrNull(latest)),
    // It is no reason to fail the check of the draft.
    Effect.orElseSucceed(() => null),
  );
  return batch === null ? [] : describeSent(batch, draft);
});
