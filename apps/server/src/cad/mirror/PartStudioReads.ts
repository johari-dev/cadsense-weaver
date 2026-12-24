import {
  CadColor,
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
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as OnshapeBridge from "../OnshapeBridge.ts";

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

/** The Part Studio a browser address points at. Versions and microversions are read-only, so they do not count. */
export const parsePartStudioUrl = (url: string): Option.Option<PartStudio> => {
  const address = URL.parse(url);
  if (address?.origin !== "https://cad.onshape.com") return Option.none();
  return decodePartStudioIds(LINK_PATH.exec(address.pathname)?.groups);
};

const Microversion = Schema.Struct({ microversion: OnshapeMicroversionId });
const Elements = Schema.Array(
  Schema.Struct({ id: Schema.String, name: Schema.String, elementType: Schema.String }),
);
const VariableTables = Schema.Array(OnshapeVariableTable);
/** A second table in the answer would be another studio inside this one. */
const OwnTable = Schema.Tuple([
  Schema.Struct({
    variableStudioReference: Schema.Null,
    variables: CadVariableStudio.fields.variables,
  }),
]);
export const decodeOwnTable = Schema.decodeUnknownOption(OwnTable);
const isFeatureStatus = Schema.is(OnshapeFeatureStatus);
/** `isComplete` is false when Onshape left features out, which must never become a base. */
const FeatureList = Schema.Struct({
  isComplete: Schema.optionalKey(Schema.Literal(true)),
  features: Schema.Array(OnshapeFeature),
  featureStates: Schema.Record(Schema.String, Schema.Struct({ featureStatus: Schema.String })),
  serializationVersion: Schema.String,
  libraryVersion: Schema.Int,
  rollbackIndex: Schema.optionalKey(Schema.Int),
});
const FeatureStatuses = CadManifest.fields.featureStatuses;
const decodeFeatureStatuses = Schema.decodeUnknownEffect(FeatureStatuses);

const decodeMicroversion = Schema.decodeUnknownEffect(Microversion);
const decodeElements = Schema.decodeUnknownEffect(Elements);
const decodeVariableTables = Schema.decodeUnknownEffect(VariableTables);
const decodeFeatureList = Schema.decodeUnknownEffect(FeatureList);

const PartColor = Schema.Struct({
  partId: Schema.String,
  appearance: Schema.Struct({
    color: Schema.Struct({ red: Schema.Int, green: Schema.Int, blue: Schema.Int }),
    opacity: Schema.Int,
  }),
});
const PartBody = Schema.Struct({ partId: Schema.String, bodyType: Schema.String });
const decodeParts = Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown));
const decodePartColor = Schema.decodeUnknownOption(PartColor);
const decodePartBody = Schema.decodeUnknownOption(PartBody);
const isColor = Schema.is(CadColor);

/** The script's map of feature id to face ids, in Onshape's encoding of FeatureScript values. */
const FaceMakers = Schema.Struct({
  result: Schema.Struct({
    value: Schema.Array(
      Schema.Struct({
        key: Schema.Struct({ value: OnshapeFeatureId }),
        value: Schema.Struct({ value: Schema.Array(Schema.Struct({ value: Schema.String })) }),
      }),
    ),
  }),
});
const decodeFaceMakers = Schema.decodeUnknownEffect(FaceMakers);

/** Every character Onshape uses in feature ids, none of which can end a FeatureScript string. */
const SCRIPT_SAFE_ID = /^[\w+/=.-]+$/;
const faceMakersScript = (featureIds: ReadonlyArray<string>) =>
  `function(context is Context, queries) { var out = {}; for (var id in ${JSON.stringify(featureIds)}) { out[id] = transientQueriesToStrings(evaluateQuery(context, qCreatedBy(makeId(id), EntityType.FACE))); } return out; }`;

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
    return yield* new OnshapeUnavailableError({ maybeSent: true });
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
      Effect.andThen(Effect.fail(new OnshapeUnavailableError({ maybeSent: true }))),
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
    if (status !== 200 && status !== 404)
      return yield* new OnshapeUnavailableError({ maybeSent: true });
    const tables = status === 200 ? decodeOwnTable(body) : Option.none();
    if (Option.isSome(tables)) return { elementId, variables: tables.value[0].variables };
    yield* Effect.logWarning("A Variable Studio cannot be changed from here.", { status });
    return null;
  });

  /**
   * Onshape serves variables for a workspace only, so main is checked again after reading them.
   * Returns the microversion they belong to, which is where the other reads must be pinned. A
   * Variable Studio that cannot be reached is left out unless it is in `needed`: the part is complete without.
   */
  const variables = Effect.fn("PartStudioReads.variables")(function* (
    current: OnshapeMicroversionId,
    needed: ReadonlyArray<OnshapeElementId>,
  ) {
    let before = current;
    for (let attempt = 0; attempt < VARIABLE_READ_ATTEMPTS; attempt += 1) {
      const { body } = yield* get(`/variables/${workspace}/e/${studio.elementId}/variables`, {
        includeValuesAndReferencedVariables: "true",
      });
      const variableTables = yield* decodeVariableTables(body).pipe(Effect.catch(unexpected));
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
      const after = yield* microversion;
      if (after === before)
        return {
          microversionId: after,
          variableTables,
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
        Object.entries(list.featureStates).map(([featureId, { featureStatus }]) => [
          featureId,
          isFeatureStatus(featureStatus) ? featureStatus : "UNKNOWN",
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
    others: ReadonlyArray<OnshapeElementId>,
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
      partStudio: element.name,
      nameOf: (id: OnshapeElementId) =>
        elements.find((candidate) => candidate.id === id)?.name ?? "Variable Studio",
    };
  });

  /**
   * Null when Onshape has nothing to draw: it refuses the request or its answer is empty. The link is
   * not to blame, because the features are read first. Other refusals, such as a timeout, say nothing
   * about the model.
   */
  const bytes = Effect.fnUntraced(function* (path: string, accept: Accept, query?: Query) {
    const response = yield* bridge.call(getCall(path, query, accept));
    const { status } = response;
    if (status === 400 || status === 404 || response.bytes?.length === 0) return null;
    if (response.bytes !== undefined) return response.bytes;
    return yield* new OnshapeUnavailableError({ maybeSent: true });
  });

  /** Faces and edges always share a level of detail. Otherwise the edges drift off the faces. */
  const shapesAt = (microversionId: OnshapeMicroversionId, detail: "FINE" | "MEDIUM") =>
    Effect.all(
      {
        facesGlb: bytes(`${pinned(microversionId)}/gltf`, "model/gltf-binary", {
          precomputedLevelOfDetail: detail,
          outputSeparateFaceNodes: "true",
          outputFaceAppearances: "true",
        }),
        edgesJson: bytes(`${pinned(microversionId)}/tessellatededges`, "application/json", {
          precomputedLevelOfDetail: detail,
        }),
      },
      { concurrency: 2 },
    );

  /**
   * What the parts list adds to the shapes. Worth having, not worth failing for: a part without a color
   * is drawn gray, and one that is not known to be a solid is cut open without an inside.
   */
  const partDetails = (microversionId: OnshapeMicroversionId) =>
    get(`/parts/d/${studio.documentId}/m/${microversionId}/e/${studio.elementId}`).pipe(
      Effect.flatMap(({ body }) => decodeParts(body)),
      Effect.map((parts) => ({
        partColors: new Map(
          parts.flatMap((part) => {
            const decoded = decodePartColor(part);
            if (Option.isNone(decoded)) return [];
            const { partId, appearance } = decoded.value;
            const { red, green, blue } = appearance.color;
            const rgba = [red, green, blue, appearance.opacity];
            return isColor(rgba) ? [[partId, rgba] as const] : [];
          }),
        ),
        solidParts: new Map(
          parts.flatMap((part) =>
            Option.toArray(decodePartBody(part)).map(
              ({ partId, bodyType }) => [partId, bodyType === "solid"] as const,
            ),
          ),
        ),
      })),
      Effect.catch((cause) =>
        Effect.logWarning("Onshape did not list the parts.", { cause }).pipe(
          Effect.as({
            partColors: new Map<string, CadColor>(),
            solidParts: new Map<string, boolean>(),
          }),
        ),
      ),
    );

  /**
   * What `CadModels.save` draws, or null when Onshape has nothing to draw. Also works for a branch:
   * pass the branch's own microversion.
   */
  const geometry = Effect.fn("PartStudioReads.geometry")(function* (
    microversionId: OnshapeMicroversionId,
  ) {
    const shapes = yield* shapesAt(microversionId, "FINE").pipe(
      Effect.catchTags({ OnshapeTooLargeError: () => shapesAt(microversionId, "MEDIUM") }),
    );
    const { facesGlb, edgesJson } = shapes;
    if (facesGlb === null) {
      yield* Effect.logWarning("Onshape gave no model for a Part Studio.");
      return null;
    }
    return {
      facesGlb,
      // Only the faces can say that there are no parts. With parts, missing edges are an error.
      edgesJson: edgesJson ?? new Uint8Array(),
      ...(yield* partDetails(microversionId)),
    };
  });

  /**
   * Which features made each face, earliest first, or null when Onshape will not say. It allows few
   * of these calls and refills them slowly, so make it once per import or changed sync, and last.
   */
  const faceMakers = Effect.fn("PartStudioReads.faceMakers")(
    function* (microversionId: OnshapeMicroversionId, features: ReadonlyArray<OnshapeFeature>) {
      const makers = new Map<string, OnshapeFeatureId[]>();
      const featureIds = features
        .filter((feature) => feature.featureType !== "newSketch")
        .map((feature) => feature.featureId)
        .filter((featureId) => SCRIPT_SAFE_ID.test(featureId));
      if (featureIds.length === 0) return makers;
      const { body } = yield* answered({
        route: "read",
        method: "POST",
        path: `${pinned(microversionId)}/featurescript`,
        accountId,
        body: { btType: "BTFeatureScriptEvalCall-2377", script: faceMakersScript(featureIds) },
      });
      const { result } = yield* decodeFaceMakers(body);
      const facesOf = new Map(result.value.map(({ key, value }) => [key.value, value.value]));
      // The answer is sorted by id, so build order comes from the feature list.
      for (const featureId of featureIds)
        for (const { value: faceId } of facesOf.get(featureId) ?? [])
          makers.set(faceId, [...(makers.get(faceId) ?? []), featureId]);
      return makers;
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
    bytes(`${pinned(microversionId)}/featurescriptrepresentation`, "application/json");

  return { microversion, variables, features, names, geometry, faceMakers, sketchText };
};
export type Reads = ReturnType<typeof make>;
