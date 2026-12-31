import type { CadPart, OnshapeFeature } from "@t3tools/contracts";
import { type Changes, type Entity, isPart, type Rebuild } from "@t3tools/featurescript";
import * as Predicate from "effect/Predicate";

import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { sameJson } from "../mirror/featureList.ts";
import { joinParts, readShapeFile, type ShapeFile } from "../models/joinParts.ts";
import type { DrawingSplit } from "./bodyWorker.ts";
import { sameOutlines } from "./sameOutlines.ts";
import { measureModel, twinsOf } from "./shapeDifference.ts";

/** A part of the shape that is shown, by its id and name there. */
export type ShownPart = Pick<CadPart, "partId" | "name">;

/** Selection evidence, keyed by the rebuilt body's id. Only syncedPartId
 * can establish the identity of a particular occurrence. */
export interface BodyMembership {
  readonly makers: readonly string[];
  /** Siblings can replace a set together without a pairing within it. */
  readonly replaces: readonly string[];
  readonly uncertain?: string;
}

export interface PartByPart {
  /** A size change disconnected a previously single solid at its creator. */
  readonly splits?: readonly DrawingSplit[];
  /** Only for showing a size edit. Never authorizes sending it. */
  readonly level?: "proven" | "probable";
  /** Onshape's shape with the parts that a change made others in their place. Null when nothing is left. */
  readonly file: Uint8Array | null;
  /**
   * The change reaches them, or that cannot be told, and what this computer has of them was never the same
   * as Onshape's, or something that was left out may work on them. Omitted parts keep their synced id here.
   */
  readonly doubtful: ReadonlyArray<ShownPart>;
  /**
   * The parts in the file that were built here, by their ids there. Each was the same as in Onshape before
   * the change, and so were all that the same features made, or it is new and made with nothing unknown.
   */
  readonly made: ReadonlyArray<ShownPart & { readonly syncedPartId?: string }>;
  readonly membership?: Readonly<Record<string, BodyMembership>>;
  /** The draft is missing a part in the drawing. */
  readonly missesParts: boolean;
  /** Synced solids withheld from the drawing even before a deletion. */
  readonly omittedPartIds?: readonly string[];
  /** The features that made a part which was built here, and may not be shown. */
  readonly withheld: ReadonlySet<string>;
}

/**
 * Which of the parts built here from the unedited features are the very same as Onshape's: Onshape's ids by
 * ours. `ours` has the engine's ids of the bodies. What Onshape has more, or otherwise, is not in it.
 */
export const knownParts = (ours: Uint8Array, onshape: Uint8Array): ReadonlyMap<string, string> => {
  // The full comparison requires the same number of mesh faces. Avoid
  // measuring every triangle of imports with no possible counterpart.
  const candidates = (file: Uint8Array) => {
    const from = readShapeFile(file);
    const { parts, meshes } = from.header;
    const count = (part: CadPart) => meshes[part.mesh]!.faces.count;
    const counts = new Set(parts.map(count));
    const measure = (other: ReadonlySet<number>, isOurs: boolean) => {
      const possible = parts.filter((p) => other.has(count(p)));
      const selected =
        possible.length === parts.length
          ? file
          : joinParts(possible.map((part) => ({ from, part })));
      const measured = selected ? measureModel(selected, isOurs) : [];
      return { measured, ids: new Map(measured.map((p, i) => [p, possible[i]!.partId])) };
    };
    return { counts, measure };
  };
  const local = candidates(ours),
    synced = candidates(onshape);
  const here = local.measure(synced.counts, true),
    there = synced.measure(local.counts, false);
  return new Map(
    [...twinsOf(here.measured, there.measured)].map(([one, other]) => [
      here.ids.get(one)!,
      there.ids.get(other)!,
    ]),
  );
};

/** Features that no part is another for, unless a later one uses them. */
const SHAPELESS = new Set(["newSketch", "assignVariable", "cPlane", "mateConnector", "helix"]);
export const isShaping = ({ featureType, namespace, parameters }: OnshapeFeature) =>
  // Someone's own feature can have any name.
  (Boolean(namespace) || !SHAPELESS.has(featureType)) &&
  !(Array.isArray(parameters) ? parameters : []).some(
    (one: unknown) =>
      Predicate.hasProperty(one, "parameterId") &&
      one.parameterId === "operationType" &&
      Predicate.hasProperty(one, "value") &&
      one.value === "NEW",
  );

type Part = Pick<Entity, "id" | "createdBy" | "alsoCreatedBy"> & { readonly profile?: string };
const makersOf = ({ createdBy, alsoCreatedBy = [] }: Part) =>
  [createdBy, ...alsoCreatedBy].flatMap(([feature]) => feature ?? []);
const meet = (one: Iterable<string>, others: ReadonlySet<string>) =>
  [...one].some((id) => others.has(id));

// A new depth does not change which solid an operation made. A different
// operation, scope, pattern count or section can change that identity.
const withoutSizes = ({ name: _, parameters, ...feature }: OnshapeFeature) => ({
  ...feature,
  parameters: Array.isArray(parameters)
    ? parameters.map((p) => {
        if (!isJsonObject(p) || p.btType !== "BTMParameterQuantity-147" || p.isInteger) return p;
        const { expression: _expression, value: _value, ...rest } = p;
        return rest;
      })
    : parameters,
});

/** Record the makers a feature worked on separately from those it only copied. */
const workIn = (rebuild: Rebuild, featureId: string) => {
  const index = rebuild.features.findIndex((one) => one.featureId === featureId);
  const makers = new Set<string>();
  const seeds = new Set<string>();
  const consumed = new Set<string>();
  let solids = 0;
  if (index < 0 || rebuild.leftOut.includes(featureId)) return { makers, seeds, consumed, solids };
  const [had, has] = [rebuild.models[index]!.geometry, rebuild.models[index + 1]!.geometry];
  if (had === has) return { makers, seeds, consumed, solids };
  const bodies = new Set<string>();
  for (const one of has.entities.values())
    if (had.entities.get(one.id) !== one) bodies.add(one.body);
  for (const one of had.entities.values()) if (!has.entities.has(one.id)) bodies.add(one.body);
  for (const id of bodies) {
    const before = had.entities.get(id);
    const after = has.entities.get(id);
    if (
      !before &&
      after &&
      isPart(after) &&
      after.bodyType === "SOLID" &&
      after.createdBy.length === 1 &&
      after.createdBy[0] === featureId
    )
      solids++;
    if (before && !after && isPart(before))
      for (const maker of makersOf(before)) consumed.add(maker);
    for (const body of [before, after])
      for (const maker of body ? makersOf(body) : []) makers.add(maker);
    // A query for all solids names no makers. Read the actual seeds at
    // creation, while they still exist and before any subsequent moves.
    for (const origin of has.origins.get(id) ?? []) {
      if (origin.kind !== "COPY" || origin.operation[0] !== featureId) continue;
      for (const source of origin.from) {
        const seed = had.entities.get(source);
        if (seed) for (const maker of makersOf(seed)) seeds.add(maker);
      }
    }
  }
  return { makers, seeds, consumed, solids };
};

const newExtrusion = (row: OnshapeFeature) =>
  !row.namespace &&
  row.featureType === "extrude" &&
  Array.isArray(row.parameters) &&
  row.parameters.some(
    (p) => isJsonObject(p) && p.parameterId === "operationType" && p.value === "NEW",
  );

/** Count the original blank before later cuts or deletions change its bodies. */
export const extrusionCounts = (rebuild: Rebuild, features: readonly OnshapeFeature[]) =>
  Object.fromEntries(
    features
      .filter(newExtrusion)
      .map(({ featureId }) => [featureId, workIn(rebuild, featureId).solids] as const),
  );

/** Follow a swept body's boundary through the sketch region to the original drawn curves.
 * Split or overlapping curves do not identify a region uniquely. Never compare transient ids
 * across rebuilds. */
const bodiesOf = ({ geometry }: Rebuild, unchangedSketches?: ReadonlySet<string>): Part[] => {
  if (!geometry) return [];
  const { entities, origins } = geometry;
  const pieces = new Map<string, number>();
  for (const [id, history] of origins) {
    if (entities.get(id)?.type !== "EDGE") continue;
    for (const origin of history)
      if (origin.kind === "IMPRINT")
        for (const source of origin.from) pieces.set(source, (pieces.get(source) ?? 0) + 1);
  }
  const sweptProfile = (body: Entity) => {
    const [sweep, other] = origins.get(body.id) ?? [];
    if (
      other ||
      !sweep ||
      sweep.kind !== "SWEPT" ||
      !sweep.from.length ||
      body.bodyType !== "SOLID" ||
      body.alsoCreatedBy?.length
    )
      return;
    const curves = new Set<string>();
    for (const edge of sweep.from) {
      const [imprint, more] = origins.get(edge) ?? [];
      if (
        more ||
        !imprint ||
        imprint.kind !== "IMPRINT" ||
        imprint.unsure ||
        imprint.from.length !== 1
      )
        return;
      const source = imprint.from[0]!;
      if (pieces.get(source) !== 1) return;
      const curve = entities.get(source)?.sketch;
      if (!curve?.entityId) return;
      // A pattern may repeat multiple seeds. Only this seed's own curves
      // can prove or disqualify its profile.
      if (unchangedSketches && !unchangedSketches.has(curve.sketchId[0] ?? "")) return;
      curves.add(JSON.stringify([curve.sketchId, curve.entityId]));
    }
    if (curves.size === sweep.from.length) return JSON.stringify([...curves].sort());
  };
  // The instance name distinguishes repetitions, but several seeds can share
  // one instance. Keep each seed's creator on the way back to its outline.
  const profileOf = (body: Entity) => {
    const seeds: Entity["createdBy"][] = [];
    for (;;) {
      const [origin, other] = origins.get(body.id) ?? [];
      if (origin?.kind !== "COPY") break;
      if (other || body.alsoCreatedBy?.length || origin.from.length !== 1) return;
      const seed = entities.get(origin.from[0]!);
      if (!seed || !isPart(seed) || seed.bodyType !== "SOLID") return;
      seeds.push(seed.createdBy);
      body = seed;
    }
    const profile = sweptProfile(body);
    return profile && seeds.length ? JSON.stringify([seeds, profile]) : profile;
  };
  return [...entities.values()].filter(isPart).map((body) => {
    const { id, createdBy, alsoCreatedBy } = body;
    const profile = profileOf(body);
    return { id, createdBy, ...(alsoCreatedBy && { alsoCreatedBy }), ...(profile && { profile }) };
  });
};

/** Only the identities and makers of the original bodies are needed after the comparison. */
export const originalParts = (base: Rebuild) => ({
  bodies: bodiesOf(base),
  leftOut: base.leftOut,
  work: new Map(base.features.map(({ featureId }) => [featureId, workIn(base, featureId)])),
});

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
  sizeOnly,
  changesOnly,
  previouslySynced,
}: {
  readonly onshape: Uint8Array;
  readonly known: ReadonlyMap<string, string>;
  readonly base: ReturnType<typeof originalParts>;
  readonly draft: Rebuild;
  /** The draft's shape as a model file, null when nothing is left here. */
  readonly drawn: Uint8Array | null;
  /** The unedited features. */
  readonly original: ReadonlyArray<OnshapeFeature>;
  /** Of the draft. */
  readonly features: ReadonlyArray<OnshapeFeature>;
  readonly changes: Changes;
  readonly sizeOnly: boolean;
  readonly changesOnly?: boolean;
  readonly previouslySynced?: ReadonlySet<string>;
}): PartByPart & { unchanged: boolean; incomplete: ReadonlyMap<string, string> } => {
  const theirs = readShapeFile(onshape);
  const ours = drawn && readShapeFile(drawn);
  const keepsOutlines = sameOutlines(original, features);
  const unchangedSketches = keepsOutlines
    ? undefined
    : new Set<string>(
        original.flatMap((one) => {
          if (one.featureType !== "newSketch") return [];
          const current = features.find((f) => f.featureId === one.featureId);
          return current && sameOutlines([one], [current]) ? [one.featureId] : [];
        }),
      );
  const [then, now] = [base.bodies, bodiesOf(draft, unchangedSketches)];
  const twins = new Set(known.values());
  const occurrences = new Map<string, number>();
  for (const { partId } of theirs.header.parts)
    occurrences.set(partId, (occurrences.get(partId) ?? 0) + 1);
  const uniqueTwin = ({ id }: Part) => {
    const twin = known.get(id);
    return twin && occurrences.get(twin) === 1 ? twin : undefined;
  };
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

  const at = new Map<string, number>(features.map(({ featureId }, index) => [featureId, index]));
  const changed = features.filter(({ featureId }) => changes.features.has(featureId));
  const [leftOut, wasLeftOut] = [new Set(draft.leftOut), new Set(base.leftOut)];
  const isUnseen = ({ featureId }: OnshapeFeature) =>
    leftOut.has(featureId) || wasLeftOut.has(featureId);
  /** Whether a feature may do something to a part of these makers, by what it names. */
  const mayWorkOn = (one: OnshapeFeature, makers: ReadonlySet<string>) => {
    if (!isShaping(one)) return false;
    // One on what was left out works on the part that this was put on. A sketch, or a part of its own, isn't
    // on the parts that it's only measured from.
    const all = new Set<string>();
    const queue: Array<string> = [one.featureId];
    while (queue.length > 0) {
      const next = queue.pop()!;
      const uses = changes.uses.get(next);
      if (uses === null) return true;
      for (const maker of changes.on.get(next) ?? []) all.add(maker);
      for (const id of uses ?? []) {
        const other = features[at.get(id) ?? -1];
        if (other && leftOut.has(other.featureId) && !all.has(id) && isShaping(other))
          queue.push(id);
        all.add(id);
      }
    }
    return meet(all, makers);
  };
  /** For each feature of the original, the first place that one after it has now. */
  const placeAfter = new Map<string, number>();
  let nearest = Number.POSITIVE_INFINITY;
  for (const { featureId } of original.toReversed()) {
    placeAfter.set(featureId, nearest);
    nearest = Math.min(nearest, at.get(featureId) ?? nearest);
  }
  /** The first place in the list from which something is another. One that moved is missing where it was, too. */
  const firstOf = (some: ReadonlyArray<OnshapeFeature>) =>
    some.reduce(
      (first, { featureId }) =>
        Math.min(
          first,
          at.get(featureId)!,
          (placeAfter.get(featureId) ?? Number.POSITIVE_INFINITY) - 0.5,
        ),
      Number.POSITIVE_INFINITY,
    );

  // A new name makes nothing else of it.
  const madeOf = ({ name: _, ...one }: OnshapeFeature) => JSON.stringify(one);
  const before = new Map(original.map((one) => [one.featureId, madeOf(one)]));
  const edited = new Set<string>(
    features
      .filter((one) => before.get(one.featureId) !== madeOf(one))
      .map(({ featureId }) => featureId),
  );
  /** All that a feature is made with in the end, without itself: it can have worked on an unknown part, too. */
  const madeWith = (featureId: string) => {
    const all = new Set<string>();
    const queue = [featureId];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (all.has(next)) continue;
      all.add(next);
      queue.push(...(changes.shapedBy.get(next) ?? []));
    }
    all.delete(featureId);
    return all;
  };

  const wayOf = ({ createdBy }: Part) => createdBy.join(".");
  const sorted = families.map((family) => {
    const isOf = (body: Part) => meet(makersOf(body), family);
    const [old, current] = [then.filter(isOf), now.filter(isOf)];
    const gone = old.filter(({ id }) => changes.gone.has(id));
    const made = current.filter(({ id }) => changes.made.has(id));
    const isKnown =
      old.every(({ id }) => known.has(id)) &&
      !unknown.some(({ makers }) => meet(makers, family)) &&
      // One that comes back because what took it away is gone was never held against Onshape's.
      made.every(
        (body) =>
          old.some((one) => wayOf(one) === wayOf(body)) ||
          makersOf(body).every(
            (maker) => edited.has(maker) || (old.length > 0 && changes.features.has(maker)),
          ),
      );
    return { family, old, current, gone, made, isKnown };
  });

  const currentWork = new Map<string, ReturnType<typeof workIn>>();
  const draftWork = (id: string) => {
    const work = currentWork.get(id) ?? workIn(draft, id);
    currentWork.set(id, work);
    return work;
  };
  const works = new Map<string, ReadonlySet<string>>();
  // Inspect the blank immediately after its extrusion. Later failed cuts
  // can leave the original plate on screen even when the new pad broke off.
  const splits = changed.flatMap((row) => {
    const id = row.featureId;
    if (
      !newExtrusion(row) ||
      !row.name.trim() ||
      isUnseen(row) ||
      edited.has(id) ||
      base.work.get(id)?.solids !== 1
    )
      return [];
    const inputs = changes.shapedBy.get(id);
    if (
      !inputs?.size ||
      [...inputs].some(
        (parent) => edited.has(parent) || leftOut.has(parent) || wasLeftOut.has(parent),
      )
    )
      return [];
    const { solids } = draftWork(id);
    return solids > 1 ? [{ name: row.name, solids }] : [];
  });
  /** That, now and before. What it cuts here it can miss in Onshape, and the other way round. */
  const workOf = ({ featureId }: OnshapeFeature) => {
    const work =
      works.get(featureId) ??
      new Set([...draftWork(featureId).makers, ...(base.work.get(featureId)?.makers ?? [])]);
    works.set(featureId, work);
    return work;
  };
  // Without a profile, a single output can also mean a different region or
  // a different surviving sibling. A feature that consumes a sibling
  // need not be a maker of the survivor.
  const changedMakers = new Set<string>();
  for (const prior of original) {
    const next = features[at.get(prior.featureId) ?? -1];
    if (next && (!edited.has(prior.featureId) || sameJson(withoutSizes(prior), withoutSizes(next))))
      continue;
    changedMakers.add(prior.featureId);
    for (const maker of base.work.get(prior.featureId)?.consumed ?? []) changedMakers.add(maker);
    if (next) for (const maker of draftWork(next.featureId).consumed) changedMakers.add(maker);
  }
  // Check the source outlines of this maker, not the position of other
  // sketches. Added cuts can change the solid without replacing its maker.
  const redrawn = new Set(
    original.flatMap((f) =>
      f.featureType === "newSketch" && unchangedSketches && !unchangedSketches.has(f.featureId)
        ? [f.featureId]
        : [],
    ),
  );
  const sameSource = (maker: string) => {
    // Copies keep their instance paths even if the original switched regions.
    const sources = new Set([maker]);
    for (const id of sources) {
      if (changedMakers.has(id)) return false;
      if (redrawn.size && changes.uses.get(id) === null) return false;
      // A face used as a profile inherits its maker's outline. An independent
      // sketch on that face supplies its own outline instead.
      for (const source of changes.shapedBy.get(id) ?? []) {
        const feature = features[at.get(source) ?? -1];
        if (!feature) continue;
        if (redrawn.has(feature.featureId)) return false;
        if (!SHAPELESS.has(feature.featureType)) sources.add(source);
      }
      const seeds = base.work.get(id)?.seeds;
      if (!seeds?.size) continue;
      const current = draftWork(id).seeds;
      if (seeds.size !== current.size) return false;
      for (const seed of seeds) {
        if (!current.has(seed)) return false;
        sources.add(seed);
      }
    }
    return true;
  };
  /** Whether one that is in doubt can have worked on a part of these makers. */
  const canReach = (one: OnshapeFeature, makers: ReadonlySet<string>) => {
    const targets = changes.targets.get(one.featureId) ?? new Set<string>();
    // A custom one that doesn't say what it takes would put everything in doubt.
    if (leftOut.has(one.featureId))
      return changes.uses.get(one.featureId) !== null && mayWorkOn(one, makers);
    return (
      meet(workOf(one), makers) ||
      (targets.size > 0 ? meet(targets, makers) : mayWorkOn(one, makers))
    );
  };

  // Doubt starts where the change reaches something that is not known, and goes on through the list: to all
  // that is made with it later, and to all that this works on. It is kept from where on each part is in doubt.
  const doubtful = new Map<string, number>();
  const removed = original.filter(({ featureId }) => !at.has(featureId));
  // Moves preserve the creator, and can exchange identical siblings. Walk
  // backwards so each pattern reads its seeds only up to the time it ran.
  // Compare order too: the same moves before and after a pattern differ.
  const history = (
    maker: string,
    list: readonly OnshapeFeature[],
    work: (id: string) => ReturnType<typeof workIn> | undefined,
  ) => {
    const sources = new Set([maker]);
    const steps: string[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const { featureId: id } = list[i]!;
      if (sources.delete(id)) {
        for (const seed of changes.shapedBy.get(id) ?? []) sources.add(seed);
        for (const seed of work(id)?.seeds ?? []) sources.add(seed);
      } else if (!meet(work(id)?.makers ?? [], sources)) continue;
      steps.push(id);
      if (!sources.size) break;
    }
    return steps;
  };
  const touchedMakers = new Map<string, boolean>();
  const touched = (maker: string) => {
    const cached = touchedMakers.get(maker);
    if (cached !== undefined) return cached;
    const was = history(maker, original, (id) => base.work.get(id));
    const current = history(maker, features, draftWork);
    const different =
      was.length !== current.length ||
      was.some((id, i) => id !== current[i] || changes.features.has(id));
    touchedMakers.set(maker, different);
    return different;
  };
  const unsure = new Map<ReadonlySet<string>, number>();
  const soleMissing = new Map<ReadonlySet<string>, OnshapeFeature>();
  const infected = new Set<string>();
  const lower = <Key>(all: Map<Key, number>, key: Key, since: number) => {
    if ((all.get(key) ?? Number.POSITIVE_INFINITY) <= since) return false;
    all.set(key, since);
    return true;
  };
  for (const { part, makers, isUntold } of unknown) {
    const reaching = changed.filter((one) => makers.has(one.featureId) || mayWorkOn(one, makers));
    if (reaching.length > 0) lower(doubtful, part.partId, firstOf(reaching));
    // One that was deleted has no place any more, so it counts from the start, whatever else reaches this.
    if (
      (isUntold && changes.features.size > 0) ||
      removed.some((one) => makers.has(one.featureId) || mayWorkOn(one, makers))
    )
      lower(doubtful, part.partId, -1);
  }
  for (const { family, old, current, gone, made, isKnown } of sorted) {
    // A pair trading places can leave the set of shapes completely unchanged.
    // Doubt only the matched occurrence here. Its geometry is still correct,
    // and a different seed of this pattern may have a proven identity.
    for (const part of old) {
      const match = changes.sameShape.get(part.id);
      if (match === undefined) continue;
      const other = now.find((one) => one.id === match);
      const twin = known.get(part.id);
      if (!other || twin === undefined) continue;
      const sibling = (one: Part) => wayOf(one) === wayOf(part);
      // Split curves give neither sibling a usable profile. Equal geometry
      // then only suffices while the operations on them are unchanged.
      if (
        !sibling(other) ||
        other.profile !== part.profile ||
        (!part.profile &&
          (old.filter(sibling).length > 1 || current.filter(sibling).length > 1) &&
          makersOf(part).some(touched))
      )
        lower(doubtful, twin, -1);
    }
    // A failed creator can lose its own outputs even when it never works on existing parts.
    const reaching = changed.filter(
      (one) =>
        (leftOut.has(one.featureId) && family.has(one.featureId)) ||
        (isUnseen(one) && mayWorkOn(one, family)),
    );
    // Keep the full scope test here. A second failed all-body cut may have
    // no explicit targets and would be missed by canReach alone.
    if (reaching.length === 1) soleMissing.set(family, reaching[0]!);
    if (reaching.length > 0) lower(unsure, family, firstOf(reaching));
    // One that is deleted may have worked on it, though it is the same here without: what was done to it
    // later can have taken the trace of that. What was made with it in between has no such luck.
    if (removed.some((one) => wasLeftOut.has(one.featureId) && mayWorkOn(one, family)))
      lower(unsure, family, -1);
    if (isKnown || gone.length + made.length === 0) continue;
    const making = changed.filter((one) => family.has(one.featureId) || meet(workOf(one), family));
    const isByRemoved = removed.some(
      (one) => family.has(one.featureId) || meet(workOf(one), family) || mayWorkOn(one, family),
    );
    lower(unsure, family, isByRemoved || making.length === 0 ? -1 : firstOf(making));
  }
  const isInDoubt = (one: OnshapeFeature, index: number) => {
    const uses = changes.shapedBy.get(one.featureId) ?? new Set<string>();
    if (
      meet(uses, infected) ||
      unknown.some(
        ({ part, makers }) => (doubtful.get(part.partId) ?? index) < index && meet(uses, makers),
      ) ||
      [...unsure].some(([family, since]) => since < index && meet(uses, family))
    )
      return true;
    // If an old one came out right with something that is otherwise here, it still does as long as it does
    // the same. One that does something else, by whatever reaches it, does that with what is wrong here.
    if (!changes.features.has(one.featureId)) return false;
    const all = madeWith(one.featureId);
    return (
      unknown.some(({ makers }) => meet(all, makers)) ||
      sorted.some(
        ({ family, isKnown }) => !isKnown && !family.has(one.featureId) && meet(all, family),
      )
    );
  };
  for (let isMore = true; isMore;) {
    isMore = false;
    features.forEach((one, index) => {
      // A suppressed feature no longer reads the inputs from its old run.
      if (one.suppressed) return;
      if (!infected.has(one.featureId)) {
        if (!isInDoubt(one, index)) return;
        infected.add(one.featureId);
        isMore = true;
      }
      for (const { family } of sorted)
        if (family.has(one.featureId) || canReach(one, family))
          isMore = lower(unsure, family, index) || isMore;
      for (const { part, makers } of unknown)
        if (makers.has(one.featureId) || canReach(one, makers))
          isMore = lower(doubtful, part.partId, index) || isMore;
    });
  }

  const replaced = new Set<string>();
  const withheld = new Set<string>();
  // Synced id to the missing operation, or an empty name for an undrawn change.
  const incomplete = new Map<string, string>();
  // What someone's feature did is not known here. Once it is gone or another, a part can be back that it took.
  const undone = [...wasLeftOut].filter((id) => changes.features.has(id));
  const isBack = (family: ReadonlySet<string>) =>
    undone.some((id) => {
      const one = features[at.get(id) ?? -1];
      return one === undefined || one.suppressed || mayWorkOn(one, family);
    });
  let missesParts = false;
  let retained = false;
  // Count every occurrence of the original creator, including a fragment
  // with a new primary maker. Keep the full pattern instance in each path.
  const paths = new Map(
    [...then, ...now].map((body) => [
      body,
      [body.createdBy, ...(body.alsoCreatedBy ?? [])]
        .filter(([id]) => id !== undefined && base.work.has(id))
        .map((path) => JSON.stringify(path)),
    ]),
  );
  const membership = new Map<string, BodyMembership>();
  const shown: Array<{
    readonly from: ShapeFile;
    readonly part: CadPart;
    readonly syncedPartId?: string;
  }> = [];
  for (const { family, old, current, gone, made, isKnown } of sorted) {
    // More are here as they were than Onshape had.
    const isLost =
      current.length - made.length >
        old.filter(({ id }) => known.has(id) && !changes.gone.has(id)).length &&
      !unknown.some(({ makers }) => meet(makers, family)) &&
      isBack(family);
    if (isLost) missesParts = true;
    const since = unsure.get(family);
    const cut = soleMissing.get(family);
    // A failed scoped subtraction leaves the already built solid intact. Show
    // that solid only when this is its sole missing operation, the creator
    // succeeded, and nothing else of uncertain origin has worked on it.
    const missingCut =
      cut &&
      since !== undefined &&
      features[since] === cut &&
      isKnown &&
      family.size === 1 &&
      gone.length > 0 &&
      gone.length === made.length &&
      old.every(({ createdBy }) => (at.get(createdBy[0] ?? "") ?? Infinity) < since) &&
      cut.featureType === "extrude" &&
      !cut.namespace &&
      leftOut.has(cut.featureId) &&
      !wasLeftOut.has(cut.featureId) &&
      meet(changes.targets.get(cut.featureId) ?? [], family) &&
      meet(base.work.get(cut.featureId)?.makers ?? [], family) &&
      !features.some(
        (one) =>
          one !== cut &&
          !one.suppressed &&
          (infected.has(one.featureId) || isUnseen(one)) &&
          (family.has(one.featureId) || canReach(one, family)),
      )
        ? cut
        : undefined;
    if (since !== undefined) {
      for (const { id } of old) {
        const twin = known.get(id);
        if (twin === undefined) continue;
        doubtful.set(twin, 0);
        // The changed body disappeared from the rebuilt set. Leaving its
        // original mesh in place would silently undo an earlier size edit.
        if (changes.gone.has(id)) {
          // A split with unmatched siblings cannot establish which synced
          // occurrences to take out. Keep them with a warning instead.
          if (isKnown) {
            if (!missingCut && previouslySynced?.has(twin)) retained = true;
            else replaced.add(twin);
          }
          incomplete.set(twin, "");
        }
      }
      // An unmatched maker cannot identify a replacement. Keep its synced
      // occurrences, but say which of their dimensions are not current.
      if (gone.length && !isKnown)
        for (const { part, makers } of unknown)
          if (doubtful.has(part.partId) && meet(makers, family)) incomplete.set(part.partId, "");
      if (made.length > 0) for (const id of family) withheld.add(id);
      const isTold =
        old.some(({ id }) => known.has(id)) ||
        unknown.some(({ part, makers }) => doubtful.has(part.partId) && meet(makers, family));
      if (made.length > 0 && !isTold) missesParts = true;
      if (!missingCut) continue;
    }
    for (const { id } of gone) replaced.add(known.get(id)!);
    // The one that was made in the same way before gives it its name and color.
    for (const body of made) {
      const part = ours?.header.parts.find(({ partId }) => partId === body.id);
      if (!ours || !part) continue;
      const makers = [...new Set(makersOf(body))];
      const originals = paths.get(body)!;
      const [creator] = originals;
      const alike = (all: ReadonlyArray<Part>) =>
        creator ? all.filter((one) => paths.get(one)!.includes(creator)) : [];
      const [before, after] = [alike(old), alike(current)];
      // A new boss can become the primary maker. A union bringing in
      // another original creator cannot inherit just one of their ids.
      const hasSameMakers = (one: Part) => {
        const ids = paths.get(one)!;
        return ids.length === originals.length && ids.every((id) => originals.includes(id));
      };
      const sameMakers = isKnown && makers.every(sameSource) && before.every(hasSameMakers);
      // Multiple bodies from one operation can exchange places. Require a unique matching
      // profile in both complete sets, and only transfer an occurrence that is going away.
      const matching = (siblings: ReadonlyArray<Part>) =>
        siblings.filter((one) =>
          body.profile && one.profile
            ? one.profile === body.profile
            : siblings.length === 1 && sameMakers,
        );
      const candidates = matching(before);
      const candidate =
        candidates.length === 1 && matching(after).length === 1 ? candidates[0] : undefined;
      const syncedPartId =
        before.length === after.length && candidate && changes.gone.has(candidate.id)
          ? uniqueTwin(candidate)
          : undefined;
      if (missingCut) {
        if (!syncedPartId) continue;
        incomplete.set(syncedPartId, missingCut.name || missingCut.featureId);
      }
      const twin = before.length === after.length ? before[after.indexOf(body)] : undefined;
      const lookId = syncedPartId ?? known.get(twin?.id ?? "");
      const look = theirs.header.parts.find(({ partId }) => partId === lookId);
      const siblings =
        sameMakers &&
        before.length > 1 &&
        before.length === after.length &&
        before.every((one) => !one.profile && changes.gone.has(one.id) && uniqueTwin(one)) &&
        after.every((one) => !one.profile && changes.made.has(one.id) && hasSameMakers(one));
      membership.set(part.partId, {
        makers,
        replaces: syncedPartId
          ? [syncedPartId]
          : siblings
            ? before.map((one) => known.get(one.id)!)
            : [],
        ...(!syncedPartId &&
          (before.length ||
            gone.some((one) => paths.get(one)!.some((id) => originals.includes(id)))) && {
            uncertain: siblings
              ? "The maker has indistinguishable outputs."
              : "The original occurrence could not be verified.",
          }),
      });
      shown.push({
        from: ours,
        ...(syncedPartId !== undefined && { syncedPartId }),
        part: look === undefined ? part : { ...part, name: look.name, color: look.color },
      });
    }
  }

  // A complete set of replacements alone says nothing about a skipped operation
  // or a cutter that can now reach a part we couldn't match at sync.
  const levelOf = (): PartByPart["level"] => {
    if (
      !sizeOnly ||
      !changes.sameOmittedInputs ||
      withheld.size ||
      !shown.length ||
      shown.length !== changes.made.size ||
      shown.length !== changes.gone.size ||
      replaced.size !== shown.length ||
      new Set(shown.map((part) => part.syncedPartId)).size !== shown.length ||
      shown.some((part) => !part.syncedPartId || !replaced.has(part.syncedPartId)) ||
      [...leftOut].some((id) => !at.has(id))
    )
      return;
    if (
      !leftOut.size &&
      !unknown.length &&
      known.size === then.length &&
      !missesParts &&
      !doubtful.size
    )
      return "proven";
    if (!changed.some((one) => one.namespace && leftOut.has(one.featureId))) return;
    for (const one of features) {
      const id = one.featureId;
      if (leftOut.has(id)) continue;
      if (!changes.features.has(id) && !changes.changedInputs.has(id)) continue;
      // A seed alone cannot establish what each copy could reach. Check
      // every repeated target, including misses and unmatched siblings.
      if (changes.repeats.has(id) && (unknown.length || known.size !== then.length)) {
        const targets = changes.repeatTargets.get(id);
        if (
          !targets?.parts.size ||
          [...targets.parts].some((part) => !known.has(part)) ||
          meet(targets.makers, leftOut) ||
          unknown.some(({ makers }) => meet(makers, targets.makers))
        )
          return;
      }
      const uses = changes.uses.get(id);
      if (!uses || meet(uses, leftOut) || meet(madeWith(id), leftOut) || infected.has(id)) return;
      if (!isShaping(one)) continue;
      if (changes.targets.get(id)?.size) {
        const targets = changes.cutTargets.get(id);
        if (!targets || [...targets].some((target) => !known.has(target))) return;
      } else if (sorted.some(({ family, isKnown }) => !isKnown && canReach(one, family))) return;
      if (
        !changes.sameCuts.has(id) &&
        unknown.some(({ makers }) => makers.has(id) || canReach(one, makers))
      )
        return;
    }
    return "probable";
  };
  const level = levelOf();
  const omittedPartIds = [...incomplete.keys()].filter(
    (id) => replaced.has(id) && !incomplete.get(id),
  );
  const kept = theirs.header.parts.filter(({ partId }) => !replaced.has(partId));
  const unchanged = !shown.length && !replaced.size;
  return {
    incomplete,
    unchanged,
    ...(level && { level }),
    // Even if every mesh was retained, an independent deletion still needs a file to trim.
    file:
      changesOnly && unchanged && !retained
        ? null
        : joinParts([...kept.map((part) => ({ from: theirs, part })), ...shown]),
    doubtful: theirs.header.parts.flatMap(({ partId, name }) => {
      if (!doubtful.has(partId)) return [];
      const current = shown.find((p) => p.syncedPartId === partId);
      return [{ partId: current?.part.partId ?? partId, name }];
    }),
    made: shown.map(({ part: { partId, name }, syncedPartId }) => ({
      partId,
      name,
      ...(syncedPartId !== undefined && { syncedPartId }),
    })),
    ...(membership.size && { membership: Object.fromEntries(membership) }),
    ...(splits.length && { splits }),
    ...(omittedPartIds.length && { omittedPartIds }),
    missesParts: missesParts || omittedPartIds.length > 0,
    withheld,
  };
};
