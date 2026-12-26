import { pieceId } from "@t3tools/shared/cadAssembly";
import * as Schema from "effect/Schema";

import { isJsonObject } from "../batch/sameFeatureJson.ts";

export type Json = Schema.Json;
export type JsonObject = { readonly [key: string]: Json };
export type Path = ReadonlyArray<string>;

/** The same version of an assembly, twice as Onshape describes it: with sketches and surfaces, and its mates in full. */
export interface RobotRead {
  /** Its definition, asked for with mates and with what is not solid. */
  readonly definition: Json;
  /** Its feature list, which has the limits and what else a mate was given. */
  readonly list: Json;
}
/** `path` leads to the piece, or to the mate by the copy of the assembly it is in. Empty for the open one. */
export interface Which {
  readonly path: Path;
  readonly name: string;
}
// What Onshape has to say. Without any of it a comparison could pass that proves nothing.
const Id = Schema.String.check(Schema.isNonEmpty());
const Ids = Schema.Array(Id);
const Status = Schema.Literals(["OK", "INFO", "WARNING", "ERROR"]);
const Things = Schema.Array(Schema.Unknown);
const isInstance = Schema.is(
  Schema.Struct({ id: Id, name: Schema.String, type: Id, suppressed: Schema.Boolean }),
);
const isOccurrence = Schema.is(
  Schema.Struct({
    path: Ids.check(Schema.isMinLength(1)),
    fixed: Schema.Boolean,
    hidden: Schema.Boolean,
    mateStatuses: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Status))),
  }),
);
const isFeature = Schema.is(
  Schema.Struct({
    id: Id,
    featureType: Id,
    suppressed: Schema.Boolean,
    featureData: Schema.Unknown,
  }),
);
const isPattern = Schema.is(
  Schema.Struct({
    id: Id,
    // Real Onshape leaves it out, here and in the next one.
    status: Schema.optionalKey(Status),
    suppressed: Schema.Boolean,
    seedToPatternInstances: Schema.Record(Schema.String, Ids),
  }),
);
const isMaker = Schema.is(
  Schema.Struct({ id: Id, status: Schema.optionalKey(Status), suppressed: Schema.Boolean }),
);
const isPart = Schema.is(Schema.Struct({ documentId: Id, elementId: Id, partId: Id }));
const isAssembly = Schema.is(
  Schema.Struct({
    documentId: Id,
    elementId: Id,
    isRigid: Schema.Boolean,
    instances: Things,
    features: Things,
    patterns: Things,
    parametricInstances: Things,
  }),
);
const isListed = Schema.is(
  Schema.Struct({ featureId: Id, btType: Id, suppressed: Schema.Boolean, parameters: Things }),
);
const isState = Schema.is(Schema.Struct({ featureStatus: Status, inactive: Schema.Boolean }));
const isList = Schema.is(
  Schema.Struct({
    isComplete: Schema.Literal(true),
    microversionSkew: Schema.Literal(false),
    sourceMicroversion: Id,
    features: Things,
    featureStates: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
export const isStatus = Schema.is(Status);

/** For axes to be axes. */
const TOLERANCE = 1e-6;
export const GROUP_TYPE = "BTMMateGroup-65";
const WHOLE = "the assembly";

export const object = (value: Json | undefined): JsonObject => (isJsonObject(value) ? value : {});
const list = (value: Json | undefined): ReadonlyArray<Json> => (Array.isArray(value) ? value : []);
export const text = (value: Json | undefined) => (typeof value === "string" ? value : "");
export const pathOf = (value: Json | undefined): Path => list(value).map(text);
export const without = (value: JsonObject, ...keys: ReadonlyArray<string>): JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

export const numbersIn = (value: Json | undefined, count: number): ReadonlyArray<number> | null => {
  const all = list(value);
  const numbers = all.flatMap((one) =>
    typeof one === "number" && Number.isFinite(one) ? one : [],
  );
  return all.length === count && numbers.length === count ? numbers : null;
};
const dot = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
  a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
export const areAxes = (axes: ReadonlyArray<ReadonlyArray<number>>) =>
  axes.every((one, at) =>
    axes.every((other, to) => Math.abs(dot(one, other) - (at === to ? 1 : 0)) < TOLERANCE),
  );
/** Row by row. Null for one that does more than turn, move or mirror. */
const placeOf = (value: Json | undefined) => {
  const rows = numbersIn(value, 16);
  if (rows === null) return null;
  const isPlain = [0, 0, 0, 1].every((one, at) => rows[12 + at] === one);
  return isPlain && areAxes([0, 4, 8].map((from) => rows.slice(from, from + 3))) ? rows : null;
};
export interface Thing extends Which {
  readonly json: JsonObject;
}
export type Of = ReadonlyMap<string, Thing>;
/** An answer taken apart. All of it is in one of these, or it could change unseen. */
export interface Robot {
  /** Every copy of every piece that has a place, by its path. */
  readonly occurrences: Of;
  readonly places: ReadonlyMap<string, ReadonlyArray<number>>;
  readonly instances: Of;
  /** Mates and the like as the definition has them. */
  readonly features: Of;
  /** Patterns, and the Part Studios that were put in as a whole. */
  readonly makers: Of;
  /** What an assembly is besides, the open one with the key "". */
  readonly assemblies: Of;
  readonly parts: Of;
  /** The mates of the open assembly as its feature list has them. */
  readonly listed: Of;
  readonly states: Of;
  /** What is left of the two answers. */
  readonly rest: Of;
  /** The Part Studio or assembly of this document that each occurrence is of. */
  readonly tabs: ReadonlyMap<string, string>;
  readonly notSaid: ReadonlyArray<string>;
}

const NOTHING: Omit<Robot, "notSaid"> = {
  occurrences: new Map(),
  places: new Map(),
  instances: new Map(),
  features: new Map(),
  makers: new Map(),
  assemblies: new Map(),
  parts: new Map(),
  listed: new Map(),
  states: new Map(),
  rest: new Map(),
  tabs: new Map(),
};

/** Which assembly or Part Studio it is, whatever version of its own document it is in. */
const sourceKey = (of: JsonObject) =>
  JSON.stringify([
    of["documentId"] ?? null,
    of["elementId"] ?? null,
    of["documentVersion"] || null,
    of["fullConfiguration"] || of["configuration"] || null,
  ]);
export const partKey = (of: JsonObject) => `${sourceKey(of)} ${text(of["partId"])}`;
/** Of something in the open assembly itself. */
export const atRoot = (id: string) => `|${id}`;
export const isLive = (instance: JsonObject) =>
  instance["suppressed"] === false && instance["status"] !== "DeletedElement";

/** By ids of somebody's own, so nothing in them is a field. */
const DICTIONARIES = new Set(["seedToPatternInstances", "mateStatuses", "featureStates"]);
/** Made anew with every write or read, and says nothing about the robot. */
const OF_THE_READ = new Set(["metadataHref", "nodeId", "nodeIdFromCurrentQuery"]);
/** Without what is only about this very read, such as which version of its own document it is of. */
const cleaned = (
  value: Json,
  version: Pick<Version, "documentId" | "id">,
  isDictionary = false,
): Json => {
  if (Array.isArray(value)) return value.map((one: Json) => cleaned(one, version));
  if (!isJsonObject(value)) return value;
  const isOfThisVersion =
    value["documentId"] === version.documentId &&
    !value["documentVersion"] &&
    value["documentMicroversion"] === version.id;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, one]) =>
      !isDictionary && (OF_THE_READ.has(key) || (key === "documentMicroversion" && isOfThisVersion))
        ? []
        : [[key, cleaned(one, version, DICTIONARIES.has(key))]],
    ),
  );
};
interface Version {
  readonly documentId: string;
  readonly id: string;
}

const PATHS = new Set(["path", "queryPath", "matedOccurrence"]);
const PARTIAL: Readonly<Record<string, Name["kind"]>> = {
  fullPathAsString: "text",
  headInstanceId: "head",
  tailInstanceId: "tail",
};
/** One way in which Onshape names a piece: its path, all of that in one text, or only one end of it. */
interface Name {
  readonly kind: "path" | "text" | "head" | "tail";
  readonly ids: Path;
}
/** What each field that names a piece says, however deep it is. The origin is an empty path. */
const namesIn = (json: Json | undefined): ReadonlyArray<Name> => {
  if (Array.isArray(json)) return json.flatMap((one: Json) => namesIn(one));
  return Object.entries(object(json)).flatMap(([key, value]): ReadonlyArray<Name> => {
    // The definition has the path itself where the list has an object with it.
    const isPath = key === "occurrence" && !isJsonObject(value);
    if (PATHS.has(key) || isPath)
      return value === null ? [] : [{ kind: "path", ids: pathOf(value) }];
    const kind = Object.hasOwn(PARTIAL, key) ? PARTIAL[key] : undefined;
    if (kind !== undefined) return text(value) === "" ? [] : [{ kind, ids: [text(value)] }];
    if (key === "rootOccurrence") return value === true ? [{ kind: "path", ids: [] }] : [];
    return namesIn(value);
  });
};
const isNameOf = ({ kind, ids }: Name, path: Path) => {
  if (kind === "path") return pieceId(ids) === pieceId(path);
  if (kind === "head") return ids[0] === path[0];
  if (kind === "tail") return ids[0] === path.at(-1);
  // How it puts several together is not known.
  return path.length === 1 ? ids[0] === path[0] : path.every((id) => ids[0]!.includes(id));
};
/** The one piece that something names, by its whole path and in all other ways it does. Null when they differ. */
const namedIn = (json: JsonObject): Path | null => {
  const { occurrence } = json;
  const inside = isJsonObject(occurrence) ? occurrence["path"] : occurrence;
  const path = pathOf(json["path"] ?? inside ?? json["matedOccurrence"]);
  const isWhole = path.length > 0 && path.every((id) => id !== "");
  return isWhole && namesIn(json).every((name) => isNameOf(name, path)) ? path : null;
};
/**
 * The paths of what a group at the top is of, from both answers. Null unless all that they say of it is readable
 * and the same. Onshape does not promise that the definition says it.
 */
export const membersOf = (
  feature: JsonObject | undefined,
  listed: JsonObject | undefined,
): ReadonlyArray<Path> | null => {
  const [parameter, ...more] = list(listed?.["parameters"]).map(object);
  const data = object(feature?.["featureData"]);
  if (parameter === undefined || more.length > 0) return null;
  const { queries, occurrences } = parameter;
  const isEmpty = Array.isArray(occurrences) && occurrences.length === 0;
  const told = [
    queries,
    // The list can have an empty one beside the one that counts.
    ...(occurrences === undefined || isEmpty ? [] : [occurrences]),
    ...["occurrences", "matedEntities"].flatMap((key) => (key in data ? [data[key]] : [])),
  ].map((all) => (Array.isArray(all) ? all.map((one: Json) => namedIn(object(one))) : [null]));
  const members = told[0]!.flatMap((path) => (path === null ? [] : [path]));
  const keys = new Set(members.map(pieceId));
  const isSaid =
    keys.size > 0 &&
    told.every(
      (one) =>
        one.length === keys.size &&
        new Set(one.map((path) => path && pieceId(path))).size === keys.size &&
        one.every((path) => path !== null && keys.has(pieceId(path))),
    ) &&
    // Nor does anything else in either of them name another one, or the origin.
    [...namesIn(feature), ...namesIn(listed)].every((name) =>
      members.some((path) => isNameOf(name, path)),
    );
  return isSaid ? members : null;
};

export const robotOf = (read: RobotRead): Robot => {
  const { documentId, documentMicroversion } = object(object(read.definition)["rootAssembly"]);
  const version = { documentId: text(documentId), id: text(documentMicroversion) };
  if (
    !isAssembly(object(read.definition)["rootAssembly"]) ||
    !isList(read.list) ||
    read.list.sourceMicroversion !== version.id
  )
    return { ...NOTHING, notSaid: ["the assembly and the whole list of its mates at one version"] };
  const [definition, listing] = [read.definition, read.list as Json].map((one) =>
    cleaned(one, version),
  ) as [Json, Json];
  const notSaid: Array<string> = [];
  /** By an id that each must have and no two may share, or one could hide the other. */
  const index = (
    all: Json | undefined,
    what: string,
    isWhole: (value: unknown) => boolean,
    keyOf: (json: JsonObject) => string,
    whichOf: (json: JsonObject) => Which,
  ) => {
    const found = new Map<string, Thing>();
    if (!Array.isArray(all)) notSaid.push(what);
    for (const one of list(all)) {
      const json = object(one);
      if (!isWhole(one) || found.has(keyOf(json))) notSaid.push(what);
      else found.set(keyOf(json), { ...whichOf(json), json });
    }
    return found;
  };
  const answer = object(definition);
  const root = object(answer["rootAssembly"]);
  const inside = index(answer["subAssemblies"], "every group", isAssembly, sourceKey, () => ({
    path: [],
    name: "a group that is off",
  }));
  const places = index(
    root["occurrences"],
    "every place",
    isOccurrence,
    (json) => pieceId(pathOf(json["path"])),
    (json) => ({ path: pathOf(json["path"]), name: "" }),
  );

  const occurrences = new Map<string, Thing>();
  const whereAt = new Map<string, ReadonlyArray<number>>();
  /** The first copy of each assembly, to say where something is. */
  const copyOf = new Map<string, Which>([["", { path: [], name: WHOLE }]]);
  const tabs = new Map<string, string>();
  /** Which assemblies an occurrence is in, by their keys, and which one it is a copy of. */
  const ownersOf = new Map<string, ReadonlyArray<string>>();
  const visit = (assembly: JsonObject, above: Path, owners: ReadonlyArray<string>) => {
    for (const one of list(assembly["instances"])) {
      const json = object(one);
      const path = [...above, text(json["id"])];
      const name = text(json["name"]);
      const key = pieceId(path);
      const occurrence = places.get(key)?.json;
      places.delete(key);
      const place = placeOf(occurrence?.["transform"]);
      if (occurrence !== undefined && place !== null) {
        occurrences.set(key, { path, name, json: without(occurrence, "transform") });
        whereAt.set(key, place);
        const isOwn = json["documentId"] === root["documentId"] && !json["documentVersion"];
        if (isOwn) tabs.set(key, text(json["elementId"]));
        ownersOf.set(key, json["type"] === "Assembly" ? [...owners, sourceKey(json)] : owners);
        // Only one that is off, or of a tab that is gone, can do without a place.
      } else if (occurrence !== undefined || isLive(json)) notSaid.push(`where ${name} is`);
      if (json["type"] !== "Assembly") continue;
      const source = sourceKey(json);
      if (!copyOf.has(source)) copyOf.set(source, { path, name });
      if (!isLive(json)) continue;
      const group = inside.get(source)?.json;
      if (group === undefined) notSaid.push(`what is in ${name}`);
      // Only as deep as Onshape gives places for, so this ends even if a group were inside itself.
      else if (occurrence !== undefined) visit(group, path, [...owners, source]);
    }
  };
  visit(root, [], [""]);
  // It has a place, and nothing says what it is.
  if (places.size > 0) notSaid.push("what is at every place");

  const instances = new Map<string, Thing>();
  const features = new Map<string, Thing>();
  const makers = new Map<string, Thing>();
  const assemblies = new Map<string, Thing>();
  for (const [key, json] of [
    ["", root] as const,
    ...[...inside].map(([key, { json }]) => [key, json] as const),
  ]) {
    const copy = copyOf.get(key) ?? { path: [], name: "a group that is off" };
    const into = (
      to: Map<string, Thing>,
      kind: string,
      field: string,
      isWhole: (value: unknown) => boolean,
    ) => {
      const things = index(
        json[field],
        `the ${field} of ${copy.name}`,
        isWhole,
        (one) => text(one["id"]),
        (one) => ({
          path: [...copy.path, text(one["id"])],
          name: text(object(one["featureData"])["name"]) || text(one["name"]) || text(one["id"]),
        }),
      );
      for (const [id, thing] of things) to.set(`${kind}${key}|${id}`, thing);
    };
    into(instances, "", "instances", isInstance);
    into(features, "", "features", isFeature);
    into(makers, "pattern ", "patterns", isPattern);
    into(makers, "studio ", "parametricInstances", isMaker);
    const known = ["instances", "features", "patterns", "parametricInstances"];
    // Only those of the open one were looked at.
    const own = key === "" ? ["occurrences"] : [];
    assemblies.set(key, { ...copy, json: without(json, ...known, ...own) });
  }

  const all = object(listing);
  const nameOf = (id: string) => features.get(atRoot(id))?.name ?? id;
  const listed = index(
    all["features"],
    "the list of mates",
    isListed,
    (json) => text(json["featureId"]),
    (json) => ({ path: [text(json["featureId"])], name: nameOf(text(json["featureId"])) }),
  );
  const states = new Map<string, Thing>();
  for (const [id, state] of Object.entries(object(all["featureStates"]))) {
    if (!isState(state) || !listed.has(id)) notSaid.push(`how ${nameOf(id)} is`);
    states.set(id, { path: [id], name: nameOf(id), json: object(state) });
  }
  for (const [id, { name, json }] of listed) {
    if (!states.has(id)) notSaid.push(`how ${name} is`);
    const feature = features.get(atRoot(id))?.json;
    const isGroup = json["btType"] === GROUP_TYPE;
    // Both have to call it one, or it could be one that nobody looks at.
    const isAgreed = feature === undefined || (feature["featureType"] === "mateGroup") === isGroup;
    if (!isAgreed || (isGroup && membersOf(feature, json) === null))
      notSaid.push(`what is in ${name}`);
  }
  for (const [key, { name, path, json }] of features) {
    // How those at the top are is only in the list. Of those in a module real Onshape says nothing, here or
    // anywhere in these two answers. Where they put their parts is compared all the same.
    const isAtTop = key === atRoot(path[0] ?? "");
    const isReadable = json["status"] === undefined || isStatus(json["status"]);
    if (!isReadable || (isAtTop && !listed.has(path[0]!))) notSaid.push(`how ${name} is`);
  }
  for (const [key, { name, json }] of occurrences)
    for (const id of Object.keys(object(json["mateStatuses"])))
      if (!ownersOf.get(key)!.some((owner) => features.has(`${owner}|${id}`)))
        notSaid.push(`every mate of ${name}`);

  const parts = index(answer["parts"], "the parts", isPart, partKey, (json) => ({
    path: [text(json["partId"])],
    name: `part ${text(json["partId"])}`,
  }));
  for (const { name, json } of instances.values())
    // One that lost its part has no id for it any more.
    if (
      json["type"] === "Part" &&
      isLive(json) &&
      text(json["partId"]) !== "" &&
      !parts.has(partKey(json))
    )
      notSaid.push(`what ${name} is`);
  const whole = { path: [], name: WHOLE };
  const rest = new Map([
    ["definition", { ...whole, json: without(answer, "rootAssembly", "subAssemblies", "parts") }],
    ["list", { ...whole, json: without(all, "features", "featureStates", "sourceMicroversion") }],
  ]);
  return {
    occurrences,
    places: whereAt,
    instances,
    features,
    makers,
    assemblies,
    parts,
    listed,
    states,
    rest,
    tabs,
    notSaid,
  };
};
