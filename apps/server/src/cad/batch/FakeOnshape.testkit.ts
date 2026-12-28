import {
  type OnshapeCall,
  type OnshapeError,
  OnshapeBlockedError,
  OnshapeFeature,
  OnshapeFeatureId,
  type OnshapeFeatureStatus,
  OnshapeMicroversionId,
  type OnshapeResponse,
  OnshapeUnavailableError,
  OnshapeWorkspaceId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sameJson } from "../mirror/featureList.ts";

/**
 * One Onshape document that behaves as the real service was observed to: merges that silently pick a
 * side and answer 200, failed rebuilds behind a 200, ids that replace the caller's, readable picks
 * frozen when their ids come back, and one document-wide microversion per workspace.
 */

export interface Studio {
  readonly features: ReadonlyArray<OnshapeFeature>;
  readonly rollbackIndex: number;
}
interface Workspace {
  readonly id: OnshapeWorkspaceId;
  readonly name: string;
  readonly microversion: OnshapeMicroversionId;
  /** Newest first, each with the one before it, and the tab in front of what was done. */
  readonly history: ReadonlyArray<{
    readonly description: string;
    readonly microversionId: OnshapeMicroversionId;
    /** Of the entry before it. The very first one has an empty text here. */
    readonly nextMicroversionId: OnshapeMicroversionId | "";
  }>;
  readonly studio: Studio;
  readonly tabs: Readonly<Record<string, Studio>>;
  /** What the branch started from, for the three-way merge. */
  readonly origin: Studio;
  /** The rows of each Variable Studio, by its tab. */
  readonly tables: Tables;
  readonly originTables: Tables;
  /** What was put on each assembly, by its tab. */
  readonly robots: Robots;
  readonly originRobots: Robots;
  /** What holds pieces together on each assembly, by its tab. */
  readonly groups: Groups;
  readonly originGroups: Groups;
  /** What somebody has set, by the part's id. */
  readonly looks: Looks;
  readonly originLooks: Looks;
}

export interface FakeLook {
  readonly name?: string;
  readonly appearance?: Schema.JsonObject;
}
type Looks = Readonly<Record<string, FakeLook>>;
/** As recorded from real Onshape. */
const NAME = "57f3fb8efa3416c06701d60d";
const APPEARANCE = "57f3fb8efa3416c06701d60c";
const decodeLookCall = Schema.decodeUnknownSync(
  Schema.Struct({
    jsonType: Schema.Literal("metadata-part"),
    partId: Schema.String,
    properties: Schema.NonEmptyArray(
      Schema.Union([
        Schema.Struct({
          propertyId: Schema.Literal(NAME),
          value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
        }),
        Schema.Struct({
          propertyId: Schema.Literal(APPEARANCE),
          value: Schema.Struct({
            isGenerated: Schema.Literal(false),
            opacity: Schema.Int,
            color: Schema.Struct({ red: Schema.Int, green: Schema.Int, blue: Schema.Int }),
          }),
        }),
      ]),
    ),
  }),
  { onExcessProperty: "error" },
);

/** A piece at the top of an assembly that has a place. */
export interface FakeCopy {
  readonly id: string;
  readonly name: string;
  readonly partId: string;
  readonly suppressed?: true;
  readonly fixed?: true;
  /** Of the document's main Part Studio when left out. */
  readonly source?: {
    readonly documentId: string;
    readonly elementId: string;
    readonly versionId?: string;
  };
  /** Row by row, in meters. One that is held by a mate goes where the part's features put it. */
  readonly transform:
    | ReadonlyArray<number>
    | ((features: ReadonlyArray<OnshapeFeature>) => ReadonlyArray<number>);
}
type Robots = Readonly<Record<string, ReadonlyArray<FakeCopy>>>;
/** Pieces at the top of an assembly that Onshape keeps as they are to each other. */
interface FakeGroup {
  readonly id: string;
  readonly name: string;
  readonly members: ReadonlyArray<string>;
}
type Groups = Readonly<Record<string, ReadonlyArray<FakeGroup>>>;
/** Seen on real Onshape: it takes a group like this one. */
const decodeHoldCall = Schema.decodeUnknownSync(
  Schema.Struct({
    btType: Schema.Literal("BTFeatureDefinitionCall-1406"),
    feature: Schema.Struct({
      btType: Schema.Literal("BTMMateGroup-65"),
      featureType: Schema.Literal("mateGroup"),
      name: Schema.String,
      suppressed: Schema.Literal(false),
      parameters: Schema.Tuple([
        Schema.Struct({
          btType: Schema.Literal("BTMParameterQueryWithOccurrenceList-67"),
          parameterId: Schema.Literal("occurrencesQuery"),
          queries: Schema.Array(
            Schema.Struct({
              btType: Schema.Literal("BTMIndividualOccurrenceQuery-626"),
              path: Schema.Tuple([Schema.String]),
            }),
          ),
        }),
      ]),
    }),
  }),
  { onExcessProperty: "error" },
);
/** Not turned, that far along X. */
export const rowsAt = (x: number) => [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export interface FakeRow {
  readonly name: string;
  readonly type: string;
  readonly expression: string;
  readonly description: string;
}
/** Another Part Studio of the document, with one feature. */
export interface FakeStudio {
  readonly tab: string;
  readonly name: string;
  /** Tabs of Variable Studios. */
  readonly uses: ReadonlyArray<string>;
  /** What its feature says, which is a use of the first size when left out. */
  readonly feature?: Readonly<Record<string, Schema.Json>>;
  readonly status?: (tables: Tables) => OnshapeFeatureStatus;
  readonly isRolledBack?: boolean;
  /** How it names what it uses, when that is not simply a tab of this document. */
  readonly reference?: Readonly<Record<string, Schema.Json>>;
}
type Tables = Readonly<Record<string, ReadonlyArray<FakeRow>>>;
export const tableName = (tab: string) => (tab.startsWith("b") ? "Sizes" : `Table ${tab[0]}`);
const setsTable = (tab: string, name = tableName(tab)) =>
  `${name} :: Set variable studio variables`;

/** An assembly in the same document. A copy has its part for as long as the feature that makes it is there. */
export interface FakeAssembly {
  readonly name: string;
  readonly copies: ReadonlyArray<{ readonly name: string; readonly madeBy: OnshapeFeatureId }>;
  /** As Onshape lists them, without `partId`: main has one, and branches have lost it. */
  readonly others?: ReadonlyArray<Readonly<Record<string, Schema.Json>>>;
}

type Answer = Partial<OnshapeResponse> & { readonly status: number };

/** Interferes with the next call that matches, once. */
export interface Interference {
  readonly on: (call: OnshapeCall) => boolean;
  readonly before?: Effect.Effect<void>;
  readonly after?: Effect.Effect<void>;
  /** `request` never arrives, `answer` is lost after the call took effect. */
  readonly lose?: "request" | "answer";
  /** Arrives twice and gives the second answer, as when a browser sends it again. With `answer` or
   * `fail`, only the first takes effect. */
  readonly twice?: true;
  /** Answers this without doing anything. */
  readonly answer?: Answer | ((call: OnshapeCall) => Answer);
  readonly fail?: OnshapeError;
}

type Parameter = { readonly parameterId: string; readonly [key: string]: Schema.Json };
const decodeParameters = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.StructWithRest(Schema.Struct({ parameterId: Schema.String }), [
      Schema.Record(Schema.String, Schema.Json),
    ]),
  ),
);
const parametersOf = (feature: OnshapeFeature): ReadonlyArray<Parameter> =>
  decodeParameters(feature.parameters ?? []);
export const valueOf = (feature: OnshapeFeature | undefined, parameterId: string) => {
  const parameter = feature && parametersOf(feature).find((one) => one.parameterId === parameterId);
  return parameter?.expression ?? parameter?.value ?? parameter?.queries;
};
export const withParameter = (
  feature: OnshapeFeature,
  parameterId: string,
  change: { readonly [key: string]: Schema.Json },
): OnshapeFeature => ({
  ...feature,
  parameters: parametersOf(feature).map((one) =>
    one.parameterId === parameterId ? { ...one, ...change } : one,
  ),
});

const decodeFeatureCall = Schema.decodeUnknownSync(
  Schema.Struct({ feature: Schema.Record(Schema.String, Schema.Json) }),
);
const decodeUpdateCall = Schema.decodeUnknownSync(
  Schema.Struct({ features: Schema.Array(OnshapeFeature) }),
);
const decodeRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      expression: Schema.String,
      description: Schema.String,
    }),
    // Real Onshape works the value out itself.
  ),
  { onExcessProperty: "error" },
);
const decodeRollbackCall = Schema.decodeUnknownSync(Schema.Struct({ rollbackIndex: Schema.Int }));
const decodeCreateCall = Schema.decodeUnknownSync(
  Schema.Struct({ name: Schema.String, workspaceId: OnshapeWorkspaceId }),
);
const decodeMergeCall = Schema.decodeUnknownSync(Schema.Struct({ id: OnshapeWorkspaceId }));
const decodeInsertCall = Schema.decodeUnknownSync(
  Schema.Struct({
    transformGroups: Schema.Array(
      Schema.Struct({
        instances: Schema.Tuple([
          Schema.Struct({
            documentId: Schema.String,
            versionId: Schema.optionalKey(Schema.String),
            elementId: Schema.String,
            partId: Schema.String,
            isAssembly: Schema.Literal(false),
            isWholePartStudio: Schema.Literal(false),
          }),
        ]),
        transform: Schema.Array(Schema.Finite).check(
          Schema.isMinLength(16),
          Schema.isMaxLength(16),
        ),
      }),
    ),
  }),
  { onExcessProperty: "error" },
);
const decodeScriptCall = Schema.decodeUnknownSync(Schema.Struct({ script: Schema.String }));

const decodeFeature = Schema.decodeUnknownSync(OnshapeFeature);
const decodeIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const text = (value: unknown) => JSON.stringify(value) ?? "";

export const isAskWhy = (call: OnshapeCall) => call.path.endsWith("/featurescript");
const isWrite = (call: OnshapeCall) => call.method !== "GET" && !isAskWhy(call);
export const isListRead = (call: OnshapeCall) =>
  call.method === "GET" && call.path.endsWith("/features");
export const isTabsRead = (call: OnshapeCall) => call.path.endsWith("/elements");
export const isAssemblyRead = (call: OnshapeCall) =>
  call.method === "GET" && call.path.startsWith("/assemblies/");
/** Row by row. How much Onshape forgives is not known, only that six digits are too few. */
const isRigid = (rows: ReadonlyArray<number>) =>
  [0, 1, 2].every((one) =>
    [0, 1, 2].every((other) => {
      const dot = [0, 4, 8].reduce((sum, row) => sum + rows[row + one]! * rows[row + other]!, 0);
      return Math.abs(dot - (one === other ? 1 : 0)) < 1e-9;
    }),
  );
export const isSetLook = (call: OnshapeCall) => call.path.startsWith("/metadata/");
export const isInsert = (call: OnshapeCall) => call.path.endsWith("/transformedinstances");
/** Holds a new part of an assembly to another one. */
export const isHold = (call: OnshapeCall) =>
  call.method === "POST" && /^\/assemblies\/.*\/features$/.test(call.path);
/** The mates of an assembly in full, at one version. */
export const isMatesRead = (call: OnshapeCall) => isAssemblyRead(call) && isListRead(call);
/** Faces, edges and colors, which come over the read route. */
export const isShapeRead = (call: OnshapeCall) =>
  call.route === "read" &&
  ![isTabsRead, isAssemblyRead, isTableRead, isHistoryRead].some((is) => is(call));
export const isBarMove = (call: OnshapeCall) => call.path.endsWith("/features/rollback");
export const isMerge = (call: OnshapeCall) => call.path.endsWith("/merge");
export const isTableRead = (call: OnshapeCall) =>
  call.method === "GET" && call.path.endsWith("/variables");
export const isHistoryRead = (call: OnshapeCall) =>
  call.method === "GET" && call.path.endsWith("/documenthistory");
export const isTableWrite = (call: OnshapeCall) =>
  call.method === "POST" && call.path.endsWith("/variables");
export const isAdd = (call: OnshapeCall) =>
  call.method === "POST" && call.path.endsWith("/features");
const isFeature = (call: OnshapeCall) => call.path.includes("/features/featureid/");
/** Of parameters only. Real Onshape answers 200 to anything else and leaves it as it was. */
const isParameterUpdate = (call: OnshapeCall) => call.path.endsWith("/features/updates");
export const isUpdate = (call: OnshapeCall) =>
  isParameterUpdate(call) || (call.method === "POST" && isFeature(call));
/** What either call for an update answers when Onshape now has these features. */
export const updateAnswer =
  (features: ReadonlyArray<OnshapeFeature>) =>
  (call: OnshapeCall): Answer => {
    const id = decodeURIComponent(call.path.split("/featureid/")[1] ?? "");
    const feature = features.find(({ featureId }) => featureId === id);
    return { status: 200, body: isParameterUpdate(call) ? { features } : { feature } };
  };
export const isDeleteFeature = (call: OnshapeCall) => call.method === "DELETE" && isFeature(call);
export const isCreateBranch = (call: OnshapeCall) =>
  call.method === "POST" && call.path.endsWith("/workspaces");
export const isDeleteBranch = (call: OnshapeCall) =>
  call.method === "DELETE" && /\/workspaces\/[0-9a-f]{24}$/.test(call.path);

/** Seen on real Onshape: `##` is a `#`, and `#word` is the value of that parameter, or `?` without one. */
const nameShown = (feature: OnshapeFeature) =>
  feature.name.replaceAll(/##|#(\w+)/g, (text, id: string | undefined) => {
    if (id === undefined) return text.slice(1);
    // A variable's value stands in the parameter for its kind.
    const kind = String(valueOf(feature, "variableType") ?? "LENGTH").toLowerCase();
    const isValue = feature.featureType === "assignVariable" && id === "value";
    const value = valueOf(feature, isValue ? `${kind}Value` : id);
    return value === undefined ? "?" : String(value);
  });

const asRead = (workspace: Workspace): Workspace => ({
  ...workspace,
  studio: {
    ...workspace.studio,
    features: workspace.studio.features.map((one) => ({ ...one, name: shownName(one) })),
  },
});

export const makeFakeOnshape = (
  initial: ReadonlyArray<OnshapeFeature>,
  /** The parts that these features make. When left out, each extrude makes one, which has its id. */
  partsOf?: (features: ReadonlyArray<OnshapeFeature>) => ReadonlyArray<string>,
) => {
  let counter = 0;
  const nextHex = () => (++counter).toString(16).padStart(24, "0");
  const nextMicroversion = () => OnshapeMicroversionId.make(nextHex());

  const mainId = OnshapeWorkspaceId.make("a".repeat(24));
  const workspaces = new Map<OnshapeWorkspaceId, Workspace>();
  /** What each version was, which stays readable. */
  const versions = new Map<string, Workspace>();
  /** Those that main had. A branch begins with one of them. */
  const mainVersions = new Set<string>();
  const interferences: Array<Interference> = [];
  const events: Array<string> = [];
  const calls: Array<OnshapeCall> = [];
  const hiddenStates = new Set<string>();
  const assemblies: Array<FakeAssembly> = [];
  const studios: Array<FakeStudio> = [];
  /** Of Variable Studios that somebody has renamed. */
  const names = new Map<string, string>();
  /** Which Variable Studios have others inside, by tab. */
  const inside = new Map<string, ReadonlyArray<string>>();
  /** Geometry that nothing is left of, and whether main has lost it too. */
  const goneGeometry = new Map<string, { readonly inMain: boolean }>();
  const storage = new Map<
    string,
    (usual: OnshapeFeature, earlier: ReadonlyArray<OnshapeFeature>) => OnshapeFeature
  >();
  let unreadLists = 0;
  let barMovesLeft = Number.POSITIVE_INFINITY;
  let barStaysBeforeNew = false;
  let namesVersions = true;
  const quietVersion = { sourceMicroversion: null };
  const forcedStates = new Map<string, OnshapeFeatureStatus>();
  let onWrite: (call: OnshapeCall) => void = () => undefined;
  let warp: (copies: ReadonlyArray<FakeCopy>) => ReadonlyArray<FakeCopy> = (copies) => copies;
  let warpByHold: typeof warp = (copies) => copies;
  let solved: typeof warp = (copies) => copies;
  /** What the next copies and groups are called, in this order. Else they get made up ones. */
  const ids = { copies: [] as Array<string>, groups: [] as Array<string> };
  /** Says something else than the stand-in would, for as long as it is there. */
  let late: { readonly on: (call: OnshapeCall) => boolean; readonly times: number } | null = null;
  /** What such reads still answer from, and how often. */
  const behind = new Map<string, { readonly from: Workspace; left: number }>();
  let overlay = (_call: OnshapeCall, usual: OnshapeResponse) => usual;
  let mergesRobots = true;
  let mergesHolds = true;
  let mergesLooks = true;

  /**
   * What saving does to a feature: new node ids, filled-in ids, frozen picks, and dropped queries. Picks
   * that were there before (`isRecorded`) keep their text beside their ids, as in recorded lists.
   */
  const stored = (
    feature: { readonly [key: string]: Schema.Json },
    isRecorded = false,
  ): Schema.JsonObject => {
    const visit = (value: Schema.Json, isInConstraint: boolean): Schema.Json => {
      if (Array.isArray(value))
        return value.map((item: Schema.Json) => visit(item, isInConstraint));
      if (typeof value !== "object" || value === null) return value;
      const object = value as Schema.JsonObject;
      const isConstraint = isInConstraint || object.btType === "BTMSketchConstraint-2";
      const visited = Object.fromEntries(
        Object.entries(object).map(([key, item]) => [key, visit(item, isConstraint)]),
      );
      const ids = object.deterministicIds;
      const sentIds = Array.isArray(ids) && ids.length > 0;
      const query = object.queryString;

      if (isConstraint && typeof query === "string" && query !== "") {
        return {
          ...visited,
          nodeId: `M${nextHex()}`,
          queryString: "",
          queryStatement: null,
          // The same geometry gets the same id, and `removeGeometry` can still find it by name.
          deterministicIds: sentIds ? ids : [`J${query.replaceAll(/\W/g, "")}`],
        };
      }

      // A pick by id alone gets a query of its own, except in a sketch.
      if (sentIds && (typeof query !== "string" || query === "")) {
        const isSketch = feature.featureType === "newSketch";
        return {
          ...visited,
          nodeId: `M${nextHex()}`,
          queryString: isSketch ? "" : `query=qCompressed(1.0,"made from ${ids.join()}",id);`,
        };
      }
      if (typeof query !== "string" || query === "") {
        return Array.isArray(ids) ? { ...visited, nodeId: `M${nextHex()}` } : visited;
      }
      return {
        ...visited,
        nodeId: `M${nextHex()}`,
        queryString:
          sentIds && !isRecorded && !query.includes("qCompressed(")
            ? `query=qCompressed(1.0,"frozen from ${query.replaceAll('"', "'")}",id);`
            : query,
        deterministicIds: sentIds ? ids : [`J${nextHex()}`],
      };
    };
    const saved = { ...(visit(feature, false) as Schema.JsonObject), nodeId: `M${nextHex()}` };
    const lists = ["entities", "constraints"].flatMap((key) =>
      key in saved ? [[key, numbered(saved[key as keyof typeof saved])]] : [],
    );
    return { ...saved, ...Object.fromEntries(lists) };
  };

  /** Lines and constraints get their numbers anew, each constraint type from 1. Seen on real Onshape. */
  const numbered = (list: Schema.Json | undefined) => {
    if (!Array.isArray(list)) return list;
    const counts = new Map<Schema.Json | undefined, number>();
    return list.map((item: Schema.JsonObject) => {
      const count = (counts.get(item.constraintType) ?? 0) + 1;
      counts.set(item.constraintType, count);
      return { ...item, index: count };
    });
  };

  /** Picks as Onshape reports them now: empty where the geometry is gone, or before a first rebuild. */
  const resolved = (feature: OnshapeFeature, { isUnread = false, inMain = false } = {}) =>
    decodeFeature(
      JSON.parse(JSON.stringify(feature), (_key, value: unknown) => {
        if (typeof value !== "object" || value === null || !("deterministicIds" in value)) {
          return value;
        }
        // Seen on real Onshape: a reference without a query gets another node id with every read.
        const isBare = "queryString" in value && value.queryString === "";
        const shown = { ...value, ...(isBare ? { nodeId: `M${nextHex()}` } : {}) };
        const pick = JSON.stringify(value);
        const isGone =
          isUnread ||
          [...goneGeometry].some(
            ([geometry, gone]) => pick.includes(geometry) && (gone.inMain || !inMain),
          );
        return isGone ? { ...shown, deterministicIds: [] } : shown;
      }),
    );

  /** Every table is one that this Part Studio uses. */
  const sharedNames = (tables: Tables) =>
    Object.values(tables).flatMap((rows) => rows.map(({ name }) => name));
  const statusesOf = (studio: Studio, tables: Tables) => {
    // Every Part Studio starts with these.
    const earlier = new Set<string>(["Origin", "Top", "Front", "Right"]);
    const variables = new Set(sharedNames(tables));
    return new Map(
      studio.features.map((feature): [string, OnshapeFeatureStatus] => {
        const body = text(feature.parameters ?? []);
        const references = [...body.matchAll(/makeId\(\\"([^"\\]+)\\"\)/g)].map(([, id]) => id!);
        const used = [...body.matchAll(/"expression":"[^"]*#(\w+)/g)].map(([, name]) => name!);
        const works =
          references.every((id) => earlier.has(id)) &&
          used.every((name) => variables.has(name)) &&
          !body.includes("999 mm");
        if (works) earlier.add(feature.featureId);
        const variable = valueOf(feature, "name");
        if (feature.featureType === "assignVariable" && typeof variable === "string") {
          variables.add(variable);
        }
        return [
          feature.featureId,
          forcedStates.get(feature.name) ??
            (works ? (body.includes("77 mm") ? "WARNING" : "OK") : "ERROR"),
        ];
      }),
    );
  };

  /** Seen on real Onshape: a change to a Variable Studio gives every tab a new version, also where a feature names it. */
  const withNewTabVersions = (studio: Studio): Studio => ({
    ...studio,
    features: studio.features.map((feature) => {
      const before = JSON.stringify(feature);
      const after = before.replaceAll(
        /("namespace":"e[0-9a-f]{24}::m)[0-9a-f]{24}"/g,
        (_, tab: string) => `${tab}${nextHex()}"`,
      );
      return after === before ? feature : decodeFeature(JSON.parse(after));
    }),
  });

  const save = (
    workspace: Workspace,
    studio: Studio,
    tables = workspace.tables,
    description = "Plate :: Changes a feature",
  ) => {
    const microversion = nextMicroversion();
    const before = workspace.microversion;
    const entry = { description, microversionId: microversion, nextMicroversionId: before };
    const history = [entry, ...workspace.history];
    const moved = tables === workspace.tables ? studio : withNewTabVersions(studio);
    const next = { ...workspace, studio: moved, tables, microversion, history };
    workspaces.set(workspace.id, next);
    versions.set(microversion, next);
    if (next.id === mainId) mainVersions.add(microversion);
    return next;
  };

  const start: Studio = {
    features: initial.map((feature) => stored(feature, true) as OnshapeFeature),
    rollbackIndex: initial.length,
  };
  const create = (
    id: OnshapeWorkspaceId,
    name: string,
    from: Studio,
    at: OnshapeMicroversionId,
    tables: Tables = {},
    history: Workspace["history"] = [
      { description: "Created document", microversionId: at, nextMicroversionId: "" },
    ],
    robots: Robots = {},
    looks: Looks = {},
    groups: Groups = {},
    tabs: Workspace["tabs"] = {},
  ) => {
    const workspace: Workspace = {
      id,
      name,
      microversion: at,
      history,
      studio: from,
      tabs,
      origin: from,
      tables,
      originTables: tables,
      robots,
      originRobots: robots,
      groups,
      originGroups: groups,
      looks,
      originLooks: looks,
    };
    workspaces.set(id, workspace);
    versions.set(at, workspace);
    if (workspace.id === mainId) mainVersions.add(at);
    return workspace;
  };
  create(mainId, "Main", start, nextMicroversion());

  /** Field by field, the branch winning ties and any deletion winning outright. Never complains. */
  const merged = (main: Studio, branch: Workspace): Studio => {
    const find = (studio: Studio, id: string) =>
      studio.features.find((feature) => feature.featureId === id);
    const features = main.features.flatMap((ours) => {
      const theirs = find(branch.studio, ours.featureId);
      const origin = find(branch.origin, ours.featureId);
      if (theirs === undefined) return origin === undefined ? [ours] : [];
      if (origin === undefined) return [theirs];
      const parameters = parametersOf(ours).map((parameter) => {
        const id = parameter.parameterId;
        const changed = text(valueOf(theirs, id)) !== text(valueOf(origin, id));
        return changed
          ? (parametersOf(theirs).find((one) => one.parameterId === id) ?? parameter)
          : parameter;
      });
      const suppressed = theirs.suppressed !== origin.suppressed ? theirs : ours;
      const { name } = theirs.name !== origin.name ? theirs : ours;
      const drawing = ["entities", "constraints"].flatMap((key) => {
        const value = text(theirs[key]) !== text(origin[key]) ? theirs[key] : ours[key];
        return value === undefined ? [] : [[key, value] as const];
      });
      return [
        {
          ...ours,
          ...Object.fromEntries(drawing),
          name,
          suppressed: suppressed.suppressed ?? false,
          parameters,
        },
      ];
    });
    branch.studio.features.forEach((feature, index) => {
      if (find(branch.origin, feature.featureId) || find(main, feature.featureId)) return;
      const previous = branch.studio.features[index - 1];
      const at = features.findIndex((one) => one.featureId === previous?.featureId);
      features.splice(at === -1 && previous !== undefined ? features.length : at + 1, 0, feature);
    });
    return { features, rollbackIndex: features.length };
  };

  const ok = (body?: unknown): OnshapeResponse => ({
    status: 200,
    headers: { "x-api-version": "v17" },
    ...(body === undefined ? {} : { body }),
  });
  const refuse = (status: number, message: string): OnshapeResponse => ({
    status,
    headers: { "x-api-version": "v17" },
    body: { message, status },
  });

  const assemblyTabs = () =>
    assemblies.map(({ name }, index) => ({
      id: `${index}`.padStart(24, "5"),
      name,
      elementType: "ASSEMBLY",
    }));

  const tabVersions = new Map<string, string>();
  /** The same for the same content. */
  const tabVersionOf = (content: string) => {
    const version = tabVersions.get(content) ?? `${tabVersions.size}`.padStart(24, "7");
    tabVersions.set(content, version);
    return version;
  };
  /** The Part Studio's features as a read of them answers. */
  const listOf = ({ id, studio, tables, microversion }: Workspace) => {
    const states = [...statusesOf(studio, tables)].filter(([key]) => !hiddenStates.has(key));
    const isUnread = unreadLists > 0;
    if (isUnread) unreadLists -= 1;
    return {
      ...studio,
      features: studio.features.map((feature) =>
        resolved(feature, { isUnread, inMain: id === mainId }),
      ),
      isComplete: true,
      featureStates: Object.fromEntries(
        states.map(([key, featureStatus]) => [key, { featureStatus, inactive: false }]),
      ),
      sourceMicroversion: microversion,
    };
  };

  const partsIn = ({ features }: Studio): ReadonlyArray<string> =>
    partsOf?.(features) ??
    features.flatMap(({ featureId, featureType, suppressed }) =>
      featureType === "extrude" && suppressed !== true ? featureId : [],
    );

  const perform = (call: OnshapeCall): OnshapeResponse => {
    const body = "body" in call ? call.body : undefined;
    if (isCreateBranch(call)) {
      const { name, workspaceId } = decodeCreateCall(body);
      const from = workspaces.get(workspaceId)!;
      return ok(
        create(
          OnshapeWorkspaceId.make(nextHex()),
          name,
          from.studio,
          from.microversion,
          from.tables,
          from.history,
          from.robots,
          from.looks,
          from.groups,
          from.tabs,
        ),
      );
    }
    if (call.path.endsWith("/workspaces")) return ok([...workspaces.values()]);

    if (call.path.endsWith("/configuration"))
      return ok({ configurationParameters: [], sourceMicroversion: call.path.split("/")[5] });
    if (isTabsRead(call)) {
      const at = versions.get(/\/m\/([0-9a-f]{24})\//.exec(call.path)?.[1] ?? "");
      const { studio, tables, robots, groups } = at ?? workspaces.get(mainId)!;
      return ok(
        [
          { id: "e".repeat(24), name: "Plate", elementType: "PARTSTUDIO", content: studio },
          ...studios.map(({ tab, name }) => ({ id: tab, name, elementType: "PARTSTUDIO" })),
          ...Object.entries(tables).map(([id, content]) => ({
            id,
            name: names.get(id) ?? tableName(id),
            elementType: "VARIABLESTUDIO",
            content,
          })),
          ...assemblyTabs().map((tab) => ({
            ...tab,
            content: [robots[tab.id] ?? [], groups[tab.id] ?? []],
          })),
        ].map(({ content, ...tab }: { readonly id: string; readonly content?: unknown }) => ({
          ...tab,
          // Seen on real Onshape: each tab has its own, which stays until something in that tab changes.
          microversionId: tabVersionOf(JSON.stringify([tab.id, content])),
        })),
      );
    }
    if (isMatesRead(call)) {
      const [, version = "", tab = ""] = /\/m\/([0-9a-f]{24})\/e\/(\d{24})\//.exec(call.path) ?? [];
      const groups = versions.get(version)?.groups[tab] ?? [];
      if (!versions.has(version)) return refuse(404, "Not found.");
      return ok({
        isComplete: true,
        microversionSkew: false,
        sourceMicroversion: version,
        features: groups.map(({ id, name, members }) => ({
          btType: "BTMMateGroup-65",
          featureId: id,
          featureType: "mateGroup",
          name,
          suppressed: false,
          parameters: [
            {
              parameterId: "occurrencesQuery",
              queries: members.map((member) => ({ path: [member] })),
            },
          ],
        })),
        featureStates: Object.fromEntries(
          groups.map(({ id }) => [id, { featureStatus: "OK", inactive: false }]),
        ),
      });
    }
    const asked = /^\/assemblies\/d\/([^/]+)\/[wm]\/([^/]+)\/e\/(\d{24})$/.exec(call.path);
    if (asked) {
      const index = assemblyTabs().findIndex(({ id }) => id === asked[3]);
      if (index < 0) return refuse(404, "Not found.");
      const workspace =
        workspaces.get(OnshapeWorkspaceId.make(asked[2]!)) ?? versions.get(asked[2]!);
      if (workspace === undefined) return refuse(404, "Not found.");
      const { studio } = workspace;
      const documentMicroversion = workspace.microversion;
      const partsOf = ({ copies }: FakeAssembly) =>
        copies.map(({ name, madeBy }, index) => {
          const maker = studio.features.find(({ featureId }) => featureId === madeBy);
          return {
            id: `copy ${index}`,
            name,
            type: "Part",
            suppressed: false,
            partId: maker !== undefined && maker.suppressed !== true ? madeBy : "",
            documentId: asked[1]!,
            elementId: "e".repeat(24),
            documentMicroversion,
          };
        });
      const assembly = assemblies[index]!;
      const partId = asked[2] === mainId || mainVersions.has(asked[2]!) ? "JXX" : "";
      const others = (assembly.others ?? []).map((other): Schema.JsonObject => ({
        ...other,
        partId,
      }));
      // An assembly inside this one comes along, and is a tab of its own as well.
      const isInside = (tab: string) => others.some(({ elementId }) => elementId === tab);
      const inside = assemblies.filter((_, at) => isInside(assemblyTabs()[at]!.id));
      const tabOf = (one: FakeAssembly) => assemblyTabs()[assemblies.indexOf(one)]!.id;
      const reference = { documentId: asked[1]!, documentMicroversion };
      const isPinned = call.path.includes("/m/");
      const now = workspace.robots[tabOf(assembly)] ?? [];
      const placed = isPinned ? solved(now) : now;
      const groups = workspace.groups[tabOf(assembly)] ?? [];
      const madeOf = ({ partId, source }: FakeCopy) => ({
        // Seen on real Onshape: a copy whose part is gone stays, with an empty id.
        partId: source !== undefined || partsIn(studio).includes(partId) ? partId : "",
        fullConfiguration: "default",
        documentId: source?.documentId ?? asked[1]!,
        elementId: source?.elementId ?? "e".repeat(24),
        ...(source?.versionId && { documentVersion: source.versionId }),
        documentMicroversion: source?.versionId ?? documentMicroversion,
      });
      const plain = { isRigid: false, features: [], patterns: [], parametricInstances: [] };
      return ok({
        rootAssembly: {
          ...reference,
          ...plain,
          elementId: tabOf(assembly),
          features: groups.map(({ id, name, members }) => ({
            id,
            featureType: "mateGroup",
            suppressed: false,
            featureData: { name, occurrences: members.map((member) => ({ occurrence: [member] })) },
          })),
          instances: [
            ...partsOf(assembly),
            ...others,
            ...placed.map((copy) => ({
              id: copy.id,
              name: copy.name,
              type: "Part",
              suppressed: copy.suppressed ?? false,
              ...madeOf(copy),
            })),
          ],
          occurrences: placed
            .filter(({ suppressed }) => !suppressed)
            .map(({ id, transform, fixed = false }) => ({
              path: [id],
              hidden: false,
              fixed,
              transform: typeof transform === "function" ? transform(studio.features) : transform,
              // Seen on real Onshape: null with a group as well, and no state of a mate anywhere in here.
              mateStatuses: null,
            })),
        },
        // Each once, however many copies there are.
        parts: [
          ...new Map(placed.map((copy) => [JSON.stringify(madeOf(copy)), madeOf(copy)])).values(),
        ].filter(({ partId }) => partId !== ""),
        subAssemblies: inside.map((one) => ({
          ...reference,
          ...plain,
          elementId: tabOf(one),
          instances: partsOf(one),
        })),
      });
    }

    const pinned = /\/(?:partstudios|parts)\/d\/[^/]+\/m\/([0-9a-f]{24})\/e\//.exec(call.path)?.[1];
    const past = versions.get(pinned ?? "");
    const other = studios.find((one) => call.path.includes(`/e/${one.tab}/`));
    const tabId = /\/e\/([0-9a-f]{24})\//.exec(call.path)?.[1] ?? "";
    if (past !== undefined && isListRead(call) && !other)
      return ok(listOf({ ...past, studio: past.tabs[tabId] ?? past.studio }));
    if (pinned !== undefined && !(other && isListRead(call))) {
      const isKnown = [...workspaces.values()].some((one) => one.microversion === pinned);
      if (!isKnown) return refuse(404, "Not found.");
      if (isAskWhy(call)) {
        // Which faces each feature made. One face each, named after the feature.
        const { script } = decodeScriptCall("body" in call ? call.body : undefined);
        const asked = decodeIds(/const ids = (\[.*?\]);/.exec(script)?.[1]);
        const value = asked.map((id) => ({
          key: { value: id },
          value: { value: [{ value: `face of ${id}` }] },
        }));
        return ok({ result: { value } });
      }
      if (call.path.startsWith("/parts/")) {
        const isMain = call.path.endsWith("e".repeat(24));
        const at = [...workspaces.values()].find((one) => one.microversion === pinned)!;
        const ids = isMain ? partsIn(at.studio) : ["JHD"];
        const usual = {
          color: { red: 150, green: 160, blue: 170 },
          opacity: 255,
          isGenerated: true,
        };
        return ok(
          ids.map((partId, index) => ({
            partId,
            // A new part can have an id before Onshape gives it a persistent identity.
            partIdentity: partsIn(workspaces.get(mainId)!.studio).includes(partId)
              ? `identity of ${partId}`
              : null,
            configurationId: "",
            microversionId: pinned,
            elementId: call.path.split("/").at(-1)!,
            name: `Part ${index + 1}`,
            appearance: usual,
            bodyType: "solid",
            ...(isMain && at.looks[partId]),
          })),
        );
      }
      const accept = "accept" in call ? call.accept : undefined;
      return accept === undefined
        ? ok([])
        : { ...ok(), bytes: new TextEncoder().encode(`${accept} at ${pinned}`) };
    }

    const id = /\/(?:w|workspaces)\/([0-9a-f]{24})/.exec(call.path)?.[1];
    const workspace = past ?? workspaces.get(OnshapeWorkspaceId.make(id ?? ""));
    if (workspace === undefined) return refuse(404, "Not found.");
    const studio = workspace.tabs[tabId] ?? workspace.studio;
    const saveStudio = (next: Studio) =>
      workspace.tabs[tabId] === undefined
        ? save(workspace, next)
        : save(
            { ...workspace, tabs: { ...workspace.tabs, [tabId]: next } },
            workspace.studio,
            workspace.tables,
            "Arm :: Changes a feature",
          );

    const tab = /\/e\/([0-9a-f]{24})\/variables$/.exec(call.path)?.[1];
    // Seen on real Onshape: of a table inside another one it gives the values, and no expressions.
    const rowsIn = (
      id: string,
    ): ReadonlyArray<Omit<FakeRow, "expression"> & { readonly expression: string | null }> => [
      ...(inside.get(id) ?? []).flatMap(rowsIn).map((row) => ({ ...row, expression: null })),
      ...(workspace.tables[id] ?? []),
    ];
    const tablesIn = (tabs: ReadonlyArray<string>, more = {}) =>
      tabs.map((id) => ({
        variableStudioReference: { referenceElementId: id, referenceVersionId: "", ...more },
        variables: rowsIn(id).map((row) => ({ ...row, value: "worked out" })),
      }));
    const own = { variableStudioReference: null, variables: [] };
    if (other !== undefined && isTableRead(call))
      return ok([...tablesIn(other.uses, other.reference), own]);
    if (other !== undefined && isAskWhy(call))
      return ok({
        result: {
          value: [
            {
              key: { value: "Theirs" },
              value: {
                value: [{ key: { value: "statusEnum" }, value: { value: "EXTRUDE_TOO_THIN" } }],
              },
            },
          ],
        },
      });
    if (other !== undefined)
      return ok({
        features: [
          {
            featureId: "Theirs",
            featureType: "extrude",
            name: `${other.name} extrude`,
            namespace: "",
            parameters: [{ parameterId: "depth", expression: "#width / 2" }],
            ...other.feature,
          },
        ],
        featureStates: { Theirs: { featureStatus: other.status?.(workspace.tables) ?? "OK" } },
        rollbackIndex: other.isRolledBack ? 0 : 1,
        isComplete: true,
        sourceMicroversion: workspace.microversion,
      });
    if (tab !== undefined) {
      const rows = workspace.tables[tab];
      if (rows === undefined) return refuse(404, "Not found.");
      if (isTableRead(call)) {
        const variables = rows.map((row) => ({ ...row, value: `${row.expression}, worked out` }));
        return ok([
          ...tablesIn(inside.get(tab) ?? []),
          { variableStudioReference: null, variables },
        ]);
      }
      const next = decodeRows(body);
      // Seen on real Onshape: a formula may only use what the table has already, whatever comes along.
      const known = new Set(rows.map(({ name }) => name));
      const bad = next.find(({ expression }) =>
        [...expression.matchAll(/#(\w+)/g)].some(([, name]) => !known.has(name!)),
      );
      if (bad !== undefined) return refuse(400, `Bad variable expression: ${bad.expression}`);
      save(workspace, studio, { ...workspace.tables, [tab]: next }, setsTable(tab, names.get(tab)));
      return { status: 204, headers: {} };
    }
    if (isSetLook(call)) {
      const partId = decodeURIComponent(call.path.split("/p/")[1]!);
      const sent = decodeLookCall(body);
      if (sent.partId !== partId || !partsIn(studio).includes(partId))
        return refuse(404, "Not found.");
      const look: FakeLook = Object.fromEntries(
        sent.properties.map(({ propertyId, value }) =>
          propertyId === NAME ? ["name", value] : ["appearance", value],
        ),
      );
      // Seen on real Onshape: one entry, also for both at once, with the name before it and without the tab.
      const was = workspace.looks[partId]?.name ?? `Part ${partsIn(studio).indexOf(partId) + 1}`;
      const looks = { ...workspace.looks, [partId]: { ...workspace.looks[partId], ...look } };
      save({ ...workspace, looks }, studio, workspace.tables, `Change metadata : ${was}`);
      const properties = sent.properties.map(({ propertyId }) => ({
        status: "SUCCEEDED",
        propertyId,
        errorMessage: "",
      }));
      return ok({ status: "SUCCEEDED", properties });
    }
    if (isInsert(call)) {
      const assembly = /\/e\/([0-9a-f]{24})\//.exec(call.path)![1]!;
      const { transformGroups } = decodeInsertCall(body);
      const isKnown = transformGroups.every(
        ({ instances: [{ partId, elementId, versionId }] }) =>
          versionId !== undefined ||
          elementId !== "e".repeat(24) ||
          partsIn(studio).includes(partId),
      );
      if (!isKnown) return refuse(400, "Part not found.");
      // Seen on real Onshape: one rotation with six digits, and it refuses the call. That none of the others
      // went in is assumed, because nobody read the assembly after it.
      if (!transformGroups.every(({ transform }) => isRigid(transform)))
        return refuse(400, "Provided transform matrix is not a rigid rotation.");
      const added = transformGroups.map(({ instances: [one], transform }): FakeCopy => {
        const { partId, documentId, elementId, versionId } = one;
        const isOwn = elementId === "e".repeat(24) && versionId === undefined;
        return {
          id: ids.copies.shift() ?? `M${nextHex()}`,
          // The part's name as it is then, or its id where nobody gave it one.
          name: `${(isOwn && workspace.looks[partId]?.name) || partId} <1>`,
          partId,
          transform,
          ...(!isOwn && { source: { documentId, elementId, ...(versionId && { versionId }) } }),
        };
      });
      const stored = warp([...(workspace.robots[assembly] ?? []), ...added]);
      const robots = { ...workspace.robots, [assembly]: stored };
      save({ ...workspace, robots }, studio, workspace.tables, "Robot :: Insert");
      // Seen on real Onshape: in the order sent, and nothing about where they are.
      const answers = added.map(({ id }) => ({ occurrences: [{ path: [id], transform: null }] }));
      return ok({ insertInstanceResponses: answers });
    }
    if (isHold(call)) {
      const tab = /\/e\/([0-9a-f]{24})\//.exec(call.path)![1]!;
      const { feature } = decodeHoldCall(body);
      const members = feature.parameters[0].queries.map(({ path: [id] }) => id);
      const copies = workspace.robots[tab] ?? [];
      if (!members.every((member) => copies.some(({ id }) => id === member)))
        return refuse(400, "Occurrence not found.");
      const group = { id: ids.groups.shift() ?? `G${nextHex()}`, name: feature.name, members };
      const groups = { ...workspace.groups, [tab]: [...(workspace.groups[tab] ?? []), group] };
      const robots = { ...workspace.robots, [tab]: warpByHold(copies) };
      save({ ...workspace, robots, groups }, studio, workspace.tables, `Robot :: ${feature.name}`);
      return ok({ feature: { ...feature, featureId: group.id } });
    }
    // The newest fifty, however many there are.
    if (isHistoryRead(call)) return ok(workspace.history.slice(0, 50));
    if (call.path.endsWith("/currentmicroversion")) {
      return ok({ microversion: workspace.microversion });
    }
    if (isDeleteBranch(call)) {
      workspaces.delete(workspace.id);
      return ok();
    }
    if (isMerge(call)) {
      const branch = workspaces.get(decodeMergeCall(body).id);
      if (branch === undefined) return refuse(404, "Not found.");
      // Seen on real Onshape: row by row, the branch winning, and no word about it in the answer. In which
      // order it puts new or moved rows is not known.
      const changed = Object.entries(branch.tables).flatMap(([tab, rows]) => {
        const [origin = [], main] = [branch.originTables[tab], workspace.tables[tab]];
        if (sameJson(rows, origin)) return [];
        const isIn = (some: ReadonlyArray<FakeRow>, { name }: FakeRow) =>
          some.some((row) => row.name === name);
        const isOurs = (row: FakeRow) => !origin.some((one) => sameJson(one, row));
        const kept = (main ?? []).flatMap((row) => {
          const ours = rows.find(({ name }) => name === row.name);
          return ours !== undefined && isOurs(ours) ? ours : isIn(origin, row) && !ours ? [] : row;
        });
        const added = rows.filter((row) => isOurs(row) && !isIn(main ?? [], row));
        return [[tab, [...kept, ...added]] as const];
      });
      const tables =
        changed.length === 0
          ? workspace.tables
          : { ...workspace.tables, ...Object.fromEntries(changed) };
      const what = `Merge from ${branch.name}`;
      // Seen on real Onshape: copy by copy, by id. A copy that main moved or got meanwhile stays, beside those
      // of the branch, also when both are called the same.
      const robotOf = (tab: string) => {
        const [ours = [], theirs = []] = [workspace.robots[tab], branch.robots[tab]];
        const origin = new Map((branch.originRobots[tab] ?? []).map((one) => [one.id, one]));
        const there = new Map(theirs.map((one) => [one.id, one]));
        const kept = ours.flatMap((one) => {
          const [before, after] = [origin.get(one.id), there.get(one.id)];
          if (before !== undefined && after === undefined) return [];
          return after !== undefined && after !== before ? [after] : [one];
        });
        const isThere = new Set(ours.map(({ id }) => id));
        return [...kept, ...theirs.filter(({ id }) => !origin.has(id) && !isThere.has(id))];
      };
      const robots = mergesRobots
        ? Object.fromEntries(
            [...Object.keys(workspace.robots), ...Object.keys(branch.robots)].map((tab) => [
              tab,
              robotOf(tab),
            ]),
          )
        : workspace.robots;
      // Seen on real Onshape: the branch's names and colors come along.
      const isNew = (partId: string) => !sameJson(branch.looks[partId], branch.originLooks[partId]);
      const looks = mergesLooks
        ? {
            ...workspace.looks,
            ...Object.fromEntries(Object.entries(branch.looks).filter(([id]) => isNew(id))),
          }
        : workspace.looks;
      // Assumed to come along by their ids, as the copies do.
      const groups = mergesHolds
        ? Object.fromEntries(
            [...Object.keys(workspace.groups), ...Object.keys(branch.groups)].map((tab) => {
              const [ours = [], theirs = []] = [workspace.groups[tab], branch.groups[tab]];
              const isThere = new Set(
                [...ours, ...(branch.originGroups[tab] ?? [])].map(({ id }) => id),
              );
              return [tab, [...ours, ...theirs.filter(({ id }) => !isThere.has(id))]];
            }),
          )
        : workspace.groups;
      const next = { ...workspace, robots, looks, groups, tabs: branch.tabs };
      const result = save(next, merged(studio, branch), tables, what);
      return ok({
        overwrittenElements: [],
        sourceDocumentMicroversionId: branch.microversion,
        parentDocumentMicroversionId: workspace.microversion,
        resultDocumentMicroversionId: result.microversion,
      });
    }
    if (isAskWhy(call)) {
      const { script } = decodeScriptCall(body);
      const asked = decodeIds(/ in (\[.*?\])\)/.exec(script)?.[1]);
      const status = {
        value: [
          { key: { value: "statusEnum" }, value: { value: "EXTRUDE_NO_SELECTED_REGION" } },
          { key: { value: "faultyParameters" }, value: { value: [{ value: "entities" }] } },
        ],
      };
      return ok({ result: { value: asked.map((id) => ({ key: { value: id }, value: status })) } });
    }
    if (isAdd(call)) {
      const { feature } = decodeFeatureCall(body);
      const usual = {
        ...stored(feature),
        featureId: OnshapeFeatureId.make(`F${nextHex()}/+0`),
      } as OnshapeFeature;
      const added = storage.get(usual.name)?.(usual, studio.features) ?? usual;
      const next = {
        features: studio.features.toSpliced(studio.rollbackIndex, 0, added),
        rollbackIndex: studio.rollbackIndex + (barStaysBeforeNew ? 0 : 1),
      };
      const { microversion } = saveStudio(next);
      const featureStatus = statusesOf(next, workspace.tables).get(added.featureId);
      return ok({
        feature: resolved(added),
        featureState: { featureStatus, inactive: false },
        ...(namesVersions ? { sourceMicroversion: microversion } : quietVersion),
      });
    }
    if (isUpdate(call)) {
      const isPartly = isParameterUpdate(call);
      const sent = isPartly
        ? decodeUpdateCall(body).features[0]!
        : decodeFeature(decodeFeatureCall(body).feature);
      const old = studio.features.find(({ featureId }) => featureId === sent.featureId);
      const update: OnshapeFeature = {
        // Seen on real Onshape: without the field, a suppressed feature stays suppressed.
        ...(old?.suppressed === undefined ? {} : { suppressed: old.suppressed }),
        ...(isPartly && old !== undefined ? { ...old, parameters: sent.parameters ?? [] } : sent),
      };
      const place = studio.features.findIndex(({ featureId }) => featureId === update.featureId);
      // Nobody has seen what real Onshape does here, so Weaver must never try.
      if (place >= studio.rollbackIndex) return refuse(400, "The feature is below the bar.");
      const variables = new Set([
        ...studio.features.map((feature) => valueOf(feature, "name")),
        ...sharedNames(workspace.tables),
      ]);
      const unknown = [...text(update.parameters).matchAll(/"expression":"[^"]*#(\w+)/g)].find(
        ([, name]) => !variables.has(name),
      );
      if (unknown) return refuse(400, "A parameter does not match its feature spec");
      const usual = stored(update) as OnshapeFeature;
      const updated = storage.get(usual.name)?.(usual, studio.features) ?? usual;
      const next = {
        ...studio,
        features: studio.features.map((feature) =>
          feature.featureId === update.featureId ? updated : feature,
        ),
      };
      const { microversion } = saveStudio(next);
      return ok({
        ...(isPartly ? { features: [resolved(updated)] } : { feature: resolved(updated) }),
        ...(namesVersions ? { sourceMicroversion: microversion } : quietVersion),
      });
    }
    if (call.path.endsWith("/features/rollback")) {
      const { rollbackIndex } = decodeRollbackCall(body);
      const { microversion } = saveStudio({ ...studio, rollbackIndex });
      barMovesLeft -= 1;
      const { headers, ...answer } = ok(namesVersions ? { sourceMicroversion: microversion } : {});
      if (barMovesLeft === Number.POSITIVE_INFINITY) return { ...answer, headers };
      return { ...answer, headers: { ...headers, "x-rate-limit-remaining": String(barMovesLeft) } };
    }
    if (isDeleteFeature(call)) {
      const featureId = decodeURIComponent(call.path.split("/featureid/")[1]!);
      const index = studio.features.findIndex((feature) => feature.featureId === featureId);
      if (index === -1) return refuse(404, "Not found.");
      const { microversion } = saveStudio({
        features: studio.features.toSpliced(index, 1),
        // Seen on real Onshape: the bar stays before the same feature.
        rollbackIndex: studio.rollbackIndex - (index < studio.rollbackIndex ? 1 : 0),
      });
      return ok(namesVersions ? { sourceMicroversion: microversion } : {});
    }
    if (call.path.endsWith("/features")) return ok(listOf({ ...workspace, studio }));
    return refuse(400, `The stand-in does not know ${call.method} ${call.path}`);
  };

  const describe = (call: OnshapeCall) => {
    if (isTabsRead(call)) return "list the tabs";
    if (isTableRead(call) || isTableWrite(call))
      return `${isTableRead(call) ? "read" : "write"} a table (${call.path.includes(mainId) ? "main" : "branch"})`;
    if (isAssemblyRead(call) && call.path.includes("/m/")) return "read what holds an assembly";
    if (isAssemblyRead(call))
      return `read an assembly (${call.path.includes(mainId) ? "main" : "branch"})`;
    if (call.path.endsWith("/configuration")) return "check for configurations";
    if (call.path.startsWith("/parts/")) return "list the parts";
    if (isShapeRead(call)) {
      return isAskWhy(call) ? "ask which faces a feature made" : "read the rebuilt shape";
    }
    const where = call.path.includes(mainId) ? "main" : "branch";
    if (isInsert(call)) return `put parts on an assembly (${where})`;
    if (isHold(call)) return `hold parts of an assembly (${where})`;
    if (isSetLook(call)) return `name or color a part (${where})`;
    if (isCreateBranch(call)) return "create the temporary branch";
    if (isDeleteBranch(call)) return `delete workspace (${where})`;
    if (isMerge(call)) return "MERGE the branch into main";
    if (isAdd(call)) return `add a feature (${where})`;
    if (isUpdate(call)) return `update a feature (${where})`;
    if (isDeleteFeature(call)) return `delete a feature (${where})`;
    if (call.path.endsWith("/rollback")) return `move the rollback bar (${where})`;
    if (isAskWhy(call)) return `ask why features failed (${where})`;
    if (call.path.endsWith("/features")) return `read every feature (${where})`;
    if (call.path.endsWith("/currentmicroversion")) return `read the microversion (${where})`;
    if (isHistoryRead(call)) return `read the history (${where})`;
    return "list workspaces";
  };

  /** As `perform`, with the reads that come too early after a write. */
  const performInTime = (request: OnshapeCall): OnshapeResponse => {
    const id = /\/(?:w|workspaces)\/([0-9a-f]{24})/.exec(request.path)?.[1] ?? "";
    const now = [...workspaces.values()].find((one) => one.id === id);
    if (late === null || now === undefined) return perform(request);
    if (isWrite(request)) {
      const from = (behind.get(id)?.left ?? 0) > 0 ? behind.get(id)!.from : now;
      const answer = perform(request);
      if (answer.status < 300 && !isCreateBranch(request))
        behind.set(id, { from, left: late.times });
      return answer;
    }
    const old = behind.get(id);
    if (old === undefined || old.left === 0 || !late.on(request)) return perform(request);
    old.left -= 1;
    workspaces.set(now.id, old.from);
    const answer = perform(request);
    workspaces.set(now.id, now);
    events.push("Onshape: answers from before the last write");
    return answer;
  };

  const call = (request: OnshapeCall): Effect.Effect<OnshapeResponse, OnshapeError> =>
    Effect.gen(function* () {
      calls.push(request);
      if (isWrite(request)) onWrite(request);
      const at = interferences.findIndex((one) => one.on(request));
      const [interference] = at === -1 ? [] : interferences.splice(at, 1);
      const log = (result: string) => events.push(`Weaver: ${describe(request)} -> ${result}`);
      if (interference?.before) yield* interference.before;
      if (isBarMove(request) && barMovesLeft === 0) {
        log("refused, no moves left");
        return yield* new OnshapeBlockedError({ reason: "limited" });
      }
      if (interference?.twice) perform(request);
      if (interference?.fail) {
        log(`refused, ${interference.fail._tag}`);
        return yield* interference.fail;
      }
      if (interference?.lose === "request") {
        log("connection lost (it never arrived)");
        return yield* new OnshapeUnavailableError({ maybeSent: true });
      }
      const given = interference?.answer;
      const answered = typeof given === "function" ? given(request) : given;
      const response = answered
        ? { headers: {}, ...answered }
        : overlay(request, performInTime(request));
      if (interference?.lose === "answer") log("connection lost (it took effect)");
      else log(`${response.status}${interference?.twice ? " (sent twice)" : ""}`);
      if (interference?.after) yield* interference.after;
      if (interference?.lose === "answer") {
        return yield* new OnshapeUnavailableError({ maybeSent: true });
      }
      return response;
    });

  /** Someone else working in Onshape. */
  const edit = (
    workspaceId: OnshapeWorkspaceId,
    what: string,
    change: (features: ReadonlyArray<OnshapeFeature>) => ReadonlyArray<OnshapeFeature>,
  ) => {
    const workspace = workspaces.get(workspaceId)!;
    const features = change(workspace.studio.features);
    save(workspace, { features, rollbackIndex: features.length });
    events.push(`Someone else: ${what}`);
  };

  /** Someone else working in another tab. Only the version shows it here. */
  const editElsewhere = (workspaceId: OnshapeWorkspaceId) => {
    const workspace = workspaces.get(workspaceId)!;
    save(workspace, workspace.studio, workspace.tables, "Drawing 1 :: Add sheet");
    events.push("Someone else: works in another tab");
  };

  return {
    mainId,
    call,
    /** What Onshape would say, without it counting as a call. */
    perform,
    calls,
    events,
    edit,
    editElsewhere,
    interfere: (interference: Interference) => void interferences.push(interference),
    addEditable: (tab: string) => {
      const main = workspaces.get(mainId)!;
      const next = { ...main, tabs: { ...main.tabs, [tab]: main.studio } };
      workspaces.set(mainId, next);
      versions.set(main.microversion, next);
    },
    addStudio: (studio: FakeStudio) => void studios.push(studio),
    renameTable: (tab: string, name: string) => void names.set(tab, name),
    putInside: (outer: string, inner: string) => void inside.set(outer, [inner]),
    /** Someone else working in a Variable Studio, or making one. Null deletes it. */
    editTable: (
      workspaceId: OnshapeWorkspaceId,
      tab: string,
      change: (rows: ReadonlyArray<FakeRow>) => ReadonlyArray<FakeRow> | null,
      /** Such as `Merge from` a branch, when it came that way. */
      description = setsTable(tab),
    ) => {
      const workspace = workspaces.get(workspaceId)!;
      const { [tab]: before = [], ...others } = workspace.tables;
      const rows = change(before);
      const tables = rows === null ? others : { ...others, [tab]: rows };
      save(workspace, workspace.studio, tables, description);
      events.push("Someone else: changes a table");
    },
    /** No more than ten fit. */
    assemblyTabs,
    addAssembly: (assembly: FakeAssembly) => void assemblies.push(assembly),
    /** Somebody deletes the last one. */
    removeAssembly: () => {
      assemblies.pop();
      editElsewhere(mainId);
    },
    /** Someone else working on an assembly in Onshape. */
    editRobot: (
      workspaceId: OnshapeWorkspaceId,
      tab: string,
      change: (copies: ReadonlyArray<FakeCopy>) => ReadonlyArray<FakeCopy>,
    ) => {
      const workspace = workspaces.get(workspaceId)!;
      const robots = { ...workspace.robots, [tab]: change(workspace.robots[tab] ?? []) };
      save({ ...workspace, robots }, workspace.studio, workspace.tables, "Robot :: Drag");
      events.push("Someone else: works on an assembly");
    },
    /** Somebody merges a branch in Onshape itself. */
    mergeByHand: (id: OnshapeWorkspaceId) => {
      const path = `/documents/${"d".repeat(24)}/workspaces/${mainId}/merge`;
      perform({ route: "apply", method: "POST", path, body: { type: "workspace", id } } as never);
      events.push("Someone else: merges the temporary branch");
    },
    /** Onshape answers 200 to an insert, and this is what is on the assembly then. */
    warpInserts: (change: typeof warp) => void (warp = change),
    /** What is on the assembly once Onshape holds a part, which may have moved others. */
    warpHolds: (change: typeof warp) => void (warpByHold = change),
    /**
     * Plays back recorded answers about an assembly. `recorded` says which one there is for it, from how many
     * parts and groups it has. The next copies and groups get the recorded ids.
     */
    replay: (
      tab: string,
      next: { readonly copies: ReadonlyArray<string>; readonly groups: ReadonlyArray<string> },
      recorded: (now: { readonly copies: number; readonly groups: number }) => {
        readonly definition: unknown;
        readonly list: { readonly sourceMicroversion: string };
      },
    ) => {
      ids.copies.push(...next.copies);
      ids.groups.push(...next.groups);
      overlay = (call, usual) => {
        const asked = /^\/assemblies\/d\/[^/]+\/[wm]\/([^/]+)\/e\/([^/]+)/.exec(call.path);
        if (!isAssemblyRead(call) || asked?.[2] !== tab) return usual;
        const at = workspaces.get(OnshapeWorkspaceId.make(asked[1]!)) ?? versions.get(asked[1]!)!;
        const { definition, list } = recorded({
          copies: at.robots[tab]?.length ?? 0,
          groups: at.groups[tab]?.length ?? 0,
        });
        const body = JSON.stringify(isMatesRead(call) ? list : definition);
        // Of the version that was asked for, or that the workspace is at.
        return ok(JSON.parse(body.replaceAll(list.sourceMicroversion, at.microversion)));
      };
    },
    /** What Onshape says of every version from now on, as if it had solved the mates only then. */
    solveVersions: (change: typeof warp) => void (solved = change),
    forgetHoldsInMerges: () => void (mergesHolds = false),
    /** A merge brings the features, and nothing of what is on the assemblies. */
    forgetRobotsInMerges: () => void (mergesRobots = false),
    /** A merge leaves the names and colors behind. Never seen, and assumed by nobody. */
    forgetLooksInMerges: () => void (mergesLooks = false),
    /** Someone else names or colors a part in Onshape. */
    editLook: (workspaceId: OnshapeWorkspaceId, partId: string, look: FakeLook) => {
      const workspace = workspaces.get(workspaceId)!;
      const looks = { ...workspace.looks, [partId]: { ...workspace.looks[partId], ...look } };
      save({ ...workspace, looks }, workspace.studio, workspace.tables, "Change metadata : Part 1");
      events.push("Someone else: names or colors a part");
    },
    rememberRobotsInMerges: () => void (mergesRobots = true),
    /** Someone takes every copy out of the assemblies, in main and so on every new branch. */
    emptyAssemblies: () => {
      assemblies.forEach((assembly, index) => (assemblies[index] = { ...assembly, copies: [] }));
      editElsewhere(mainId);
    },
    /** After every write, so many of these reads still answer from before it. */
    answerLate: (on: (call: OnshapeCall) => boolean, times: number) => void (late = { on, times }),
    clearInterference: () => void interferences.splice(0),
    beforeWrite: (check: (call: OnshapeCall) => void) => void (onWrite = check),
    atVersion: (microversionId: string) => versions.get(microversionId),
    // These three have names as people read them. `namesShown` is what Onshape makes of the stored ones.
    workspace: (id: OnshapeWorkspaceId) => {
      const found = workspaces.get(id);
      return found && asRead(found);
    },
    branches: () => [...workspaces.values()].filter(({ id }) => id !== mainId).map(asRead),
    addWorkspace: (name: string) => {
      const main = workspaces.get(mainId)!;
      return create(
        OnshapeWorkspaceId.make(nextHex()),
        name,
        main.studio,
        main.microversion,
        main.tables,
        [],
        main.robots,
        main.looks,
        main.groups,
      );
    },
    removeWorkspace: (id: OnshapeWorkspaceId) => {
      workspaces.delete(id);
      events.push("Someone else: deletes the temporary branch");
    },
    main: () => asRead(workspaces.get(mainId)!),
    setRollback: (id: OnshapeWorkspaceId, rollbackIndex: number) => {
      const workspace = workspaces.get(id)!;
      save(workspace, { ...workspace.studio, rollbackIndex });
      events.push(
        `Someone else: leaves the rollback bar at ${rollbackIndex} (${id === mainId ? "main" : "branch"})`,
      );
    },
    /** Gives main's references new node ids, as writing the feature again does. */
    rewriteReferences: (id: string) => {
      const main = workspaces.get(mainId)!;
      const features = main.studio.features.map((feature) =>
        feature.featureId === id ? decodeFeature(stored(feature)) : feature,
      );
      save(main, { ...main.studio, features });
    },
    /** Onshape reports other ids for a feature's picks, as an earlier edit can cause. */
    renumberIds: (name: string) => {
      for (const workspace of workspaces.values()) {
        const features = workspace.studio.features.map((feature) =>
          feature.name === name
            ? decodeFeature(
                JSON.parse(
                  JSON.stringify(feature).replaceAll(
                    /"deterministicIds":\["\w+"\]/g,
                    `"deterministicIds":["${nextHex()}"]`,
                  ),
                ),
              )
            : feature,
        );
        workspaces.set(workspace.id, { ...workspace, studio: { ...workspace.studio, features } });
      }
    },
    /** From now on nothing is left of this geometry. Features that also pick something else still say OK. */
    removeGeometry: (geometry: string, { inMain = false } = {}) => {
      goneGeometry.set(geometry, { inMain });
      events.push(`Onshape: nothing is left of ${geometry}`);
    },
    restoreGeometry: (geometry: string) => {
      goneGeometry.delete(geometry);
      events.push(`Onshape: ${geometry} is back`);
    },
    /** Onshape stores and answers this instead when a feature is added or updated under that name. */
    storeAs: (
      name: string,
      change: (usual: OnshapeFeature, earlier: ReadonlyArray<OnshapeFeature>) => OnshapeFeature,
    ) => void storage.set(name, change),
    /** The next list comes back with no ids at all, as one recorded list did for an unchanged model. */
    answerNextListUnread: () => void (unreadLists += 1),
    /** How often the bar can still be moved before Onshape refuses. */
    allowBarMoves: (count: number) => void (barMovesLeft = count),
    /** Its answers to writes no longer say which version came of them. */
    keepVersionsQuiet: () => void (namesVersions = false),
    /** A request that got stuck on its way arrives after all. */
    arriveLate: (request: OnshapeCall) => {
      perform(request);
      events.push(`Onshape: gets a request that was thought lost (${describe(request)})`);
    },
    /** The other way Onshape might treat a feature added at the bar. */
    leaveBarBeforeNew: () => void (barStaysBeforeNew = true),
    hideState: (id: string) => void hiddenStates.add(id),
    forceState: (name: string, status: OnshapeFeatureStatus) => void forcedStates.set(name, status),
    /** The names in main as Onshape's own feature list shows them. */
    namesShown: () => workspaces.get(mainId)!.studio.features.map(nameShown),
    /** Main as a sync reads it. */
    readMain: () =>
      workspaces.get(mainId)!.studio.features.map((one) => resolved(one, { inMain: true })),
    isMainRolledToEnd: () => {
      const { features, rollbackIndex } = workspaces.get(mainId)!.studio;
      return rollbackIndex === features.length;
    },
    /** What a sync would save about main. */
    reportedStatuses: () =>
      Object.fromEntries(
        [...statusesOf(workspaces.get(mainId)!.studio, workspaces.get(mainId)!.tables)].filter(
          ([id]) => !hiddenStates.has(id),
        ),
      ),
  };
};
export type FakeOnshape = ReturnType<typeof makeFakeOnshape>;
