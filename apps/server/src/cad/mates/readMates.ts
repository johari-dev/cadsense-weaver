import type { CadMateFeature, CadMateKind, CadMates, CadMateState } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { withCenters } from "./readCenters.ts";

type Path = ReadonlyArray<string>;

/** What an assembly's definition says besides its pieces. Read piece by piece, because one must not cost the others. */
export const MatesOfAssembly = {
  features: Schema.optionalKey(Schema.Unknown),
  patterns: Schema.optionalKey(Schema.Unknown),
};
export const MatesOfOccurrence = {
  fixed: Schema.optionalKey(Schema.Unknown),
  mateStatuses: Schema.optionalKey(Schema.Unknown),
};

interface Definition {
  readonly features?: unknown;
  readonly patterns?: unknown;
}
/** A copy of an assembly that is open here, or the open one itself. Null when Onshape did not describe it. */
export interface MateOwner {
  readonly path: Path;
  readonly definition: Definition | null;
}
interface Occurrence {
  readonly path: Path;
  readonly fixed?: unknown;
  readonly mateStatuses?: unknown;
}

const Id = Schema.Trimmed.check(Schema.isNonEmpty());
const Ids = Schema.Array(Id);
const Vector = Schema.Array(Schema.Finite).check(Schema.isMinLength(3), Schema.isMaxLength(3));
const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const Head = Schema.Struct({
  id: Id,
  suppressed: Schema.Boolean,
  status: Schema.optionalKey(Schema.Unknown),
});
const decodeFeature = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Head.fields,
    featureType: Schema.String,
    featureData: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
const Frame = Schema.Struct({ origin: Vector, xAxis: Vector, zAxis: Vector });
const decodeFrame = Schema.decodeUnknownOption(Frame);
/** Read apart from what is mated, because a mate without its frame still holds. */
const MateEnds = Schema.Struct({
  matedEntities: Schema.Array(
    Schema.Struct({
      matedOccurrence: Ids,
      // Published samples have it under either name.
      matedCS: Schema.optionalKey(Schema.Unknown),
      mateConnectorCS: Schema.optionalKey(Schema.Unknown),
    }),
  ).check(Schema.isMinLength(1)),
});
const decodeEnds = Schema.decodeUnknownOption(MateEnds);
const decodeMateType = Schema.decodeUnknownOption(Schema.Struct({ mateType: Schema.String }));
const decodeMembers = Schema.decodeUnknownOption(
  Schema.Struct({ occurrences: Schema.Array(Schema.Struct({ occurrence: Ids })) }),
);
const decodeRelation = Schema.decodeUnknownOption(
  Schema.Struct({
    relationType: Schema.Literals(["GEAR", "RACK_AND_PINION", "SCREW", "LINEAR"]),
    mates: Schema.Array(Schema.Struct({ featureId: Id, occurrence: Schema.optionalKey(Ids) })),
    relationRatio: Schema.optionalKey(Schema.Unknown),
    relationLength: Schema.optionalKey(Schema.Unknown),
    reverseDirection: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodePattern = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Head.fields,
    seedToPatternInstances: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const decodeId = Schema.decodeUnknownOption(Id);
const decodeIds = Schema.decodeUnknownOption(Ids);
const decodeNumber = Schema.decodeUnknownOption(Schema.Finite);
const decodeStatuses = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

const KINDS: Readonly<Record<string, CadMateKind>> = {
  FASTENED: "fastened",
  REVOLUTE: "revolute",
  SLIDER: "slider",
  CYLINDRICAL: "cylindrical",
  PIN_SLOT: "pin-slot",
  PLANAR: "planar",
  BALL: "ball",
  PARALLEL: "parallel",
};
const RELATIONS = {
  GEAR: "gear",
  RACK_AND_PINION: "rack-and-pinion",
  SCREW: "screw",
  LINEAR: "linear",
} as const;
/** On its own, `INFO` is no sign of a problem. */
const STATES: Readonly<Record<string, CadMateState>> = {
  OK: "ok",
  INFO: "ok",
  WARNING: "warning",
  ERROR: "broken",
};
const stateOf = (status: unknown): CadMateState =>
  typeof status === "string" && Object.hasOwn(STATES, status) ? STATES[status]! : "unknown";

const TOLERANCE = 1e-6;
const dot = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
  a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
/** Onshape writes it in the space of the piece that it is on. */
const frameIn = (raw: unknown, place: ReadonlyArray<number> | null) => {
  const frame = Option.getOrNull(decodeFrame(raw));
  if (frame === null || place === null) return null;
  const { origin, xAxis, zAxis } = frame;
  const isFrame = [dot(xAxis, xAxis) - 1, dot(zAxis, zAxis) - 1, dot(xAxis, zAxis)].every(
    (error) => Math.abs(error) < TOLERANCE,
  );
  if (!isFrame) return null;
  const turned = (vector: ReadonlyArray<number>) =>
    // Plus zero, or there would be a minus zero, which is not the same place to compare.
    [0, 1, 2].map(
      (row) => vector.reduce((sum, value, column) => sum + place[column * 4 + row]! * value, 0) + 0,
    );
  const at = turned(origin).map((value, row) => value + place[12 + row]!);
  return { at, x: turned(xAxis), z: turned(zAxis) };
};
const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/**
 * What holds the pieces, from the same answer that has the pieces. `atTop` are those of the open assembly itself
 * that are on. `placeOf` gives the transform of a piece, column by column, null when it has none. Never fails: what it cannot read is `other` or `notKnown`.
 */
export const matesOf = (
  owners: ReadonlyArray<MateOwner>,
  occurrences: ReadonlyArray<Occurrence>,
  atTop: ReadonlyArray<Path>,
  placeOf: (path: Path) => ReadonlyArray<number> | null,
): CadMates => {
  const statuses = new Map(
    occurrences.flatMap(({ path, mateStatuses }) =>
      Option.toArray(decodeStatuses(mateStatuses)).map((all) => [pieceId(path), all] as const),
    ),
  );
  const notKnown = new Map<string, Path>();
  const features: Array<CadMateFeature> = [];
  const patterns: Array<CadMates["patterns"][number]> = [];
  let unread = 0;

  const featureOf = (raw: unknown, owner: Path): CadMateFeature | null => {
    const read = Option.getOrNull(decodeFeature(raw));
    if (read === null) return null;
    const { id, suppressed, status, featureType, featureData: data } = read;
    const name = Option.match(decodeName(data), { onNone: () => "", onSome: (one) => one.name });
    const inRobot = (path: Path) => [...owner, ...path];
    const ends = Option.getOrNull(decodeEnds(data))?.matedEntities;
    const members = Option.getOrNull(decodeMembers(data))?.occurrences;
    const named = (
      ends?.map((one) => one.matedOccurrence) ?? members?.map((one) => one.occurrence)
    )?.map(inRobot);
    const said = stateOf(status);
    // A piece can say that it is broken where the feature itself says nothing.
    const isBroken =
      said === "unknown" &&
      named?.some((path) => stateOf(statuses.get(pieceId(path))?.[id]) === "broken") === true;
    const common = {
      owner,
      id,
      name,
      isOff: suppressed,
      state: isBroken ? "broken" : said,
    } as const;
    if (featureType === "mate" && ends?.length === 2) {
      const type = Option.getOrNull(decodeMateType(data))?.mateType ?? "";
      const kind = Object.hasOwn(KINDS, type) ? KINDS[type] : undefined;
      const [first, second] = ends.map(({ matedOccurrence, matedCS, mateConnectorCS }) => {
        const path = inRobot(matedOccurrence);
        const place = path.length === 0 ? UNMOVED : placeOf(path);
        return { path, frame: frameIn(matedCS ?? mateConnectorCS, place) };
      });
      if (kind !== undefined) return { _tag: "mate", ...common, kind, ends: [first!, second!] };
    }
    if (featureType === "mateGroup" && members !== undefined)
      return { _tag: "group", ...common, members: named ?? [] };
    const relation = Option.getOrNull(decodeRelation(data));
    if (featureType === "mateRelation" && relation !== null) {
      const { relationType, mates, relationRatio, relationLength, reverseDirection } = relation;
      return {
        _tag: "relation",
        ...common,
        kind: RELATIONS[relationType],
        mates: mates.map(({ featureId, occurrence = [] }) => ({
          owner: inRobot(occurrence),
          id: featureId,
        })),
        ratio: Option.getOrNull(decodeNumber(relationRatio)),
        length: Option.getOrNull(decodeNumber(relationLength)),
        isReversed: typeof reverseDirection === "boolean" ? reverseDirection : null,
      };
    }
    const names = named ?? (featureType === "mateRelation" ? [] : null);
    return { _tag: "other", ...common, type: featureType, names };
  };

  for (const { path: owner, definition } of owners) {
    const isMissing = () => notKnown.set(pieceId(owner), owner);
    const lists = [definition?.features, definition?.patterns].map((list) =>
      Option.getOrNull(decodeList(list)),
    );
    const [ofFeatures, ofPatterns] = lists;
    if (!ofFeatures || !ofPatterns) isMissing();
    for (const raw of ofFeatures ?? []) {
      const feature = featureOf(raw, owner);
      // One of the mates' own connectors, which holds nothing by itself.
      if (feature?._tag === "other" && feature.type === "mateConnector") continue;
      if (feature === null || (feature._tag === "other" && feature.names === null)) isMissing();
      if (feature === null) unread += 1;
      else features.push(feature);
    }
    for (const raw of ofPatterns ?? []) {
      const read = Option.getOrNull(decodePattern(raw));
      if (read === null) {
        unread += 1;
        isMissing();
        continue;
      }
      const from = Object.entries(read.seedToPatternInstances).flatMap(([key, value]) => {
        const seed = Option.getOrNull(decodeId(key));
        const copies = Option.getOrNull(decodeIds(value));
        if (seed !== null && copies !== null)
          return { seed: [...owner, seed], copies: copies.map((copy) => [...owner, copy]) };
        isMissing();
        return [];
      });
      patterns.push({
        owner,
        id: read.id,
        name: Option.match(decodeName(raw), { onNone: () => "", onSome: (one) => one.name }),
        isOff: read.suppressed,
        state: stateOf(read.status),
        from,
      });
    }
  }
  // Also one that Onshape lists no place for.
  const isFixed = new Map(occurrences.map(({ path, fixed }) => [pieceId(path), fixed]));
  const saidOf = (path: Path) => isFixed.get(pieceId(path));
  return {
    features,
    patterns,
    fixed: atTop.filter((path) => saidOf(path) === true),
    notKnown: {
      owners: [...notKnown.values()],
      fixed: atTop.filter((path) => typeof saidOf(path) !== "boolean"),
      unread,
    },
  };
};

const decodeStates = Schema.decodeUnknownOption(
  Schema.Struct({
    isComplete: Schema.Literal(true),
    microversionSkew: Schema.Literal(false),
    sourceMicroversion: Schema.String,
    features: Schema.Array(
      Schema.StructWithRest(Schema.Struct({ featureId: Schema.String }), [
        Schema.Record(Schema.String, Schema.Unknown),
      ]),
    ),
    featureStates: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const decodeState = Schema.decodeUnknownOption(
  Schema.Struct({ featureStatus: Schema.String, inactive: Schema.Boolean }),
);
/**
 * With what the list of mates says of those of the open assembly itself. Seen on real Onshape: the assembly's own
 * answer has no state of any mate, not even of a broken one, and those in modules have none anywhere. A list that is
 * of another version than the mates, or not whole, says nothing.
 */
export const withStates = (mates: CadMates, list: unknown, version: string): CadMates => {
  const read = Option.getOrNull(decodeStates(list));
  if (read?.sourceMicroversion !== version) return mates;
  const states = new Map(
    read.features.flatMap(({ featureId }) =>
      Option.toArray(decodeState(read.featureStates[featureId])).map(
        (state) => [featureId, state] as const,
      ),
    ),
  );
  const active = new Map<string, unknown>();
  for (const raw of read.features) {
    const state = states.get(raw.featureId);
    if (state && !state.inactive && stateOf(state.featureStatus) === "ok")
      active.set(raw.featureId, active.has(raw.featureId) ? null : raw);
  }
  return {
    ...mates,
    features: mates.features.map((feature) => {
      const state = feature.owner.length === 0 ? states.get(feature.id) : undefined;
      if (state === undefined) return feature;
      const said = feature.state === "unknown" ? stateOf(state.featureStatus) : feature.state;
      // One that Onshape leaves out of its work holds nothing, however sound it is.
      const updated = { ...feature, state: said, isOff: feature.isOff || state.inactive };
      return updated._tag === "mate" ? withCenters(updated, active) : updated;
    }),
  };
};
