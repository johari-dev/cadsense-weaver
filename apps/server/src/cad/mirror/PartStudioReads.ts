import {
  CadManifest,
  type CadPartStudioRef,
  CadRequestError,
  CadVariableStudio,
  OnshapeApiVersion,
  OnshapeVersionMismatchError,
  type OnshapeCall,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeFeatureStatus,
  OnshapeMicroversionId,
  type OnshapeUserId,
  OnshapeUnavailableError,
  OnshapeVariableTable,
  OnshapeWorkspaceId,
} from "@t3tools/contracts";
import { changeableStudioOf } from "@t3tools/shared/cadVariables";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as OnshapeBridge from "../OnshapeBridge.ts";
import { hasAllExpressions } from "../batch/tables.ts";
import { usesIn } from "../variableUsers.ts";
import { readBytes, readGeometry } from "../readGeometry.ts";

/** A Part Studio in a workspace, before we know which microversion to read. */
export type PartStudio = Omit<CadPartStudioRef, "microversionId">;

const PartStudioIds = Schema.Struct({
  documentId: OnshapeDocumentId,
  workspaceId: OnshapeWorkspaceId,
  elementId: OnshapeElementId,
});
const decodePartStudioIds = Schema.decodeUnknownOption(PartStudioIds);

const LINK_PATH =
  /^\/documents\/(?<documentId>[^/]+)\/w\/(?<workspaceId>[^/]+)\/e\/(?<elementId>[^/]+)\/?$/;

/** The tab a browser address points at, whatever its kind. Versions and microversions are read-only, so they do not count. */
export const parseTabUrl = (url: string): Option.Option<PartStudio> => {
  const address = URL.parse(url);
  if (address?.origin !== "https://cad.onshape.com") return Option.none();
  return decodePartStudioIds(LINK_PATH.exec(address.pathname)?.groups);
};

const Microversion = Schema.Struct({ microversion: OnshapeMicroversionId });
/** The document can have tabs of any kind, and only a few of them matter here. */
const Elements = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.optionalKey(Schema.Unknown),
    elementType: Schema.optionalKey(Schema.Unknown),
    microversionId: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeRow = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));
/** Only the names matter to the part, so whatever else is odd about a row must not keep it from opening. */
const AnsweredTables = Schema.Array(
  Schema.StructWithRest(Schema.Struct({ variables: Schema.optionalKey(Schema.Json) }), [
    Schema.Record(Schema.String, Schema.Json),
  ]),
);
const textOf = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value : null;
const listedTables = (
  tables: typeof AnsweredTables.Type,
): ReadonlyArray<typeof OnshapeVariableTable.Encoded> =>
  tables.map(({ variables, ...table }) => ({
    ...table,
    variables: (Array.isArray(variables) ? variables : []).flatMap((answered: unknown) => {
      const row = Option.getOrNull(decodeRow(answered));
      const name = textOf(row?.name);
      // Nothing can use one without a name.
      if (row === null || name === null) return [];
      const [expression, value] = [textOf(row.expression), textOf(row.value)];
      return [{ ...row, name, type: textOf(row.type) ?? "UNKNOWN", expression, value }];
    }),
  }));
/**
 * A second table in the answer would be another studio inside this one. A write replaces the whole table, so
 * one with a row that Onshape does not give the expression of cannot be changed from here.
 */
const OwnTable = Schema.Tuple([
  Schema.Struct({
    variableStudioReference: Schema.Null,
    variables: CadVariableStudio.fields.variables,
  }),
]);
const decodeTable = Schema.decodeUnknownOption(OwnTable);
export const decodeOwnTable = (body: unknown) =>
  decodeTable(body).pipe(Option.filter(([table]) => hasAllExpressions(table)));
const isFeatureStatus = Schema.is(OnshapeFeatureStatus);
/** `isComplete` is false when Onshape left features out, which must never become a base. */
const FeatureList = Schema.Struct({
  isComplete: Schema.optionalKey(Schema.Literal(true)),
  features: Schema.Array(OnshapeFeature),
  featureStates: Schema.Record(
    Schema.String,
    Schema.NullOr(Schema.Struct({ featureStatus: Schema.optionalKey(Schema.Unknown) })),
  ),
  serializationVersion: Schema.String,
  libraryVersion: Schema.Int,
  rollbackIndex: Schema.optionalKey(Schema.NullOr(Schema.Int)),
});
const FeatureStatuses = CadManifest.fields.featureStatuses;
const decodeFeatureStatuses = Schema.decodeUnknownEffect(FeatureStatuses);

const decodeMicroversion = Schema.decodeUnknownEffect(Microversion);
const decodeElements = Schema.decodeUnknownEffect(Elements);
const decodeTabVersion = Schema.decodeUnknownOption(OnshapeMicroversionId);
const decodeAnsweredTables = Schema.decodeUnknownEffect(AnsweredTables);
const decodeVariableTables = Schema.decodeEffect(Schema.Array(OnshapeVariableTable));
const decodeFeatureList = Schema.decodeUnknownEffect(FeatureList);

/** The script's face and body queries, in Onshape's encoding of FeatureScript values. */
const FaceMakers = Schema.Struct({
  result: Schema.Struct({
    value: Schema.Array(
      Schema.Struct({
        key: Schema.Struct({ value: Schema.String }),
        value: Schema.Unknown,
      }),
    ),
  }),
});
const decodeFaceMakers = Schema.decodeUnknownEffect(FaceMakers);
const decodeIds = Schema.decodeUnknownOption(
  Schema.Struct({ value: Schema.Array(Schema.Struct({ value: Schema.String })) }),
);

/** Every character Onshape uses in feature ids, none of which can end a FeatureScript string. */
const SCRIPT_SAFE_ID = /^[\w+/=.-]+$/;
// A timeout loses the entire response. On the next ordinary sync of this tab
// ask only for faces, even if the microversion changed in the meantime.
const facesOnly = new WeakMap<OnshapeBridge.OnshapeBridge["Service"], Set<string>>();
const makerIds = (features: ReadonlyArray<OnshapeFeature>) =>
  features
    .filter((feature) => feature.featureType !== "newSketch")
    .map((feature) => feature.featureId)
    .filter((featureId) => SCRIPT_SAFE_ID.test(featureId));

const combinedLimit = 256;
export const separateBodies = (features: ReadonlyArray<OnshapeFeature>) =>
  features.length > combinedLimit && makerIds(features).length > combinedLimit;

const faceMakersScript = (
  featureIds: ReadonlyArray<string>,
  bodies: boolean,
  bodiesOnly: boolean,
) =>
  `function(context is Context, queries) {
    var out = {};
    const ids = ${JSON.stringify(featureIds)};${
      bodiesOnly
        ? ""
        : `
    for (var id in ids) {
      out[id] = transientQueriesToStrings(evaluateQuery(context, qCreatedBy(makeId(id), EntityType.FACE)));
    }`
    }${
      bodies
        ? `
    try silent {
      const solids = transientQueriesToStrings(evaluateQuery(context, qAllSolidBodies()));
      var count = size(solids);
      for (var id in ids) {
        const found = transientQueriesToStrings(evaluateQuery(context, qCreatedBy(makeId(id), EntityType.BODY)));
        count += size(found);
        if (count > 10000)
          return out;
        out[":body:" ~ id] = found;
      }
      out[":solids"] = solids;
    }`
        : ""
    }
    return out;
  }`;

/** Main may change while variables are read; after this many tries, someone is working in it. */
const VARIABLE_READ_ATTEMPTS = 3;

/** Reads one Part Studio as one account. Everything but the variables is read at a fixed microversion. */
export const make = (
  bridge: OnshapeBridge.OnshapeBridge["Service"],
  studio: PartStudio,
  accountId: OnshapeUserId,
) => {
  const document = `/documents/d/${studio.documentId}`;
  const workspace = `d/${studio.documentId}/w/${studio.workspaceId}`;
  const pinned = (microversionId: OnshapeMicroversionId) =>
    `/partstudios/d/${studio.documentId}/m/${microversionId}/e/${studio.elementId}`;

  const answered = Effect.fn("PartStudioReads.answered")(function* (call: OnshapeCall) {
    const response = yield* bridge.call(call);
    if (response.status >= 200 && response.status < 300) return response;
    // Missing, private and malformed ids all mean the link does not lead to a Part Studio we can open.
    if (response.status >= 400 && response.status < 500)
      return yield* new CadRequestError({ reason: "not-a-part-studio" });
    return yield* OnshapeBridge.unusableAnswer(response.status);
  });
  type Query = Readonly<Record<string, string>>;
  type Accept = "model/gltf-binary" | "application/json";
  const getCall = (path: string, query?: Query, accept?: Accept): OnshapeCall => ({
    route: "read",
    method: "GET",
    path,
    accountId,
    ...(query && { query }),
    ...(accept && { accept }),
  });
  const get = (path: string, query?: Query) => answered(getCall(path, query));
  const unexpected = (cause: Schema.SchemaError) =>
    Effect.logError("Onshape sent a response we do not understand.", { cause }).pipe(
      Effect.andThen(
        Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
      ),
    );

  const microversion = get(`/documents/${workspace}/currentmicroversion`).pipe(
    Effect.flatMap(({ body }) => decodeMicroversion(body).pipe(Effect.catch(unexpected))),
    Effect.map((body) => body.microversion),
  );

  /** The whole table of a Variable Studio, or null when it cannot be changed from here. */
  const ownTable = Effect.fnUntraced(function* (elementId: OnshapeElementId) {
    const { status, body } = yield* bridge.call(
      getCall(`/variables/${workspace}/e/${elementId}/variables`, {
        includeValuesAndReferencedVariables: "true",
      }),
    );
    // Only a tab that is gone says something about the table. Any other refusal may pass.
    if (status !== 200 && status !== 404) return yield* OnshapeBridge.unusableAnswer(status);
    const tables = status === 200 ? decodeOwnTable(body) : Option.none();
    if (Option.isSome(tables)) return { elementId, variables: tables.value[0].variables };
    yield* Effect.logWarning("A Variable Studio cannot be changed from here.", { status });
    return null;
  });

  const readPick = Effect.gen(function* () {
    const { status, body } = yield* get(`/variables/${workspace}/e/${studio.elementId}/variables`, {
      includeValuesAndReferencedVariables: "true",
    });
    const tables = yield* decodeAnsweredTables(body).pipe(
      Effect.map(listedTables),
      // In the order that the copy on disk has its fields in, so that a save does not write them again.
      Effect.flatMap(decodeVariableTables),
      Effect.catch(unexpected),
    );
    // A tab can be opened even when its answer is too ambiguous to choose it for a shared edit.
    return { tables, unambiguous: status === 200 && usesIn(body, studio.documentId) !== null };
  });
  const readTables = Effect.map(readPick, ({ tables }) => tables);

  /**
   * Onshape serves variables for a workspace only, so main is checked again after reading them.
   * Returns the microversion they belong to, which is where the other reads must be pinned. A
   * Variable Studio that cannot be reached is left out unless it is in `needed`: the part is complete without.
   */
  const variables = Effect.fn("PartStudioReads.variables")(function* (
    current: OnshapeMicroversionId,
    needed: ReadonlyArray<OnshapeElementId>,
    first: typeof readPick = readPick,
  ) {
    let before = current;
    for (let attempt = 0; attempt < VARIABLE_READ_ATTEMPTS; attempt += 1) {
      // A workspace change invalidates every early answer, even if the earlier tab still exists.
      const { tables: variableTables, unambiguous } = yield* attempt === 0 ? first : readPick;
      const used = new Set(variableTables.flatMap((table) => changeableStudioOf(table) ?? []));
      const own = yield* Effect.forEach(used, (table) =>
        needed.includes(table)
          ? ownTable(table)
          : ownTable(table).pipe(
              Effect.catch((error) =>
                Effect.logWarning("A Variable Studio could not be read.", { error }).pipe(
                  Effect.as("unread" as const),
                ),
              ),
            ),
      );
      const mainAt = DateTime.formatIso(yield* DateTime.now);
      const after = yield* microversion;
      if (after === before)
        return {
          microversionId: after,
          /** Main was asked for its version after this, and still had it. */
          mainAt,
          variableTables,
          unambiguous,
          studioTables: own.filter((table) => table !== null && table !== "unread"),
          /** False when one could not be reached. One that cannot be changed from here never can. */
          tablesRead: !own.includes("unread"),
        };
      before = after;
    }
    return yield* new CadRequestError({ reason: "main-keeps-changing" });
  });

  const features = Effect.fn("PartStudioReads.features")(function* (
    microversionId: OnshapeMicroversionId,
  ) {
    const { body, headers } = yield* get(`${pinned(microversionId)}/features`);
    const expected = OnshapeApiVersion.literal;
    const actual = headers["x-api-version"] ?? expected;
    if (actual !== expected) return yield* new OnshapeVersionMismatchError({ expected, actual });
    const list = yield* decodeFeatureList(body).pipe(Effect.catch(unexpected));
    const featureStatuses = yield* decodeFeatureStatuses(
      Object.fromEntries(
        Object.entries(list.featureStates).map(([featureId, state]) => [
          featureId,
          isFeatureStatus(state?.featureStatus) ? state.featureStatus : "UNKNOWN",
        ]),
      ),
    ).pipe(Effect.catch(unexpected));
    return {
      features: list.features,
      featureStatuses,
      ...(list.rollbackIndex === list.features.length ? { isRolledToEnd: true as const } : {}),
      serializationVersion: list.serializationVersion,
      libraryVersion: list.libraryVersion,
      apiVersion: actual,
    };
  });

  /** The name of the Part Studio, and of these other tabs. */
  const names = Effect.fn("PartStudioReads.names")(function* (
    microversionId: OnshapeMicroversionId,
    others: ReadonlyArray<OnshapeElementId> | "all",
  ) {
    const { body } = yield* get(
      `${document}/m/${microversionId}/elements`,
      others.length === 0 ? { elementId: studio.elementId } : undefined,
    );
    const elements = yield* decodeElements(body).pipe(Effect.catch(unexpected));
    const element = elements.find((candidate) => candidate.id === studio.elementId);
    if (element?.elementType !== "PARTSTUDIO")
      return yield* new CadRequestError({ reason: "not-a-part-studio" });
    return {
      partStudio: textOf(element.name) ?? "Part Studio",
      /** Null when Onshape does not say. */
      tabVersion: Option.getOrNull(decodeTabVersion(element.microversionId)),
      nameOf: (id: OnshapeElementId) =>
        textOf(elements.find((candidate) => candidate.id === id)?.name),
    };
  });

  /** What `CadModels.save` draws. Also works for a branch: pass the branch's own microversion. */
  const geometry = (
    microversionId: OnshapeMicroversionId,
    parts?: Parameters<typeof readGeometry>[0]["parts"],
    preview = false,
    from = bridge,
  ) =>
    readGeometry({
      preview,
      ...(parts && { parts }),
      bridge: from,
      accountId,
      source: { ...studio, microversionId, versionId: null, configuration: "default" },
    });

  /**
   * Which features made each face, earliest first, or null when Onshape will not say. It allows few
   * of these calls and refills them slowly, so make it once per import or changed sync.
   */
  const faceMakers = Effect.fn("PartStudioReads.faceMakers")(
    function* (
      microversionId: OnshapeMicroversionId,
      features: ReadonlyArray<OnshapeFeature>,
      bodiesOnly = false,
    ) {
      const makers = new Map<string, OnshapeFeatureId[]>();
      const featureIds = makerIds(features);
      if (featureIds.length === 0) return { faceFeatureIds: makers };
      const tab = [accountId, studio.documentId, studio.elementId].join("/");
      const limited = facesOnly.get(bridge) ?? new Set<string>();
      facesOnly.set(bridge, limited);
      if (bodiesOnly && (limited.has(tab) || bridge.canReadAhead?.() === false)) return null;
      const bodies = bodiesOnly || (featureIds.length <= combinedLimit && !limited.has(tab));
      const { result } = yield* answered({
        route: "read",
        method: "POST",
        path: `${pinned(microversionId)}/featurescript`,
        accountId,
        body: {
          btType: "BTFeatureScriptEvalCall-2377",
          script: faceMakersScript(featureIds, bodies, bodiesOnly),
        },
      }).pipe(
        Effect.flatMap(({ body }) => decodeFaceMakers(body)),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (
              bodies &&
              (error._tag === "SchemaError" ||
                (error._tag === "OnshapeUnavailableError" && error.maybeSent))
            ) {
              if (limited.size >= 256) limited.delete(limited.values().next().value!);
              limited.add(tab);
            }
          }),
        ),
      );
      const answers = new Map<string, string[]>();
      let complete = bodies;
      for (const { key, value } of result.value) {
        const decoded = Option.getOrNull(decodeIds(value));
        if (!decoded) {
          if (!key.value.startsWith(":")) return null;
          complete = false;
          continue;
        }
        const ids = decoded.value.map((id) => id.value);
        if (key.value.startsWith(":") && (ids.includes("") || new Set(ids).size !== ids.length))
          complete = false;
        answers.set(key.value, ids);
      }
      // The answer is sorted by id, so build order comes from the feature list.
      for (const featureId of featureIds)
        for (const faceId of answers.get(featureId) ?? [])
          makers.set(faceId, [...(makers.get(faceId) ?? []), featureId]);
      // Colons cannot occur in SCRIPT_SAFE_ID. Keep even an empty body query,
      // but never manufacture an empty answer for a missing entry.
      const solids = answers.get(":solids");
      const createdBy = Object.fromEntries(
        featureIds.flatMap((id) => {
          const bodies = answers.get(":body:" + id);
          return bodies ? [[id, bodies] as const] : [];
        }),
      );
      return {
        faceFeatureIds: makers,
        ...(complete &&
          solids &&
          answers.size === result.value.length && { bodyQueries: { solids, createdBy } }),
      };
    },
    Effect.catch((cause) =>
      Effect.logWarning("Onshape did not say which features made the faces.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  /**
   * The Part Studio as FeatureScript, unparsed. It has the text of what sketches refer to, which the
   * feature list leaves out. Null when Onshape does not give it.
   */
  const sketchText = (microversionId: OnshapeMicroversionId) =>
    readBytes(
      bridge,
      getCall(
        `${pinned(microversionId)}/featurescriptrepresentation`,
        undefined,
        "application/json",
      ),
    );

  return {
    accountId,
    microversion,
    ownTable,
    readTables,
    readPick,
    variables,
    features,
    names,
    geometry,
    faceMakers,
    sketchText,
  };
};
export type Reads = ReturnType<typeof make>;
