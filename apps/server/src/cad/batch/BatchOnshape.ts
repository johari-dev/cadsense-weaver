import {
  CadManifest,
  type CadPartLook,
  type CadPartStudioRef,
  type OnshapeCall,
  OnshapeBlockedError,
  type CadVariableStudio,
  OnshapeElementId,
  OnshapeFeature,
  type OnshapeFeatureId,
  OnshapeFeatureStatus,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  OnshapeApiVersion,
  OnshapeVersionMismatchError,
  OnshapeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as OnshapeBridge from "../OnshapeBridge.ts";
import { decodeOwnTable } from "../mirror/PartStudioReads.ts";
import type { RobotRead } from "../mates/robotRead.ts";
import { TabDirectory } from "../variableUsers.ts";
import { type Insert, rowsOf } from "./placing.ts";

/** Onshape answered a call with a 4xx, so the call did nothing. */
export class OnshapeRejected extends Schema.TaggedError<OnshapeRejected>()("OnshapeRejected", {
  status: Schema.Int,
  message: Schema.NullOr(Schema.String),
}) {}

export const isRejected = Schema.is(OnshapeRejected);

const isFeatureStatus = Schema.is(OnshapeFeatureStatus);

export const ListDetails = Schema.Struct({
  serializationVersion: CadManifest.fields.serializationVersion,
  libraryVersion: CadManifest.fields.libraryVersion,
  featureStatuses: CadManifest.fields.featureStatuses,
});

const FeatureList = Schema.Struct({
  serializationVersion: Schema.optionalKey(Schema.String),
  libraryVersion: Schema.optionalKey(Schema.Int),
  features: Schema.Array(OnshapeFeature),
  featureStates: Schema.Record(Schema.String, Schema.Struct({ featureStatus: Schema.String })),
  rollbackIndex: Schema.Int,
  isComplete: Schema.Literal(true),
  sourceMicroversion: OnshapeMicroversionId,
});

const Tabs = Schema.Array(
  Schema.Struct({
    id: OnshapeElementId,
    name: Schema.String,
    elementType: Schema.optionalKey(Schema.String),
    microversionId: OnshapeMicroversionId,
  }),
);

/** A Part Studio's features. One without a state Onshape and we both know is `UNKNOWN`. */
export interface BranchFeatures {
  readonly details?: typeof ListDetails.Type;
  readonly features: ReadonlyArray<OnshapeFeature>;
  readonly statuses: Readonly<Record<OnshapeFeatureId, OnshapeFeatureStatus>>;
  /** False when features sit below the rollback bar. Those are not rebuilt, yet report `OK`. */
  readonly isRolledToEnd: boolean;
  /** The workspace's microversion this list belongs to. */
  readonly microversionId: OnshapeMicroversionId;
}

const Workspace = Schema.Struct({
  id: OnshapeWorkspaceId,
  name: Schema.String,
  /** A branch nobody has written to still has the microversion of the main it came from. */
  microversion: OnshapeMicroversionId,
});

const MergeAnswer = Schema.Struct({
  sourceDocumentMicroversionId: OnshapeMicroversionId,
  parentDocumentMicroversionId: OnshapeMicroversionId,
  resultDocumentMicroversionId: OnshapeMicroversionId,
});

const mapOf = <V extends Schema.Top>(value: V) =>
  Schema.Struct({
    value: Schema.Array(Schema.Struct({ key: Schema.Struct({ value: Schema.String }), value })),
  });
/** Each failed feature's evaluated `FeatureStatus`, by feature id. */
const FailureReasons = Schema.Struct({
  result: mapOf(mapOf(Schema.Struct({ value: Schema.Json }))),
});
const decodeNames = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ value: Schema.String })),
);
/** How many entries of a history Onshape gives, the newest ones. */
export const HISTORY_LENGTH = 50;
/** Newest first. `nextMicroversionId` is of the one before, and empty in the document's first. */
const decodeHistory = Schema.decodeUnknownOption(
  Schema.NonEmptyArray(
    Schema.Struct({
      microversionId: OnshapeMicroversionId,
      nextMicroversionId: Schema.optionalKey(
        Schema.NullOr(Schema.Union([Schema.Literal(""), OnshapeMicroversionId])),
      ),
      description: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeVersion = Schema.decodeUnknownOption(
  Schema.Struct({ sourceMicroversion: OnshapeMicroversionId }),
);
/**
 * The branch right after a write, or null when the answer does not say. Later it tells whether anything
 * else has happened there.
 */
const unreadVersion = { sourceMicroversion: Schema.optionalKey(Schema.Unknown) };
const versionIn = (body: unknown) =>
  Option.getOrNull(decodeVersion(body))?.sourceMicroversion ?? null;
const decodeParts = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      partId: Schema.String,
      name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      appearance: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            color: Schema.NullOr(
              Schema.Struct({ red: Schema.Int, green: Schema.Int, blue: Schema.Int }),
            ),
            opacity: Schema.optionalKey(Schema.NullOr(Schema.Int)),
          }),
        ),
      ),
    }),
  ),
);
export interface OnshapePart {
  readonly partId: string;
  readonly name: string | null;
  readonly color: readonly [red: number, green: number, blue: number] | null;
  readonly opacity: number;
}
/** Onshape's own properties, with the same ids in every document. Recorded from a real one. */
const PROPERTY = {
  name: "57f3fb8efa3416c06701d60d",
  appearance: "57f3fb8efa3416c06701d60c",
} as const;
/** Onshape answers 200 also for one it did not take, and says so inside. */
const LookAnswer = Schema.Struct({
  properties: Schema.Array(
    Schema.Struct({
      status: Schema.String,
      errorMessage: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});
/** Others could lead a request elsewhere, and were never seen. */
export const isPartId = (partId: string) => /^[A-Za-z0-9_+/-]+$/.test(partId);
const isJson = Schema.is(Schema.Json);
/** Whether both answers about an assembly are of the very one that was asked for. */
const isAnswerOf = (asked: {
  readonly documentId: string;
  readonly elementId: string;
  readonly microversionId: string;
}) => {
  const isDefinition = Schema.is(
    Schema.Struct({
      rootAssembly: Schema.Struct({
        documentId: Schema.Literal(asked.documentId),
        elementId: Schema.Literal(asked.elementId),
        documentMicroversion: Schema.Literal(asked.microversionId),
      }),
    }),
  );
  const isList = Schema.is(
    Schema.Struct({ sourceMicroversion: Schema.Literal(asked.microversionId) }),
  );
  return (definition: Schema.Json, list: Schema.Json) => isDefinition(definition) && isList(list);
};
const HoldAnswer = Schema.Struct({ feature: Schema.Struct({ featureId: Schema.String }) });
/** One group for each that was asked for, in that order, each with the ids of its new copies. */
const InsertAnswer = Schema.Struct({
  insertInstanceResponses: Schema.Array(
    Schema.Struct({
      occurrences: Schema.Array(Schema.Struct({ path: Schema.Array(Schema.String) })),
    }),
  ),
});
const decodeMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));

const sentence = (code: string) => {
  const words = code.replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** For reads a user action needs before it can change the batch. */
export const refusedMeansBlocked = <A, E>(
  effect: Effect.Effect<A, E | OnshapeRejected>,
): Effect.Effect<A, E | OnshapeBlockedError> =>
  Effect.catchIf(effect, isRejected, () =>
    Effect.fail(new OnshapeBlockedError({ reason: "blocked" })),
  );

type ApplyCall = Omit<Extract<OnshapeCall, { readonly route: "apply" }>, "route" | "accountId">;

/** The calls one batch may make. Those that write take the branch, except `merge`. */
export const make = (input: {
  readonly bridge: OnshapeBridge.OnshapeBridge["Service"];
  readonly source: CadPartStudioRef;
  readonly accountId: OnshapeUserId;
}) => {
  const { documentId, elementId, workspaceId: mainId } = input.source;
  const workspaces = `/documents/d/${documentId}/workspaces`;
  const studio = (workspaceId: OnshapeWorkspaceId) =>
    `/partstudios/d/${documentId}/w/${workspaceId}/e/${elementId}`;

  const answerTo = Effect.fn("BatchOnshape.answerTo")(function* (call: ApplyCall) {
    const { status, headers, body } = yield* input.bridge.call({
      ...call,
      route: "apply",
      accountId: input.accountId,
    });
    // The write may have landed even though its answer cannot be used.
    if (status >= 500)
      return yield* new OnshapeUnavailableError({ maybeSent: true, answer: "failed" });
    if (status < 200 || status >= 300) {
      return yield* new OnshapeRejected({
        status,
        message: Option.getOrNull(Option.map(decodeMessage(body), ({ message }) => message)),
      });
    }
    const actual = headers["x-api-version"];
    const expected = OnshapeApiVersion.literal;
    if (actual !== undefined && actual !== expected)
      return yield* new OnshapeVersionMismatchError({ expected, actual });
    return { headers, body };
  });
  const send = (call: ApplyCall) => answerTo(call).pipe(Effect.map(({ body }) => body));

  /** The branch's Part Studio. A batch that got hold of main's id must stop before it writes. */
  const branchStudio = (branchId: OnshapeWorkspaceId) => {
    if (branchId === mainId) throw new Error("A CAD batch tried to write to the main workspace.");
    return studio(branchId);
  };
  const featureIn = (branchId: OnshapeWorkspaceId, featureId: OnshapeFeatureId) =>
    `${branchStudio(branchId)}/features/featureid/${encodeURIComponent(featureId)}`;

  const sendFor = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    call: ApplyCall,
  ) =>
    send(call).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.catchTags({
        // Landed or not, an answer we cannot read proves nothing.
        SchemaError: () =>
          Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
      }),
    );

  const readAt = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    path: string,
  ) =>
    input.bridge.call({ route: "read", method: "GET", path, accountId: input.accountId }).pipe(
      Effect.filterOrFail(
        ({ status }) => status === 200,
        ({ status }) =>
          new OnshapeRejected({ status, message: "Weaver cannot read an earlier version." }),
      ),
      Effect.tap(({ headers }) => {
        const expected = OnshapeApiVersion.literal;
        const actual = headers["x-api-version"] ?? expected;
        return actual === expected
          ? Effect.void
          : Effect.fail(new OnshapeVersionMismatchError({ expected, actual }));
      }),
      Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(schema)(body)),
      Effect.catchTags({
        SchemaError: () =>
          Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
      }),
    );

  const asList = ({
    features,
    featureStates,
    rollbackIndex,
    sourceMicroversion,
    serializationVersion,
    libraryVersion,
  }: typeof FeatureList.Type): BranchFeatures => ({
    ...(serializationVersion !== undefined &&
      libraryVersion !== undefined && {
        details: {
          serializationVersion,
          libraryVersion,
          featureStatuses: Object.fromEntries(
            Object.entries(featureStates).map(([id, { featureStatus }]) => [
              id,
              isFeatureStatus(featureStatus) ? featureStatus : "UNKNOWN",
            ]),
          ),
        },
      }),
    features,
    isRolledToEnd: rollbackIndex === features.length,
    microversionId: sourceMicroversion,
    statuses: Object.fromEntries(
      features.map(({ featureId, suppressed }) => {
        const status = featureStates[featureId]?.featureStatus;
        const missing = suppressed === true ? "OK" : "UNKNOWN";
        return [featureId, isFeatureStatus(status) ? status : missing];
      }),
    ),
  });
  const listAt = (microversionId: OnshapeMicroversionId) =>
    readAt(
      FeatureList,
      `/partstudios/d/${documentId}/m/${microversionId}/e/${elementId}/features`,
    ).pipe(Effect.map(asList));

  return {
    microversion: (workspaceId: OnshapeWorkspaceId) =>
      sendFor(Schema.Struct({ microversion: OnshapeMicroversionId }), {
        method: "GET",
        path: `/documents/d/${documentId}/w/${workspaceId}/currentmicroversion`,
      }).pipe(Effect.map(({ microversion }) => microversion)),

    /** Onshape allows a user few of these, so a batch reads a list only where nothing else can tell. */
    features: (workspaceId: OnshapeWorkspaceId) =>
      sendFor(FeatureList, { method: "GET", path: `${studio(workspaceId)}/features` }).pipe(
        Effect.map(asList),
      ),

    /** The Part Studio at one version, which never changes any more. */
    listAt,
    featuresAt: (microversionId: OnshapeMicroversionId) =>
      listAt(microversionId).pipe(Effect.map(({ features }) => features)),

    /** A pinned directory can name all the studios even when some lack individual versions. */
    tabDirectoryAt: (microversionId: OnshapeMicroversionId) =>
      readAt(TabDirectory, `/documents/d/${documentId}/m/${microversionId}/elements`),

    /** The document's tabs at one version. Each has a version of its own, which changes only with that tab. */
    tabsAt: (microversionId: OnshapeMicroversionId) =>
      readAt(Tabs, `/documents/d/${documentId}/m/${microversionId}/elements`),

    /** Every workspace with exactly this name. */
    findBranches: (name: string) =>
      sendFor(Schema.Array(Workspace), { method: "GET", path: workspaces }).pipe(
        Effect.map((all) => all.filter((one) => one.name === name && one.id !== mainId)),
      ),

    createBranch: (name: string) =>
      sendFor(Workspace, {
        method: "POST",
        path: workspaces,
        body: { name, workspaceId: mainId },
      }),

    /** One table with all its rows, or null when it is gone. */
    readTable: (workspaceId: OnshapeWorkspaceId, { elementId: tab, name }: CadVariableStudio) =>
      input.bridge
        .call({
          route: "read",
          method: "GET",
          path: `/variables/d/${documentId}/w/${workspaceId}/e/${tab}/variables`,
          query: { includeValuesAndReferencedVariables: "true" },
          accountId: input.accountId,
        })
        .pipe(
          Effect.flatMap(({ status, body }) => {
            if (status === 404) return Effect.succeed(null);
            const table = status === 200 ? decodeOwnTable(body) : Option.none();
            if (Option.isSome(table))
              return Effect.succeed({ elementId: tab, name, variables: table.value[0].variables });
            const message = `Weaver cannot read the Variable Studio "${name}".`;
            return Effect.fail(new OnshapeRejected({ status, message }));
          }),
        ),

    /** What was done in a workspace, in any tab, newest first. */
    history: (workspaceId: OnshapeWorkspaceId) =>
      input.bridge
        .call({
          route: "read",
          method: "GET",
          path: `/documents/d/${documentId}/w/${workspaceId}/documenthistory`,
          accountId: input.accountId,
        })
        .pipe(
          Effect.flatMap(({ status, body }) => {
            const history = status === 200 ? decodeHistory(body) : Option.none();
            if (Option.isNone(history)) {
              const message = "Weaver cannot read the history of the temporary branch.";
              return Effect.fail(new OnshapeRejected({ status, message }));
            }
            const [last, ...earlier] = history.value;
            const entryOf = ({ microversionId, nextMicroversionId, description }: typeof last) => ({
              microversionId,
              before: nextMicroversionId || null,
              // "Sizes :: Set variable studio variables". A merge names no tab.
              tab: /^(.*?) :: /s.exec(description ?? "")?.[1] ?? null,
            });
            return Effect.succeed([entryOf(last), ...earlier.map(entryOf)] as const);
          }),
        ),

    /** Replaces the whole table. Onshape answers without a word, not even which version came of it. */
    writeTable: (
      branchId: OnshapeWorkspaceId,
      table: OnshapeElementId,
      rows: ReadonlyArray<Schema.JsonObject>,
    ) =>
      branchId === mainId
        ? Effect.die(new Error("A CAD batch tried to write a table in the main workspace."))
        : send({
            method: "POST",
            path: `/variables/d/${documentId}/w/${branchId}/e/${table}/variables`,
            body: rows,
          }).pipe(Effect.asVoid),

    /**
     * Puts copies on an assembly, all in one call, and gives the id of each. Loose and at the top level,
     * because nothing else was ever seen to work.
     */
    insertParts: (
      branchId: OnshapeWorkspaceId,
      assembly: OnshapeElementId,
      inserts: ReadonlyArray<Insert>,
    ) =>
      branchId === mainId
        ? Effect.die(new Error("A CAD batch tried to place parts in the main workspace."))
        : sendFor(InsertAnswer, {
            method: "POST",
            path: `/assemblies/d/${documentId}/w/${branchId}/e/${assembly}/transformedinstances`,
            body: {
              transformGroups: inserts.map(({ source, partId, place }) => ({
                instances: [
                  {
                    documentId: source.documentId,
                    ...(source.versionId !== null && { versionId: source.versionId }),
                    elementId: source.elementId,
                    partId,
                    isAssembly: false,
                    isWholePartStudio: false,
                  },
                ],
                transform: rowsOf(place),
              })),
            },
          }).pipe(
            Effect.flatMap(({ insertInstanceResponses }) => {
              const ids = insertInstanceResponses.flatMap(({ occurrences }) =>
                occurrences.flatMap(({ path }) => (path.length === 1 ? path : [])),
              );
              return ids.length === inserts.length
                ? Effect.succeed(ids)
                : Effect.fail(
                    new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" }),
                  );
            }),
          ),

    /**
     * Holds a part of an assembly to another one, right where both are, and gives the id of that. In Onshape it
     * is a group of the two. How it answers was never seen, so what came of it has to be read.
     */
    holdPart: (
      branchId: OnshapeWorkspaceId,
      assembly: OnshapeElementId,
      { name, members }: { readonly name: string; readonly members: readonly [string, string] },
    ) =>
      branchId === mainId
        ? Effect.die(new Error("A CAD batch tried to hold parts in the main workspace."))
        : sendFor(HoldAnswer, {
            method: "POST",
            path: `/assemblies/d/${documentId}/w/${branchId}/e/${assembly}/features`,
            body: {
              btType: "BTFeatureDefinitionCall-1406",
              feature: {
                btType: "BTMMateGroup-65",
                featureType: "mateGroup",
                name,
                suppressed: false,
                parameters: [
                  {
                    btType: "BTMParameterQueryWithOccurrenceList-67",
                    parameterId: "occurrencesQuery",
                    queries: members.map((id) => ({
                      btType: "BTMIndividualOccurrenceQuery-626",
                      path: [id],
                    })),
                  },
                ],
              },
            },
          }).pipe(Effect.map(({ feature }) => feature.featureId)),

    /**
     * All that Onshape says of an assembly at one version, which never changes any more. An answer about
     * anything else is none, or it could prove what is not so.
     */
    robotAt: Effect.fnUntraced(function* (
      assembly: OnshapeElementId,
      microversionId: OnshapeMicroversionId,
    ) {
      const path = `/assemblies/d/${documentId}/m/${microversionId}/e/${assembly}`;
      const query = { includeMateFeatures: "true", includeNonSolids: "true" };
      const ask = Effect.fnUntraced(function* (call: {
        readonly path: string;
        readonly query?: typeof query;
      }) {
        const { status, body } = yield* input.bridge.call({
          ...call,
          route: "read",
          method: "GET",
          accountId: input.accountId,
        });
        if (status === 200 && isJson(body)) return body;
        const message = "Weaver cannot read the mates of the assembly.";
        return yield* new OnshapeRejected({ status, message });
      });
      const [definition, list] = yield* Effect.all(
        [ask({ path, query }), ask({ path: `${path}/features` })],
        { concurrency: 2 },
      );
      const isAsked = isAnswerOf({ documentId, elementId: assembly, microversionId });
      if (!isAsked(definition, list)) {
        const message = "Onshape answered about another version of the assembly.";
        return yield* new OnshapeRejected({ status: 200, message });
      }
      return { definition, list } satisfies RobotRead;
    }),

    /**
     * Names and colors one part, in one call and one entry of the history. Doing it twice changes nothing
     * more. The rest of what it looks like stays.
     */
    setLook: (
      branchId: OnshapeWorkspaceId,
      { partId, opacity }: OnshapePart,
      { name, color }: Pick<CadPartLook, "name" | "color">,
    ) => {
      if (branchId === mainId || !isPartId(partId))
        return Effect.die(new Error("A CAD batch tried to name a part where it must not."));
      const properties = [
        ...(name === undefined ? [] : [{ propertyId: PROPERTY.name, value: name }]),
        ...(color === undefined
          ? []
          : [
              {
                propertyId: PROPERTY.appearance,
                value: {
                  isGenerated: false,
                  color: { red: color[0], green: color[1], blue: color[2] },
                  opacity,
                },
              },
            ]),
      ];
      return sendFor(LookAnswer, {
        method: "POST",
        path: `/metadata/d/${documentId}/w/${branchId}/e/${elementId}/p/${encodeURIComponent(partId)}`,
        body: { jsonType: "metadata-part", partId, properties },
      }).pipe(
        Effect.flatMap(({ properties }) => {
          const refused = properties.find(({ status }) => status !== "SUCCEEDED");
          return refused === undefined
            ? Effect.void
            : Effect.fail(
                new OnshapeRejected({ status: 200, message: refused.errorMessage || null }),
              );
        }),
      );
    },

    /** The parts that a Part Studio of this document has in a version. */
    parts: (microversionId: OnshapeMicroversionId, tab: OnshapeElementId) =>
      input.bridge
        .call({
          route: "read",
          method: "GET",
          path: `/parts/d/${documentId}/m/${microversionId}/e/${tab}`,
          accountId: input.accountId,
        })
        .pipe(
          Effect.flatMap(({ status, body }) => {
            // The whole tab may be gone.
            if (status === 404) return Effect.succeed([]);
            const parts = status === 200 ? decodeParts(body) : Option.none();
            if (Option.isSome(parts))
              return Effect.succeed(
                parts.value.map(({ partId, name = null, appearance }): OnshapePart => {
                  const { red, green, blue } = appearance?.color ?? {};
                  const isColored = red !== undefined && green !== undefined && blue !== undefined;
                  const color = isColored ? ([red, green, blue] as const) : null;
                  return { partId, name, color, opacity: appearance?.opacity ?? 255 };
                }),
              );
            const message = "Weaver cannot list the parts of a Part Studio.";
            return Effect.fail(new OnshapeRejected({ status, message }));
          }),
        ),

    /** Succeeds when the branch is already gone. */
    deleteBranch: (branchId: OnshapeWorkspaceId) =>
      branchId === mainId
        ? Effect.die(new Error("A batch tried to delete the main workspace."))
        : send({ method: "DELETE", path: `${workspaces}/${branchId}` }).pipe(
            Effect.catchIf(
              (error) => error._tag === "OnshapeRejected" && error.status === 404,
              () => Effect.void,
            ),
            Effect.asVoid,
          ),

    addFeature: (branchId: OnshapeWorkspaceId, { featureId: _ours, ...feature }: OnshapeFeature) =>
      sendFor(Schema.Struct({ ...unreadVersion, feature: OnshapeFeature }), {
        method: "POST",
        path: `${branchStudio(branchId)}/features`,
        body: { btType: "BTFeatureDefinitionCall-1406", feature },
      }).pipe(Effect.map((body) => ({ answer: body.feature, version: versionIn(body) }))),

    /**
     * The feature as Onshape stored it. An answer without it counts as lost. This call stores parameters
     * only: Onshape answers 200, and keeps the lines, the name and the suppression it had.
     */
    updateParameters: (branchId: OnshapeWorkspaceId, feature: OnshapeFeature) =>
      sendFor(Schema.Struct({ ...unreadVersion, features: Schema.Array(OnshapeFeature) }), {
        method: "POST",
        path: `${branchStudio(branchId)}/features/updates`,
        body: { btType: "BTUpdateFeaturesCall-1748", features: [feature] },
      }).pipe(
        Effect.flatMap((body) => {
          const answer = body.features.find(({ featureId }) => featureId === feature.featureId);
          return answer === undefined
            ? Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" }))
            : Effect.succeed({ answer, version: versionIn(body) });
        }),
      ),

    /** The same for a change of anything else, which this call stores as a whole. */
    replaceFeature: (branchId: OnshapeWorkspaceId, feature: OnshapeFeature) =>
      sendFor(Schema.Struct({ ...unreadVersion, feature: OnshapeFeature }), {
        method: "POST",
        path: featureIn(branchId, feature.featureId),
        body: { btType: "BTFeatureDefinitionCall-1406", feature },
      }).pipe(
        Effect.flatMap((body) =>
          body.feature.featureId === feature.featureId
            ? Effect.succeed({ answer: body.feature, version: versionIn(body) })
            : Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
        ),
      ),

    deleteFeature: (branchId: OnshapeWorkspaceId, featureId: OnshapeFeatureId) =>
      send({
        method: "DELETE",
        path: featureIn(branchId, featureId),
      }).pipe(Effect.map((body) => ({ version: versionIn(body) }))),

    /** New features go in at the rollback bar. `left` is how many moves Onshape still allows, if it says. */
    moveRollbackBar: (branchId: OnshapeWorkspaceId, rollbackIndex: number) =>
      answerTo({
        method: "POST",
        path: `${branchStudio(branchId)}/features/rollback`,
        body: { rollbackIndex },
      }).pipe(
        Effect.map(({ headers, body }) => {
          const left = Number.parseInt(headers["x-rate-limit-remaining"] ?? "", 10);
          return { left: Number.isNaN(left) ? null : left, version: versionIn(body) };
        }),
      ),

    /**
     * Why each feature failed. Changes nothing, although it is a POST. Onshape allows few of these, so
     * one call covers them all.
     */
    failureReasons: (
      workspaceId: OnshapeWorkspaceId,
      featureIds: ReadonlyArray<OnshapeFeatureId>,
    ) =>
      sendFor(FailureReasons, {
        method: "POST",
        path: `${studio(workspaceId)}/featurescript`,
        body: {
          btType: "BTFeatureScriptEvalCall-2377",
          script: `function(context is Context, queries) { var reasons = {}; for (var id in ${JSON.stringify(featureIds)}) { reasons[id] = getFeatureStatus(context, makeId(id)); } return reasons; }`,
        },
      }).pipe(
        Effect.map(
          ({ result }) =>
            new Map(
              result.value.map(({ key, value: status }) => {
                const values = new Map(
                  status.value.map((entry) => [entry.key.value, entry.value.value]),
                );
                const code = values.get("statusEnum");
                const faulty = Option.getOrUndefined(decodeNames(values.get("faultyParameters")));
                return [
                  key.value,
                  {
                    reason: typeof code === "string" ? sentence(code) : null,
                    parameterId: faulty?.[0]?.value ?? null,
                  },
                ];
              }),
            ),
        ),
      ),

    merge: (branchId: OnshapeWorkspaceId) =>
      sendFor(MergeAnswer, {
        method: "POST",
        path: `/documents/${documentId}/workspaces/${mainId}/merge`,
        body: { type: "workspace", id: branchId },
      }).pipe(
        Effect.map((answer) => ({
          mergedFrom: answer.sourceDocumentMicroversionId,
          mergedInto: answer.parentDocumentMicroversionId,
          microversionId: answer.resultDocumentMicroversionId,
        })),
      ),
  };
};
export type BatchOnshape = ReturnType<typeof make>;
