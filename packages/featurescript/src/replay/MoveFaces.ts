import {
  readSavedPick,
  SavedPickError,
  writeSavedPick,
  type SavedValue,
} from "../geometry/SavedPick.ts";
import type { FeatureJson, QueryJson } from "./FeatureList.ts";

const untag = (value: SavedValue | undefined) =>
  typeof value === "object" && value.kind === "tagged" ? value.value : value;

/** A missing operation is not evidence of deletion. Its top-level feature
 * must be absent from the entire synced list, even among suppressed features. */
function deletedExtrusion(item: SavedValue, ids: ReadonlySet<string>) {
  const pick = untag(item);
  if (typeof pick !== "object" || pick.kind !== "map") return false;
  const fields = pick.entries;
  if (
    fields.get("queryType") !== "SWEPT_FACE" ||
    fields.get("historyType") !== "CREATION" ||
    untag(fields.get("entityType")) !== "FACE"
  )
    return false;
  const op = untag(fields.get("operationId"));
  if (typeof op !== "object" || op.kind !== "array" || op.items.length !== 1) return false;
  const id = op.items[0];
  if (typeof id !== "object" || id.kind !== "parts") return false;
  const [creator, name] = id.parts;
  return id.parts.length === 2 && name === "opExtrude" && !!creator && !ids.has(creator);
}

function survivingFaces(query: QueryJson, ids: ReadonlySet<string>) {
  const count = query.deterministicIds?.length;
  if (!count || new Set(query.deterministicIds).size !== count) return;
  const packed = /^query=qCompressed\(1\.0,("(?:[^"\\]|\\.)*"),id\);$/.exec(
    query.queryString ?? "",
  )?.[1];
  if (!packed) return;
  try {
    const pick = readSavedPick(JSON.parse(packed));
    if (typeof pick !== "object" || pick.kind !== "tagged" || pick.tag !== "Query") return;
    const map = pick.value;
    if (
      typeof map !== "object" ||
      map.kind !== "map" ||
      map.entries.size !== 2 ||
      untag(map.entries.get("queryType")) !== "UNION"
    )
      return;
    const members = map.entries.get("subqueries");
    if (typeof members !== "object" || members.kind !== "array" || members.items.length <= count)
      return;
    const items = members.items.filter((item) => !deletedExtrusion(item, ids));
    if (items.length !== count) return;
    const entries = new Map(map.entries).set("subqueries", { ...members, items });
    const saved = writeSavedPick({ ...pick, value: { ...map, entries } });
    return `query=qCompressed(1.0,${JSON.stringify(saved)},id);`;
  } catch (error) {
    if (!(error instanceof SavedPickError || error instanceof SyntaxError)) throw error;
    return;
  }
}

/** Trial offsets for partial replay only. The caller must check every affected
 * solid against the synced model before using a trial in a draft. */
export function movesWithoutDeletedFaces(
  features: readonly FeatureJson[],
  okMoves: readonly string[],
) {
  const moves = new Map<string, FeatureJson>();
  if (!okMoves.length) return moves;
  const ids = new Set<string>();
  function collect(list: readonly FeatureJson[]) {
    for (const feature of list) {
      ids.add(feature.featureId);
      if (feature.subFeatures) collect(feature.subFeatures);
    }
  }
  collect(features);
  for (const feature of features) {
    if (
      feature.featureType !== "moveFace" ||
      feature.namespace ||
      feature.suppressed ||
      !okMoves.includes(feature.featureId)
    )
      continue;
    const { parameters } = feature;
    if (parameters.find((p) => p.parameterId === "moveFaceType")?.value !== "OFFSET") continue;
    const faces = parameters.find((p) => p.parameterId === "moveFaces");
    if (faces?.queries?.length !== 1) continue;
    const query = faces.queries[0]!;
    const queryString = survivingFaces(query, ids);
    if (queryString)
      moves.set(feature.featureId, {
        ...feature,
        parameters: parameters.map((p) =>
          p === faces ? { ...p, queries: [{ ...query, queryString }] } : p,
        ),
      });
  }
  return moves;
}
