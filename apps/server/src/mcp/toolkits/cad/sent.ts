import type { CadBatch, CadDraft, CadShapePlace, ThreadId } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import { diffFeatures } from "../../../cad/batch/featureDiff.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { sameJson } from "../../../cad/mirror/featureList.ts";
import { featureChangeLines, sizeChanges } from "./describe.ts";

/** Enough to see what they have in common. */
const MAX_PLACES = 12;

const inMillimeters = (meters: number) => Math.round(meters * 1e4) / 10;
const MATERIAL = {
  less: "Onshape has less material",
  more: "Onshape has more material",
  other: "Onshape's surface is another one",
} satisfies Record<CadShapePlace["material"], string>;

const status = ({ state, agreed, mayBeInMain }: CadBatch): string => {
  if (mayBeInMain || (state._tag === "discarded" && state.mayBeInMain))
    return "An earlier merge got no reply and nobody knows whether main has it. Do not send again.";
  switch (state._tag) {
    case "draft":
      return "Planned. Nothing sent yet.";
    case "applying":
    case "checking":
      return `Still running, ${state._tag} on a temporary branch. ${agreed ? "Do not send again." : "Automatic merge is off."}`;
    case "ready-to-merge":
      return agreed
        ? "Still running. Onshape rebuilt the temporary branch. Do not send again."
        : "Stopped before merge. Onshape rebuilt the temporary branch and is waiting for the user.";
    case "merging":
      return "Still running, merging into main. Do not send again.";
    case "merged-unverified":
      return "Already in Onshape. Merge contents still unverified. Do not send again.";
    case "merged":
    case "merged-broken":
      return [
        "Already in Onshape.",
        state._tag === "merged-broken" && "Rebuild failed.",
        state.unchecked && "The exact changes in main are unconfirmed.",
        state.lacksLooks && "Names or colors may be missing.",
        state.lacksHolds && "Part holds are unconfirmed.",
        state.overwritten?.length && "Other edits may have been overwritten.",
      ]
        .filter(Boolean)
        .join(" ");
    case "failed":
      return "Failed. The Send did not reach main.";
    case "conflicted":
      return "Stopped before merge due to conflicts.";
    case "interrupted":
      return state.during === "merging"
        ? "Merge outcome unknown. Do not send again."
        : "Stopped during application to a temporary branch.";
    case "discarded":
      return "Stopped. The branch was discarded.";
  }
};

const shapeLines = (
  { plan, state, featureIds }: CadBatch,
  revision: number,
  workingFeatures: CadDraft["workingFeatures"],
): ReadonlyArray<string> => {
  if (state._tag !== "ready-to-merge" || !state.shape) return [];
  const { shape } = state;
  const since =
    revision === plan.draftRevision ? [] : ["The draft has changed since, so this may be fixed."];
  if (shape._tag === "same") return ["Its shape there is the one that this computer built."];
  if (shape._tag === "not-compared")
    return ["Weaver could not compare Onshape's shape with one from this computer."];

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
  ];
};

type Send = NonNullable<Effect.Success<ReturnType<CadBatches.CadBatches["Service"]["lastSend"]>>>;

const sizes = (
  draft: Pick<CadDraft, "variableStudios" | "variableChanges">,
  previous?: CadDraft["variableChanges"],
  seen = new Set<string>(),
) =>
  sizeChanges(draft, previous)
    .filter(({ studio, row }) => {
      const key = `${studio.elementId} ${row.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(
      ({ row, studio, before, after }) =>
        `#${row.name} ${before} -> ${after} (${studio.name}, ${studio.elementId}${typeof row.description === "string" && row.description ? ", " + row.description : ""})`,
    );

/** Before the post-merge refresh, even undoing an edit is a change relative to the click.
 * After it, compare to the new base so we don't report Onshape's changes as local edits. */
const laterChanges = (
  draft: CadDraft,
  tab: Send["tabs"][number] | undefined,
  { plan }: CadBatch,
  seen: Set<string>,
) => {
  if (draft.revision <= plan.draftRevision) return [];
  // An unrelated sync advances the microversion but continues the same edit history.
  const sameBase =
    draft.historySince <= plan.draftRevision ||
    draft.manifest?.source.microversionId === (tab?.plan ?? plan).source.microversionId;
  const before = sameBase ? tab : undefined;
  const diff = before
    ? diffFeatures(before.workingFeatures, draft.workingFeatures)
    : Result.succeed(draft.operations);
  const features = [
    ...(Result.isSuccess(diff)
      ? featureChangeLines({
          baseFeatures: before?.workingFeatures ?? draft.baseFeatures,
          operations: diff.success,
        })
      : ["The feature order changed."]),
    ...(!sameJson(before?.plan.partLooks ?? [], draft.partLooks ?? [])
      ? ["Part names or colors changed."]
      : []),
  ];
  return [
    ...sizes(draft, sameBase ? plan.variableChanges : undefined, seen),
    ...features.map(
      (line) => `${draft.manifest?.name} (${draft.manifest?.source.elementId}): ${line}`,
    ),
  ];
};

const describeSent = Effect.fnUntraced(function* (
  threadId: ThreadId,
  { batch, accountId, tabs, variableStudios }: Send,
  draft: CadDraft,
  limit: number,
  retained?: readonly CadDraft[],
) {
  const { manifest } = draft;
  const { plan, queuedRevision } = batch;
  if (
    !manifest ||
    manifest.accountId !== accountId ||
    manifest.source.documentId !== plan.source.documentId ||
    manifest.source.workspaceId !== plan.source.workspaceId
  )
    return [];
  // A document Send covers parked tabs too. Only compare drafts from the revision we read.
  let drafts = retained ?? [draft];
  if (!retained && draft.documentHistory && draft.revision > plan.draftRevision) {
    const mirror = yield* CadMirror.CadMirror;
    const current = yield* mirror.readDocument({ threadId }).pipe(Effect.orElseSucceed(() => []));
    if (current[0]?.revision === draft.revision) drafts = current;
  }
  const tabOf = (d: CadDraft) =>
    tabs.find(({ plan }) => plan.source.elementId === d.manifest?.source.elementId);
  if (
    !drafts.some(
      (d) =>
        tabOf(d) ||
        variableStudios.some((t) => d.variableStudios.some((v) => v.elementId === t.elementId)),
    )
  )
    return [];
  const seen = new Set<string>();
  const later = drafts.flatMap((d) => laterChanges(d, tabOf(d), batch, seen));
  const included = [
    ...sizes({ variableStudios, variableChanges: plan.variableChanges ?? [] }),
    ...tabs.flatMap(({ baseFeatures, plan: part }) => {
      const id = part.source.elementId;
      const name =
        drafts.find((d) => d.manifest?.source.elementId === id)?.manifest?.name ??
        plan.otherParts?.find((p) => p.source.elementId === id)?.name ??
        "Part Studio";
      return [
        ...featureChangeLines({ baseFeatures, operations: part.operations }),
        ...(part.partLooks ?? []).map((look) =>
          `Part ${look.nth + 1} of ${look.madeBy}: ${look.name ?? ""} ${look.color?.join(", ") ?? ""}`.trim(),
        ),
      ].map((line) => `${name} (${id}): ${line}`);
    }),
    ...(plan.placed ? [`${plan.placed.count} placements on ${plan.placed.assembly}`] : []),
  ];
  const header = [
    `User's Send of revision ${plan.draftRevision} (${batch.createdAt}). ${status(batch)}`,
    ...(queuedRevision === undefined
      ? []
      : [`A separate Send of revision ${queuedRevision} is queued.`]),
    ...shapeLines(batch, draft.revision, tabs[0]!.workingFeatures),
  ];
  // Keep warnings and room for each side even when one list fills the response.
  const room = limit - header.length;
  const section = (title: string, lines: string[], other: number) => {
    const count = Math.max(Math.floor(room / 2), room - other);
    const shown =
      lines.length > count
        ? [...lines.slice(0, count - 1), `${lines.length - count + 1} more not shown.`]
        : lines;
    return shown.map((line) => `${title}: ${line}`);
  };
  return [
    ...header,
    ...section("In this Send", included, later.length),
    ...section("Not included in this Send", later, included.length),
  ];
});

export const sentLines = Effect.fn("CadToolkit.sentLines")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  limit: number,
  retained?: readonly CadDraft[],
) {
  const batches = yield* CadBatches.CadBatches;
  return yield* batches.lastSend({ threadId }).pipe(
    Effect.flatMap((send) =>
      send ? describeSent(threadId, send, draft, limit, retained) : Effect.succeed([]),
    ),
    Effect.orElseSucceed(() => [
      "Cannot read the last Send. Its outcome is unknown. Do not send again.",
    ]),
  );
});
