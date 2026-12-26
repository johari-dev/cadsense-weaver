import { edgePoints } from "../builtins/faceEdit.ts";
import type { Entity, GeometryState } from "../geometry/Model.ts";
import { surfaceKind, xyz, type Oc } from "../geometry/occt.ts";
import { readSavedPick, SavedPickError, type SavedValue } from "../geometry/SavedPick.ts";
import { formatValue, type FsValue } from "../runtime/Value.ts";
import type { FeatureListJson, SketchReferences } from "./FeatureList.ts";
import type { Rebuild } from "./PartStudio.ts";

/** A rebuild that left out what it couldn't build, with what it was given. */
export interface Rebuilt {
  readonly list: FeatureListJson;
  readonly references?: SketchReferences;
  readonly rebuild: Rebuild;
}

export interface Changes {
  /**
   * The features that did something else than before, by id: new and edited ones, those that found or
   * left other geometry or variables, and those left out that may have.
   */
  readonly features: ReadonlySet<string>;
  /** The solids and surfaces there were before that are no longer there as they were. */
  readonly gone: ReadonlySet<string>;
  /** Those there are now that weren't there as they are. */
  readonly made: ReadonlySet<string>;
  /** Which features each one refers to, by id, as they are now. Null for one that may use anything. */
  readonly uses: ReadonlyMap<string, ReadonlySet<string> | null>;
}

type FeatureJson = FeatureListJson["features"][number];

const rounded = (values: readonly number[]) =>
  values.map((value) => (Math.round(value * 1e9) / 1e9 || 0).toString()).join(",");

/** Tells entities by where they are. Two alike are told to be the same, wherever they came from. */
const makePrints = (oc: Oc) => {
  const known = new WeakMap<Entity, string>();
  const printed = ({ type, shape }: Entity): string => {
    switch (type) {
      case "VERTEX":
        return rounded(xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(shape))));
      case "EDGE":
        return edgePoints(oc, shape).map(rounded).toSorted().join(";");
      case "FACE": {
        // Its edges say the rest. A round face can bulge between the same ones.
        const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(shape), true);
        const middle = surface.Value(
          (surface.FirstUParameter() + surface.LastUParameter()) / 2,
          (surface.FirstVParameter() + surface.LastVParameter()) / 2,
        );
        const kind = surfaceKind(surface);
        return kind === "Plane" ? kind : `${kind} ${rounded(xyz(middle))}`;
      }
      default:
        return "";
    }
  };
  return (entity: Entity) => {
    const print = known.get(entity) ?? `${entity.type} ${printed(entity)}`;
    known.set(entity, print);
    return print;
  };
};

/**
 * What came out otherwise in `after` than in `before`, two rebuilds of one part by the same studio or by two.
 * It's told by what each feature did, not by what it could depend on: one that uses a sketch of which only
 * another line moved did the same again. Of a feature that was left out, only what it refers to is known,
 * so it counts as changed when any of that is, or when it can't be read what it refers to.
 */
export function changesBetween(before: Rebuilt, after: Rebuilt): Changes {
  const { oc } = after.rebuild;
  const features = new Set<string>();
  if (oc === null) throw new Error("Comparing two rebuilds needs geometry.");
  const print = makePrints(oc);
  const [was, is] = [read(before), read(after)];
  const start = after.rebuild.models[0]!.geometry.entities;
  const ids = new Set([
    ...was.at.keys(),
    ...is.at.keys(),
    ...[...start.values()].flatMap(({ createdBy: [id] }) => id ?? []),
  ]);
  const uses = new Map(is.features.map((one) => [one.featureId, usedBy(one, is.text(one), ids)]));

  is.features.forEach((feature, index) => {
    const id = feature.featureId;
    const earlier = was.at.get(id);
    if (earlier === undefined) return features.add(id);
    const old = was.features[earlier]!;
    const [text, oldText] = [is.text(feature), was.text(old)];
    if (text !== oldText) return features.add(id);
    const [run, oldRun] = [after.rebuild.features[index]!, before.rebuild.features[earlier]!];
    if (after.rebuild.models[index + 1] === before.rebuild.models[earlier + 1]) return;
    const isOut = is.leftOut.has(id);
    if (isOut !== was.leftOut.has(id) || run.status !== oldRun.status) return features.add(id);
    if (!isOut) {
      const same = did(after.rebuild, index, print) === did(before.rebuild, earlier, print);
      return same ? undefined : features.add(id);
    }
    const own = uses.get(id)!;
    const isShaken = is.features.slice(0, index).some(({ featureId: other }) => {
      if (!features.has(other)) return false;
      if (own === null || own.has(other)) return true;
      // One left out before it may have changed the same parts.
      const others = is.leftOut.has(other) ? uses.get(other) : new Set<string>();
      return others === null || [...others!].some((one) => own.has(one));
    });
    const found = ({ rebuild }: Rebuilt, at: number) =>
      foundBy(rebuild.models[at]!, own, text, print);
    if (isShaken || found(after, index) !== found(before, earlier)) features.add(id);
  });
  for (const [id] of was.at) if (!is.at.has(id)) features.add(id);

  const [then, now] = [bodiesIn(before.rebuild, print), bodiesIn(after.rebuild, print)];
  const without = (from: typeof then, others: typeof then) => {
    const left = Map.groupBy(others.values(), (one) => one);
    return new Set(
      [...from].flatMap(([id, one]) => (left.get(one)?.pop() === undefined ? [id] : [])),
    );
  };
  return { features, gone: without(then, now), made: without(now, then), uses };
}

/** The list as the rebuild went through it: without what's suppressed. */
const read = ({ list, references, rebuild }: Rebuilt) => {
  const byId = new Map(list.features.map((feature) => [feature.featureId, feature]));
  const features = rebuild.features.map(({ featureId }) => byId.get(featureId)!);
  const of = Map.groupBy(references ?? [], ([key]) => key.split("/")[0]);
  return {
    features,
    at: new Map(features.map(({ featureId }, index) => [featureId, index])),
    leftOut: new Set(rebuild.leftOut),
    /** Its inputs, and what its sketch refers to. */
    text: ({ name: _, ...feature }: FeatureJson) =>
      JSON.stringify([feature, of.get(feature.featureId) ?? []]),
  };
};

/** The first part of each id in a saved pick, which is a feature's. */
const idsIn = (pick: SavedValue): string[] => {
  if (typeof pick !== "object") return [];
  switch (pick.kind) {
    case "parts":
      return pick.parts.slice(0, 1);
    case "array":
      return pick.items.flatMap(idsIn);
    case "map":
      return [...pick.entries.values()].flatMap(idsIn);
    case "tagged":
      return idsIn(pick.value);
  }
};

/**
 * Which of `ids` a feature's inputs refer to. Null when it could be anything: it refers to nothing by name
 * or takes all there is, or a pick of it can't be read.
 */
const usedBy = (
  { featureId, featureType, parameters }: FeatureJson,
  text: string,
  ids: ReadonlySet<string>,
): ReadonlySet<string> | null => {
  const valueOf = (id: string) => parameters.find((one) => one.parameterId === id)?.value;
  // It works on all parts there are. One that makes a part of its own has that input, too, and no use for it.
  if (valueOf("defaultScope") === true && valueOf("operationType") !== "NEW") return null;
  const words = new Set(text.match(/\w+/g));
  // An id can have other signs in it, too.
  const used = new Set(
    [...ids].filter((id) => (/\W/.test(id) ? text.includes(id) : words.has(id))),
  );
  // The text is JSON, and the pick a string in a string of it.
  for (const [, packed] of text.matchAll(/qCompressed\([\d.]+,\s*\\"(.*?)\\"/g)) {
    try {
      for (const id of idsIn(readSavedPick(JSON.parse(`"${JSON.parse(`"${packed}"`)}"`)))) {
        // An import's own picks are in the document that it's from.
        if (ids.has(id)) used.add(id);
        else if (featureType !== "importDerived") return null;
      }
    } catch (error) {
      if (error instanceof SavedPickError || error instanceof SyntaxError) return null;
      throw error;
    }
  }
  used.delete(featureId);
  // An import brings parts of another document, and uses nothing here that it doesn't name.
  return used.size > 0 || featureType === "importDerived" ? used : null;
};

const variablesOf = (model: Rebuild["models"][number]) =>
  new Map(
    [...model.variables().entries()].map(([name, value]) => [
      formatValue(name as FsValue).replaceAll('"', ""),
      formatValue(value as FsValue),
    ]),
  );

type Print = (entity: Entity) => string;
const lines = (texts: Iterable<string>) => [...texts].toSorted().join("\n");

/** What feature `index` made or changed. */
const did = ({ models }: Rebuild, index: number, print: Print) => {
  const [before, after] = [models[index]!, models[index + 1]!];
  const [had, has] = [variablesOf(before), variablesOf(after)];
  const old = before.geometry.entities;
  const now = after.geometry.entities;
  return lines([
    ...[...has].flatMap(([name, value]) => (had.get(name) === value ? [] : [`${name}=${value}`])),
    ...[...now.values()].flatMap((one) => (old.get(one.id) === one ? [] : [`+${print(one)}`])),
    ...[...old.values()].flatMap((one) => (now.has(one.id) ? [] : [`-${print(one)}`])),
  ]);
};

/** The bodies that `uses` made something of, or all, and the variables `text` reads, as a feature found them. */
const foundBy = (
  model: Rebuild["models"][number],
  uses: ReadonlySet<string> | null,
  text: string,
  print: Print,
) => {
  const { entities } = model.geometry;
  const used = new Set<string>();
  for (const { body, createdBy, alsoCreatedBy = [] } of entities.values())
    if ([createdBy, ...alsoCreatedBy].some(([id]) => id !== undefined && uses?.has(id)))
      used.add(body);
  return lines([
    ...[...variablesOf(model)].flatMap(([name, value]) =>
      uses === null || new RegExp(`#${name}(?!\\w)`).test(text) ? [`${name}=${value}`] : [],
    ),
    ...[...entities.values()].flatMap((one) =>
      uses === null || used.has(one.body) ? [print(one)] : [],
    ),
  ]);
};

/** Whether it's a solid or a surface, and no sketch or plane. */
export const isPart = ({ type, bodyType, construction, sketch }: Entity) =>
  type === "BODY" &&
  (bodyType === "SOLID" || bodyType === "SHEET") &&
  !construction &&
  sketch === null;

/** Each solid and surface there is at the end, by its id. */
const bodiesIn = ({ geometry }: Rebuild, print: Print) => {
  const parts = Map.groupBy((geometry as GeometryState).entities.values(), ({ body }) => body);
  return new Map(
    [...parts].flatMap(([id, own]) => {
      const body = own.find((one) => one.id === id);
      return body && isPart(body) ? [[id, lines([body.bodyType, ...own.map(print)])] as const] : [];
    }),
  );
};
