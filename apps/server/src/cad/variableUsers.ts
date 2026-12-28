import {
  type CadPartStudioRef,
  OnshapeElementId,
  type OnshapeFeature,
  type OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  type OnshapeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type OnshapeBridge, unusableAnswer } from "./OnshapeBridge.ts";

const Tab = Schema.Struct({
  id: OnshapeElementId,
  name: Schema.String,
  elementType: Schema.String,
});
type Tab = typeof Tab.Type;
export const TabDirectory = Schema.Array(Tab);
const decodeTabs = Schema.decodeUnknownEffect(TabDirectory);
/** One table for each Variable Studio the tab uses, and one for its own variables. */
const decodeTables = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      variableStudioReference: Schema.NullOr(
        Schema.Struct({
          referenceElementId: Schema.String,
          referenceDocumentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
          referenceVersionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
      variables: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  ),
);

interface UsedTable {
  readonly table: string;
  /** Its variables and those of the tables inside it, or null when Onshape does not list them. */
  readonly names: ReadonlyArray<string> | null;
}
/** The tables of this document that a tab's answer names, or null when it does not say. */
export const usesIn = (body: unknown, documentId: string): ReadonlyArray<UsedTable> | null => {
  const tables = Option.getOrNull(decodeTables(body));
  if (tables === null) return null;
  const references = tables.flatMap(({ variableStudioReference: used, variables }) =>
    used === null ? [] : { ...used, names: variables?.map(({ name }) => name) ?? null },
  );
  // One table is the tab's own. Another without a name may come from anywhere.
  if (tables.length - references.length > 1) return null;
  return references.flatMap((used) =>
    // A fixed version stays as it is.
    used.referenceVersionId || (used.referenceDocumentId || documentId) !== documentId
      ? []
      : { table: used.referenceElementId, names: used.names },
  );
};

type Uses = ReadonlyArray<{
  readonly tab: Tab;
  /** The Variable Studios it has, or null when Onshape does not say. */
  readonly uses: ReadonlyArray<UsedTable> | null;
}>;

/**
 * Every tab of the document, and which Variable Studios the others use. One read for each of them, but
 * none for `tables`, which are known to use no other.
 */
export const readUses = Effect.fn("readUses")(function* (input: {
  readonly bridge: OnshapeBridge["Service"];
  readonly source: Pick<CadPartStudioRef, "documentId" | "elementId">;
  readonly accountId: OnshapeUserId;
  readonly workspaceId: OnshapeWorkspaceId;
  readonly microversionId: OnshapeMicroversionId;
  readonly tables: ReadonlyArray<OnshapeElementId>;
}) {
  const { bridge, accountId, workspaceId, microversionId } = input;
  const { documentId, elementId } = input.source;
  const get = (path: string, query?: Readonly<Record<string, string>>) =>
    bridge.call({ route: "read", method: "GET", path, accountId, ...(query && { query }) });

  const listed = yield* get(`/documents/d/${documentId}/m/${microversionId}/elements`);
  if (listed.status >= 300) return yield* unusableAnswer(listed.status);
  const tabs = yield* decodeTabs(listed.body).pipe(
    Effect.catchTags({
      SchemaError: () =>
        Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
    }),
  );
  const uses: Uses = yield* Effect.forEach(
    tabs.filter(
      ({ id, elementType }) =>
        id !== elementId &&
        !input.tables.includes(id) &&
        (elementType === "PARTSTUDIO" || elementType === "VARIABLESTUDIO"),
    ),
    (tab) =>
      get(`/variables/d/${documentId}/w/${workspaceId}/e/${tab.id}/variables`, {
        includeValuesAndReferencedVariables: "true",
      }).pipe(
        Effect.map(({ status, body }) => ({
          tab,
          uses: status === 200 ? usesIn(body, documentId) : null,
        })),
      ),
    { concurrency: 4 },
  );
  return { tabs, uses };
});

/**
 * The other Part Studios that have one of these Variable Studios, directly or through another one. Onshape
 * gives some to every Part Studio, so `mayUse` tells who uses it. A version of a tab says nothing about it:
 * a change to a Variable Studio gives every tab a new one.
 */
export const usersOf = (others: Uses, changed: ReadonlyArray<OnshapeElementId>) => {
  const affected = new Set<string>(changed);
  const isUser = ({ uses }: Uses[number]) => uses?.some(({ table }) => affected.has(table));
  // One can use another that uses another, in whatever order they are listed.
  for (let known = -1; known !== affected.size;) {
    known = affected.size;
    for (const one of others) if (isUser(one)) affected.add(one.tab.id);
  }
  return {
    users: others.filter(isUser).flatMap(({ tab, uses }) => {
      if (tab.elementType !== "PARTSTUDIO") return [];
      const names = (uses ?? []).map((used) => (affected.has(used.table) ? used.names : []));
      return { ...tab, names: names.every((some) => some !== null) ? names.flat() : null };
    }),
    /** It may use one of them, and nobody can tell. */
    unread: others.find(({ uses }) => uses === null)?.tab ?? null,
  };
};

/**
 * The inputs that hold all they mean. Any other kind can stand for something in another tab, such as the
 * profile of a frame, or for a value that is kept with the Part Studio's configurations.
 */
const PLAIN_INPUTS = new Set([
  "BTMParameterArray-2025",
  "BTMParameterBoolean-144",
  "BTMParameterEnum-145",
  "BTMParameterFeatureList-1749",
  "BTMParameterLookupTablePath-1419",
  "BTMParameterQuantity-147",
  "BTMParameterQueryList-148",
  "BTMParameterString-149",
]);

/** Whether nothing in these features is from elsewhere: what a custom feature or another tab uses is out of sight. */
const holdAllTheyMean = (features: ReadonlyArray<OnshapeFeature>) => {
  const text = JSON.stringify(features);
  return (
    features.every(({ featureType }) => featureType !== "importDerived") &&
    !/"namespace":"[^"]/.test(text) &&
    Array.from(text.matchAll(/"btType":"(BTMParameter[^"]*)"/g)).every(([, kind]) =>
      PLAIN_INPUTS.has(kind!),
    )
  );
};
const decodeInputs = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.StructWithRest(Schema.Struct({ btType: Schema.String, parameterId: Schema.String }), [
      Schema.Record(Schema.String, Schema.Json),
    ]),
  ),
);
/** An import whose file stays the same, as something plain. One that follows a tab with the file is left as it is. */
const asPlain = (feature: OnshapeFeature): OnshapeFeature => {
  const inputs = Option.getOrNull(decodeInputs(feature.parameters));
  const isFixed = inputs?.some(
    ({ parameterId, value }) => parameterId === "dependsOnBlob" && value === false,
  );
  return feature.featureType === "importForeign" && inputs !== null && isFixed
    ? {
        ...feature,
        featureType: "fixed import",
        parameters: inputs.filter(({ btType }) => btType !== FILE_INPUT),
      }
    : feature;
};
const FILE_INPUT = "BTMParameterForeignId-146";
/**
 * Whether a Part Studio with these features has the same shape for as long as its tab has the same version.
 * Onshape gives the tab a new one with every change to its features, to the names and colors of its parts,
 * and to the Variable Studios it uses. Nobody has seen yet what it does for a part from another tab.
 */
export const standsAlone = (features: ReadonlyArray<OnshapeFeature>) => {
  const own = features.map(asPlain);
  return holdAllTheyMean(own) && !/"featureType":"import/.test(JSON.stringify(own));
};

/**
 * Whether these features may use one of the variables. Only a list that names none of them, and has nothing
 * from elsewhere in it, says no.
 */
export const mayUse = (
  features: ReadonlyArray<OnshapeFeature>,
  names: ReadonlyArray<string> | null,
) => {
  const mentioned = new Set(
    Array.from(JSON.stringify(features).matchAll(/#([\p{L}\p{N}_]+)/gu), ([, name]) => name!),
  );
  return names === null || names.some((name) => mentioned.has(name)) || !holdAllTheyMean(features);
};
