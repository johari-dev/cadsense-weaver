// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous, as the other hashes here
import * as NodeCrypto from "node:crypto";

import { pieceId } from "@t3tools/shared/cadAssembly";

import { isJsonObject } from "../batch/sameFeatureJson.ts";
import {
  areAxes,
  atRoot,
  GROUP_TYPE,
  isLive,
  isStatus,
  type Json,
  type JsonObject,
  membersOf,
  numbersIn,
  object,
  type Of,
  partKey,
  type Path,
  pathOf,
  type Robot,
  robotOf,
  type RobotRead,
  text,
  type Which,
  without,
} from "./robotRead.ts";

/** A new part, held to one that is there. */
interface SentGroup {
  readonly id: string;
  readonly members: readonly [added: string, target: string];
}
export interface HoldMove extends Which {
  readonly meters: number;
  readonly degrees: number;
}
export type HoldFault =
  | ({ readonly _tag: "moved" } & HoldMove)
  /** Not as it was, in something other than its place. */
  | ({ readonly _tag: "changed" | "gone" | "added" } & Which)
  /** The new part is not there, or was fixed or held before the group came, which would pass that on. */
  | ({ readonly _tag: "not-loose" } & Which)
  /** The group is missing, does not work, or is not of one new part and one that was there. */
  | ({ readonly _tag: "not-held" } & Which)
  /** Something is missing that could hide any of the others. */
  | { readonly _tag: "not-said"; readonly what: string };

/** 0.0001 mm, which is ten times what Onshape itself calls zero. */
const SAME_METERS = 1e-7;
const SAME_RADIANS = (1e-4 * Math.PI) / 180;
/** Where on its part a mate sits. Published samples have it under either name. */
const FRAMES = new Set(["matedCS", "mateConnectorCS"]);

/** Which way it points, in either of Onshape's spellings. */
const AXES = new Set(["x", "y", "z"].flatMap((axis) => [`${axis}Axis`, `get${axis}Axis`]));

/** Null when one of them is no point. */
const metersBetween = (one: Json | undefined, other: Json | undefined) => {
  const [from, to] = [numbersIn(one, 3), numbersIn(other, 3)];
  return from && to && Math.hypot(...from.map((value, at) => value - to[at]!));
};

/** Exact, but for the places in a mate's frame. */
const isSame = (one: Json | undefined, other: Json | undefined, by = 0): boolean => {
  if (one === other) return true;
  if (typeof one === "number" && typeof other === "number") return Math.abs(one - other) <= by;
  if (Array.isArray(one) && Array.isArray(other))
    return one.length === other.length && one.every((value, at) => isSame(value, other[at], by));
  if (!isJsonObject(one) || !isJsonObject(other)) return false;
  return [...new Set([...Object.keys(one), ...Object.keys(other)])].every((key) => {
    const meters = key === "origin" ? metersBetween(one[key], other[key]) : null;
    return meters === null
      ? isSame(one[key], other[key], AXES.has(key) ? SAME_METERS : by)
      : meters <= SAME_METERS;
  });
};
/** Whether an id is anywhere in it, however it is named there. What somebody called a mate is no id. */
const mentions = (value: Json | undefined, id: string): boolean =>
  Array.isArray(value)
    ? value.some((one) => mentions(one, id))
    : isJsonObject(value)
      ? Object.entries(value).some(
          ([key, one]) => key === id || (key !== "name" && mentions(one, id)),
        )
      : value === id;

/** Without where its origin is, if it is a frame at all. Its axes stay, because another one is another joint. */
const originAside = (value: Json | undefined): Json | undefined => {
  if (!isJsonObject(value)) return value;
  // Onshape has two spellings for them.
  const axes = ["x", "z"].flatMap((axis) => {
    const numbers = numbersIn(value[`${axis}Axis`] ?? value[`get${axis}Axis`], 3);
    return numbers === null ? [] : [numbers];
  });
  const isFrame = numbersIn(value["origin"], 3) !== null && axes.length === 2 && areAxes(axes);
  return isFrame ? { ...value, origin: [0, 0, 0] } : value;
};
/** A mate or a connector, whose places on some parts do not count. */
const withoutOrigins = (json: JsonObject, mayMove: (path: Path) => boolean): JsonObject => {
  const data = json["featureData"];
  // Of another kind nobody knows what its places are.
  const isKnown = json["featureType"] === "mate" || json["featureType"] === "mateConnector";
  if (!isKnown || !isJsonObject(data)) return json;
  const aside = (one: JsonObject, path: Json | undefined): JsonObject =>
    mayMove(pathOf(path))
      ? Object.fromEntries(
          Object.entries(one).map(([key, value]) => [
            key,
            FRAMES.has(key) ? (originAside(value) ?? null) : value,
          ]),
        )
      : one;
  const ends = data["matedEntities"];
  return {
    ...json,
    featureData: {
      ...aside(data, data["occurrence"]),
      ...(Array.isArray(ends) && {
        matedEntities: ends.map((end: Json) =>
          isJsonObject(end) ? aside(end, end["matedOccurrence"]) : end,
        ),
      }),
    },
  };
};

/** How far each piece that is in both is from where it was. */
const movesBetween = (before: Robot, after: Robot): ReadonlyArray<HoldMove> =>
  [...after.occurrences].flatMap(([key, { path, name }]) => {
    const [was, is] = [before.places.get(key), after.places.get(key)];
    if (was === undefined || is === undefined) return [];
    const by = (at: number) => is[at]! - was[at]!;
    const meters = Math.hypot(by(3), by(7), by(11));
    // From the difference itself, because the cosine of a small angle hardly differs from one.
    const turn = Math.hypot(...[0, 1, 2, 4, 5, 6, 8, 9, 10].map(by));
    const radians = 2 * Math.asin(Math.min(1, turn / Math.sqrt(8)));
    return meters <= SAME_METERS && radians <= SAME_RADIANS
      ? []
      : [{ path, name, meters, degrees: (radians * 180) / Math.PI }];
  });

const RANK: Readonly<Record<string, number>> = { OK: 0, INFO: 0, WARNING: 1, ERROR: 2 };
const rankOf = (state: Json | undefined) => (isStatus(state) ? RANK[state]! : null);
/** Whether it works at least as well. What was said before has to be said again. */
const isNoWorse = (was: Json | undefined, is: Json | undefined) => {
  const [before, now] = [rankOf(was), rankOf(is)];
  if (now === null) return before === null && isSame(was, is);
  return now <= (before ?? 0);
};

const at = (things: Of) =>
  [...things].flatMap(([key, { json }]) => (/^(pattern |studio )?\|/.test(key) ? [json] : []));
/** Everything about the open assembly that can name one of its pieces. */
const namersIn = (robot: Robot) => [
  ...at(robot.features),
  ...at(robot.makers),
  ...[...robot.listed.values()].map(({ json }) => json),
];
/** A single part of the assembly itself that is on and has a shape. */
const isPartIn = (robot: Robot, id: string) => {
  const json = robot.instances.get(atRoot(id))?.json;
  return (
    json?.["type"] === "Part" &&
    isLive(json) &&
    robot.parts.has(partKey(json)) &&
    (json["errorStatus"] === undefined || json["errorStatus"] === "OK") &&
    robot.occurrences.has(id)
  );
};
const isTarget = (robot: Robot, id: string) =>
  isPartIn(robot, id) &&
  robot.occurrences.get(id)?.json["hidden"] === false &&
  // A pattern's copy goes where its seed does. What a second group of one part does was never tried.
  !at(robot.makers).some((json) =>
    Object.values(object(json["seedToPatternInstances"])).some((copies) => mentions(copies, id)),
  ) &&
  ![...robot.listed].some(
    ([group, { json }]) =>
      json["btType"] === GROUP_TYPE &&
      // Anywhere in it, also in a field that nobody knows.
      ([json, robot.features.get(atRoot(group))?.json].some((one) => mentions(one, id)) ||
        Object.hasOwn(object(robot.occurrences.get(id)?.json["mateStatuses"]), group)),
  );
const whichOf = (robot: Robot, id: string): Which =>
  robot.occurrences.get(id) ?? { path: [id], name: id };
/** The new parts that something holds or fixes already, or that are not there. */
const notLoose = (start: Robot, before: Robot, inserted: ReadonlyArray<string>) =>
  inserted.flatMap((id) => {
    const json = before.occurrences.get(id)?.json;
    const isLoose =
      !start.instances.has(atRoot(id)) &&
      isPartIn(before, id) &&
      json?.["fixed"] === false &&
      Object.keys(object(json["mateStatuses"])).length === 0 &&
      !namersIn(before).some((one) => mentions(one, id));
    return isLoose ? [] : [{ _tag: "not-loose", ...whichOf(before, id) } as const];
  });

/** What stands in the way of holding new parts, looked at before anything is held. */
export const checkHoldable = (input: {
  readonly start: RobotRead;
  readonly before: RobotRead;
  /** The ids of the new parts, held or not. */
  readonly inserted: ReadonlyArray<string>;
  readonly holds: ReadonlyArray<SentGroup["members"]>;
}): ReadonlyArray<HoldFault> => {
  const [start, before] = [robotOf(input.start), robotOf(input.before)];
  const notSaid = new Set([...start.notSaid, ...before.notSaid]);
  if (notSaid.size > 0) return [...notSaid].map((what) => ({ _tag: "not-said", what }));
  return [
    ...notLoose(start, before, input.inserted),
    ...input.holds.flatMap(([added, target]) =>
      isTarget(start, target) && isTarget(before, target)
        ? []
        : [{ _tag: "not-held", ...whichOf(before, added) } as const],
    ),
  ];
};

/**
 * Whether holding new parts changed anything else on the robot. `start` is from before anything was written,
 * `before` has all but the groups, and `after` is the end. Every difference between them is a fault unless it is
 * one of those named below, whether anybody knows what it means or not. `moved` is what the whole send moved,
 * other than what is new, for the user to look at.
 */
export const checkHolds = (input: {
  readonly start: RobotRead;
  readonly before: RobotRead;
  readonly after: RobotRead;
  /** The ids of the new parts, held or not. */
  readonly inserted: ReadonlyArray<string>;
  readonly groups: ReadonlyArray<SentGroup>;
  /** The Part Studios of this document whose shapes the same send may change, by their tabs. */
  readonly edited: ReadonlyArray<string>;
  /** The parts of this document that the same send gives a name. */
  readonly renamed: ReadonlyArray<{ readonly elementId: string; readonly partId: string }>;
}): { readonly faults: ReadonlyArray<HoldFault>; readonly moved: ReadonlyArray<HoldMove> } => {
  const [start, before, after] = [
    robotOf(input.start),
    robotOf(input.before),
    robotOf(input.after),
  ] as const;
  const notSaid = new Set([start, before, after].flatMap((robot) => robot.notSaid));
  if (notSaid.size > 0)
    return { faults: [...notSaid].map((what) => ({ _tag: "not-said", what })), moved: [] };

  const { groups, inserted } = input;
  const documentId = start.assemblies.get("")!.json["documentId"];
  const faults: Array<HoldFault> = [];
  const found = new Set<string>();
  const add = (_tag: Exclude<HoldFault["_tag"], "moved" | "not-said">, { path, name }: Which) => {
    const key = `${_tag} ${pieceId(path)}`;
    if (!found.has(key)) faults.push({ _tag, path, name });
    found.add(key);
  };

  const holderOf = (id: string) => groups.filter(({ members }) => members[0] === id);
  for (const one of notLoose(start, before, inserted)) add("not-loose", one);
  for (const [added] of groups.map(({ members }) => members))
    if (!inserted.includes(added)) add("not-loose", whichOf(before, added));
  for (const { id, members } of groups) {
    const [added, target] = members;
    const feature = after.features.get(atRoot(id))?.json ?? {};
    const listed = after.listed.get(id)?.json ?? {};
    const state = after.states.get(id)?.json ?? {};
    const named = membersOf(after.features.get(atRoot(id))?.json, after.listed.get(id)?.json);
    const others = [...after.instances.keys()].flatMap((key) =>
      key.startsWith("|") && !members.includes(key.slice(1)) ? [key.slice(1)] : [],
    );
    const isHeld =
      // One new part with two groups would tie together what moves apart.
      holderOf(added).length === 1 &&
      groups.filter((one) => one.id === id).length === 1 &&
      !before.listed.has(id) &&
      !before.features.has(atRoot(id)) &&
      isTarget(start, target) &&
      isTarget(before, target) &&
      members.every((member) => isPartIn(after, member)) &&
      feature["featureType"] === "mateGroup" &&
      feature["suppressed"] === false &&
      // Real Onshape has it only in the list.
      (feature["status"] === undefined || feature["status"] === "OK") &&
      listed["btType"] === GROUP_TYPE &&
      listed["suppressed"] === false &&
      listed["parentSuppressed"] !== true &&
      state["featureStatus"] === "OK" &&
      state["inactive"] === false &&
      // Nor in a field that nobody knows.
      !others.some((other) => [feature, listed, state].some((one) => mentions(one, other))) &&
      named?.length === 2 &&
      members.every((member) => named.some((path) => pieceId(path) === member)) &&
      members.every((member) => {
        const said = object(after.occurrences.get(member)?.json["mateStatuses"]);
        return !Object.hasOwn(said, id) || said[id] === "OK";
      });
    if (!isHeld) add("not-held", whichOf(before, added));
  }

  type Compare = (one: JsonObject, other: JsonObject, key: string) => boolean;
  const compare = (was: Of, is: Of, isAsBefore: Compare, mayBeNew: ReadonlySet<string>) => {
    for (const [key, one] of was) {
      const now = is.get(key);
      if (now === undefined) add("gone", one);
      else if (!isAsBefore(one.json, now.json, key)) add("changed", one);
    }
    for (const [key, one] of is) if (!was.has(key) && !mayBeNew.has(key)) add("added", one);
  };
  const NONE: ReadonlySet<string> = new Set();
  const inList = new Set(groups.map(({ id }) => id));
  const inDefinition = new Set(groups.map(({ id }) => atRoot(id)));
  const matesAt = (json: JsonObject) => object(json["mateStatuses"]);
  /** Without what a new group adds at its two members. */
  const matesAfter = (json: JsonObject, key: string) =>
    without(
      matesAt(json),
      ...groups.flatMap(({ id, members }) => (members.includes(key) ? [id] : [])),
    );
  // Not `isSame` itself, whose third argument is a tolerance and not a path.
  const isAsItWas: Compare = (one, other) => isSame(one, other);

  // Only a new part that is loose makes the whole less stiff, and only for as long as it is.
  const isStiff = (robot: Robot) => robot.assemblies.get("")?.json["isRigid"] === true;
  const isAllHeld = inserted.every((id) => holderOf(id).length > 0);
  const isStiffnessKept =
    isStiff(start) === isStiff(before)
      ? isStiff(before) === isStiff(after)
      : isStiff(start) && inserted.length > 0 && isStiff(after) === isAllHeld;
  const isSameAssembly: Compare = (one, other, key) =>
    key !== ""
      ? isSame(one, other)
      : isStiffnessKept && isSame(without(one, "isRigid"), without(other, "isRigid"));

  faults.push(
    ...movesBetween(before, after).map((move): HoldFault => ({ _tag: "moved", ...move })),
  );
  compare(
    before.occurrences,
    after.occurrences,
    (one, other, key) =>
      isSame(without(one, "mateStatuses"), without(other, "mateStatuses")) &&
      isSame(matesAt(one), matesAfter(other, key)),
    NONE,
  );
  compare(before.instances, after.instances, isAsItWas, NONE);
  compare(before.features, after.features, isAsItWas, inDefinition);
  compare(before.makers, after.makers, isAsItWas, NONE);
  compare(before.assemblies, after.assemblies, isSameAssembly, NONE);
  compare(before.parts, after.parts, isAsItWas, NONE);
  compare(before.listed, after.listed, isAsItWas, inList);
  compare(before.states, after.states, isAsItWas, inList);
  compare(before.rest, after.rest, isAsItWas, NONE);

  // The send can change parts of the user's own. That moves what hangs on them and where on them a mate sits, and
  // it must not break or change a mate. What became of the parts themselves, others look at.
  const isEdited = (json: JsonObject) =>
    json["documentId"] === documentId &&
    !json["documentVersion"] &&
    input.edited.includes(text(json["elementId"]));
  const noWorse =
    (key: string): Compare =>
    (one, other) =>
      isSame(without(one, key), without(other, key)) && isNoWorse(one[key], other[key]);
  compare(
    start.occurrences,
    after.occurrences,
    (one, other, key) => {
      const [was, is] = [matesAt(one), matesAfter(other, key)];
      return (
        isSame(without(one, "mateStatuses"), without(other, "mateStatuses")) &&
        [...Object.keys(was), ...Object.keys(is)].every((id) => isNoWorse(was[id], is[id]))
      );
    },
    new Set(inserted),
  );
  // A copy is called after its part, which the same send can name.
  const isRenamed = (json: JsonObject) =>
    json["documentId"] === documentId &&
    !json["documentVersion"] &&
    input.renamed.some(
      ({ elementId, partId }) => json["elementId"] === elementId && json["partId"] === partId,
    );
  const isSameInstance: Compare = (one, other) =>
    isRenamed(other) ? isSame(without(one, "name"), without(other, "name")) : isSame(one, other);
  compare(start.instances, after.instances, isSameInstance, new Set(inserted.map(atRoot)));
  const isSameFeature: Compare = (one, other, key) => {
    const above = start.features.get(key)!.path.slice(0, -1);
    // One in a module that is off everywhere has no place on the robot, so its parts are not known.
    const isPlaced = above.length > 0 || key.startsWith("|");
    // Of a mate at the top the list says whether it still works. Of one in a module real Onshape does not, so a part
    // that is another one now has to leave it as it was.
    const isStated = key.startsWith("|") || one["status"] !== undefined;
    const [was, is] = [one, other].map((json) =>
      withoutOrigins(json, (path) => {
        const tab = start.tabs.get(pieceId([...above, ...path]));
        return isStated && isPlaced && tab !== undefined && input.edited.includes(tab);
      }),
    ) as [JsonObject, JsonObject];
    return noWorse("status")(was, is, key);
  };
  compare(start.features, after.features, isSameFeature, inDefinition);
  compare(start.makers, after.makers, noWorse("status"), NONE);
  compare(start.assemblies, after.assemblies, isSameAssembly, NONE);
  // Those of the edited tabs can be others now, and a new part brings its own along.
  const isOfOthers = (things: Of) => new Map([...things].filter(([, { json }]) => !isEdited(json)));
  const ofNew = inserted.flatMap((id) => {
    const json = after.instances.get(atRoot(id))?.json;
    return json === undefined ? [] : [partKey(json)];
  });
  compare(isOfOthers(start.parts), isOfOthers(after.parts), isAsItWas, new Set(ofNew));
  compare(start.listed, after.listed, isAsItWas, inList);
  compare(start.states, after.states, noWorse("featureStatus"), inList);
  compare(start.rest, after.rest, isAsItWas, NONE);
  return { faults, moved: movesBetween(start, after) };
};

const SIDES: ReadonlyArray<(robot: Robot) => Of> = [
  ({ occurrences }) => occurrences,
  ({ instances }) => instances,
  ({ features }) => features,
  ({ makers }) => makers,
  ({ assemblies }) => assemblies,
  ({ parts }) => parts,
  ({ listed }) => listed,
  ({ states }) => states,
  ({ rest }) => rest,
];

const inOrder = (value: Json): Json =>
  Array.isArray(value)
    ? value.map(inOrder)
    : isJsonObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, inOrder(value[key]!)]),
        )
      : value;
/**
 * The same for two reads that say exactly the same of the whole robot, to know later whether what was checked is
 * still what Onshape says. Null for one that leaves something out.
 */
export const fingerprintOf = (read: RobotRead) => {
  const robot = robotOf(read);
  if (robot.notSaid.length > 0) return null;
  const said = [
    ...SIDES.map((side) =>
      Object.fromEntries([...side(robot)].map(([key, { json }]) => [key, json])),
    ),
    Object.fromEntries(robot.places),
  ];
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(inOrder(said)))
    .digest("hex");
};

/** Whether two reads say the same of the whole robot, such as the branch as it was checked and main after its merge. */
export const isSameRobot = (one: RobotRead, other: RobotRead) => {
  const [was, is] = [robotOf(one), robotOf(other)];
  if (was.notSaid.length > 0 || is.notSaid.length > 0) return false;
  return (
    movesBetween(was, is).length === 0 &&
    SIDES.every((side) => {
      const [before, after] = [side(was), side(is)];
      return (
        before.size === after.size &&
        [...before].every(([key, { json }]) => {
          const now = after.get(key);
          return now !== undefined && isSame(json, now.json);
        })
      );
    })
  );
};
