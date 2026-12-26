import type { CadPart, OnshapeFeature } from "@t3tools/contracts";
import { type Changes, type Entity, isPart, type Rebuild } from "@t3tools/featurescript";
import * as Predicate from "effect/Predicate";

import { joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import { measureModel, twinsOf } from "./shapeDifference.ts";

/** A part of Onshape's shape that a change may have made another, which this computer cannot tell or build. */
export type DoubtfulPart = Pick<CadPart, "partId" | "name">;

export interface PartByPart {
  /** Onshape's shape with the parts that a change made others in their place. Null when nothing is left. */
  readonly file: Uint8Array | null;
  /**
   * The change reaches them, or that cannot be told, and what this computer has of them was never the same
   * as Onshape's, or something that was left out may work on them. They are in the file as Onshape had them.
   */
  readonly doubtful: ReadonlyArray<DoubtfulPart>;
  /**
   * The parts in the file that were built here, by their ids there. Each was the same as in Onshape before
   * the change, and so were all that the same features made, or it is new and made with nothing unknown.
   */
  readonly made: ReadonlyArray<string>;
  /** The features that made a part which was built here, and may not be shown. */
  readonly withheld: ReadonlySet<string>;
}

/**
 * Which of the parts built here from the unedited features are the very same as Onshape's: Onshape's ids by
 * ours. `ours` has the engine's ids of the bodies. What Onshape has more, or otherwise, is not in it.
 */
export const knownParts = (ours: Uint8Array, onshape: Uint8Array): ReadonlyMap<string, string> => {
  const [here, there] = [measureModel(ours, true), measureModel(onshape, false)];
  const idOf = (file: Uint8Array, measured: typeof here) => {
    const { parts } = readShapeFile(file).header;
    return new Map(measured.map((part, index) => [part, parts[index]!.partId]));
  };
  const [ourIds, theirIds] = [idOf(ours, here), idOf(onshape, there)];
  return new Map(
    [...twinsOf(here, there)].map(([one, other]) => [ourIds.get(one)!, theirIds.get(other)!]),
  );
};

/** Features that no part is another for, unless a later one uses them. */
const SHAPELESS = new Set(["newSketch", "assignVariable", "cPlane", "mateConnector", "helix"]);
const isShaping = ({ featureType, parameters }: OnshapeFeature) =>
  !SHAPELESS.has(featureType) &&
  !(Array.isArray(parameters) ? parameters : []).some(
    (one: unknown) =>
      Predicate.hasProperty(one, "parameterId") &&
      one.parameterId === "operationType" &&
      Predicate.hasProperty(one, "value") &&
      one.value === "NEW",
  );

const makersOf = ({ createdBy, alsoCreatedBy = [] }: Entity) =>
  [createdBy, ...alsoCreatedBy].flatMap(([feature]) => feature ?? []);
const meet = (one: Iterable<string>, others: ReadonlySet<string>) =>
  [...one].some((id) => others.has(id));

/**
 * Onshape's last shape with what a change made of it, part by part. `base` and `draft` have left features out.
 * What a part is made of comes from Onshape's own shape. Not known is whether a feature that was left out,
 * and did not work on a part before, does so now without naming it. So nothing new here is as good as checked.
 */
export const partByPart = ({
  onshape,
  known,
  base,
  draft,
  drawn,
  original,
  features,
  changes,
}: {
  readonly onshape: Uint8Array;
  readonly known: ReadonlyMap<string, string>;
  readonly base: Rebuild;
  readonly draft: Rebuild;
  /** The draft's shape as a model file, null when nothing is left here. */
  readonly drawn: Uint8Array | null;
  /** The unedited features. */
  readonly original: ReadonlyArray<OnshapeFeature>;
  /** Of the draft. */
  readonly features: ReadonlyArray<OnshapeFeature>;
  readonly changes: Changes;
}): PartByPart => {
  const theirs = readShapeFile(onshape);
  const ours = drawn && readShapeFile(drawn);
  const bodiesOf = ({ geometry }: Rebuild) =>
    [...(geometry?.entities.values() ?? [])].filter(isPart);
  const [then, now] = [bodiesOf(base), bodiesOf(draft)];
  const twins = new Set(known.values());
  const unknown = theirs.header.parts
    .filter(({ partId }) => !twins.has(partId))
    .map((part) => ({
      part,
      makers: new Set<string>(part.faceFeatureIds.flat()),
      // Onshape did not say what made this one, or not all of it.
      isUntold: part.faceFeatureIds.some((of) => of.length === 0),
    }));

  /** The features whose bodies go together, since one of them made some of both. */
  const families: Array<Set<string>> = [];
  for (const body of [...then, ...now]) {
    const makers = new Set(makersOf(body));
    const same = families.filter((family) => meet(family, makers));
    for (const family of same) {
      families.splice(families.indexOf(family), 1);
      for (const id of family) makers.add(id);
    }
    families.push(makers);
  }

  const changed = features.filter(({ featureId }) => changes.features.has(featureId));
  /** Whether a feature that did something else than before may do it to a part of these makers. */
  const isWorkedOn = (makers: ReadonlySet<string>, by: ReadonlyArray<OnshapeFeature>) =>
    by.some(({ featureId }) => {
      const uses = changes.uses.get(featureId);
      return uses === null || (uses !== undefined && meet(uses, makers));
    });
  const [leftOut, wasLeftOut] = [new Set(draft.leftOut), new Set(base.leftOut)];
  /** They can have worked on a part before, or work on one now, and neither is seen here. */
  const unseen = changed.filter(
    (one) => isShaping(one) && (leftOut.has(one.featureId) || wasLeftOut.has(one.featureId)),
  );

  const before = new Map(original.map((one) => [one.featureId, JSON.stringify(one)]));
  const isEdited = new Map<string, boolean>(
    features.map((one) => [one.featureId, before.get(one.featureId) !== JSON.stringify(one)]),
  );
  /** All that a feature is made with in the end, itself included. */
  const madeWith = (featureId: string) => {
    const all = new Set<string>();
    const queue = [featureId];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (all.has(next)) continue;
      all.add(next);
      queue.push(...(changes.uses.get(next) ?? []));
    }
    return all;
  };

  const doubtful = new Set<string>();
  for (const { part, makers, isUntold } of unknown)
    if (
      (isUntold && changes.features.size > 0) ||
      meet(makers, changes.features) ||
      isWorkedOn(makers, changed.filter(isShaping))
    )
      doubtful.add(part.partId);

  const sorted = families.map((family) => {
    const isOf = (body: Entity) => meet(makersOf(body), family);
    const [old, current] = [then.filter(isOf), now.filter(isOf)];
    const gone = old.filter(({ id }) => changes.gone.has(id));
    const made = current.filter(({ id }) => changes.made.has(id));
    return { family, old, current, gone, made };
  });
  /** Those of which what is here may be wrong. */
  const unsure = new Set<Set<string>>();
  for (const { family, old } of sorted)
    if (
      !old.every(({ id }) => known.has(id)) ||
      unknown.some(({ makers }) => meet(makers, family)) ||
      isWorkedOn(family, unseen)
    )
      unsure.add(family);
  // What a new part is made with is here as in Onshape, too. If an old one came out right with something
  // that is not, it still does as long as that stays as it was. Of what the user wrote, nobody knows that.
  const isMadeWithDoubt = (family: ReadonlySet<string>) =>
    changed.some(({ featureId }) => {
      if (!family.has(featureId)) return false;
      const all = madeWith(featureId);
      const isOwn = [...all].some((id) => isEdited.get(id));
      return (
        unknown.some(
          ({ part, makers }) => (isOwn || doubtful.has(part.partId)) && meet(all, makers),
        ) || [...unsure].some((other) => other !== family && meet(all, other))
      );
    });
  for (let count = -1; count !== unsure.size;) {
    count = unsure.size;
    for (const { family, gone, made } of sorted)
      if (gone.length + made.length > 0 && isMadeWithDoubt(family)) unsure.add(family);
  }

  const replaced = new Set<string>();
  const withheld = new Set<string>();
  const shown: Array<{ readonly from: ShapeFile; readonly part: CadPart }> = [];
  for (const { family, old, current, gone, made } of sorted) {
    if (unsure.has(family)) {
      const isReached = gone.length + made.length > 0 || isWorkedOn(family, unseen);
      for (const { id } of old) {
        const twin = known.get(id);
        if (twin !== undefined && isReached) doubtful.add(twin);
      }
      if (made.length > 0) for (const id of family) withheld.add(id);
      continue;
    }
    for (const { id } of gone) replaced.add(known.get(id)!);
    // The one that was made in the same way before gives it its name and color.
    const wayOf = ({ createdBy }: Entity) => createdBy.join(".");
    for (const body of made) {
      const part = ours?.header.parts.find(({ partId }) => partId === body.id);
      if (!ours || !part) continue;
      const alike = (all: ReadonlyArray<Entity>) => all.filter((one) => wayOf(one) === wayOf(body));
      const [before, after] = [alike(old), alike(current)];
      const twin = before.length === after.length ? before[after.indexOf(body)] : undefined;
      const look = theirs.header.parts.find(({ partId }) => partId === known.get(twin?.id ?? ""));
      shown.push({
        from: ours,
        part: look === undefined ? part : { ...part, name: look.name, color: look.color },
      });
    }
  }

  const kept = theirs.header.parts.filter(({ partId }) => !replaced.has(partId));
  return {
    file: joinParts([...kept.map((part) => ({ from: theirs, part })), ...shown]),
    doubtful: kept.flatMap(({ partId, name }) => (doubtful.has(partId) ? [{ partId, name }] : [])),
    made: shown.map(({ part }) => part.partId),
    withheld,
  };
};
