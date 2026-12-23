import type { CadDraft, OnshapeFeature } from "@t3tools/contracts";

import type { CadCrossing, CadEditViewer, CadFeatureBox, CadHintVolume, Vec3 } from "./cadEditing";
import {
  dependentsOf,
  type FeatureSize,
  inputsOf,
  repeatedFeatureIds,
  setSize,
  sizesOf,
  typedExpression,
} from "./cadFeatures";
import { evaluateSize } from "./evaluateSize";
import type { FeatureTool } from "./featureTools";
import { cross, dot, pointAtSpot } from "./newFeatures";

/** What the model on screen has to answer. It must be the synced one. */
export type HintModel = Pick<CadEditViewer, "boundsOf" | "crossings" | "outlineOf">;

/** A closed outline on a flat plane, in meters. */
type Outline = ReadonlyArray<readonly [x: number, y: number]>;

/** Whether a spot is inside an area, given its outer outline and the holes in it in any order. */
const isInside = ([x, y]: readonly [number, number], outlines: ReadonlyArray<Outline>): boolean => {
  let crossed = 0;
  for (const outline of outlines) {
    for (const [index, [x1, y1]] of outline.entries()) {
      const [x2, y2] = outline[(index + 1) % outline.length]!;
      if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) crossed += 1;
    }
  }
  return crossed % 2 === 1;
};

/** A volume to draw, or why there is none. Null means there is nothing to say yet. */
export type SizeHint =
  | {
      readonly volumes: ReadonlyArray<CadHintVolume>;
      readonly effect: CadHintVolume["effect"];
      /** A new hole that comes out on the other side. */
      readonly isThrough: boolean;
    }
  | { readonly none: "fillet" | "chamfer" | "unsure" };
const UNSURE: SizeHint = { none: "unsure" };

/** Flat walls and typed sizes agree to far better than this, in meters. */
const EXACT = 2e-5;
/** Rays start this far outside the model, which has no part near as large. */
const OUTSIDE = 10;

const move = (point: Vec3, along: Vec3, by: number): Vec3 => [
  point[0] + along[0] * by,
  point[1] + along[1] * by,
  point[2] + along[2] * by,
];

/** `9 mm` is `9 m` for one key, and nobody means a change that large. */
const isPassing = (meters: number, was = 0) => meters > 1 && meters > was * 20;

/** Any two directions across `normal`, at right angles. */
const axesAcross = (normal: Vec3) => {
  const wide = cross(Math.abs(normal[2]) > 0.5 ? [1, 0, 0] : [0, 0, 1], normal);
  const x = move([0, 0, 0], wide, 1 / Math.hypot(...wide));
  return { x, y: cross(normal, x) };
};

/** An outline that moves along a direction, from one distance to another. */
interface Sweep {
  readonly loops: ReadonlyArray<ReadonlyArray<Vec3>>;
  readonly toward: Vec3;
  readonly from: number;
  readonly to: number;
  readonly effect: CadHintVolume["effect"];
  /** The part's surface has to be exactly where the sweep starts. */
  readonly startsOnSurface?: boolean;
  /** Nothing of the part may be in line with it before its start or after its end. */
  readonly isAll?: boolean;
  /** A drill's old tip already took this much more in the middle. */
  readonly oldTip?: number;
  /** A drill's new tip goes this much deeper, and must not come out. */
  readonly newTip?: number;
}

/** Spots all over the inside of an outline: close to its edges, and in between. */
const spotsIn = (loops: ReadonlyArray<ReadonlyArray<Vec3>>, normal: Vec3): ReadonlyArray<Vec3> => {
  const [origin] = loops[0]!;
  const { x, y } = axesAcross(normal);
  const flat: ReadonlyArray<Outline> = loops.map((loop) =>
    loop.map((point) => [dot(point, x) - dot(origin!, x), dot(point, y) - dot(origin!, y)]),
  );
  const range = (axis: 0 | 1) => {
    const values = flat[0]!.map((point) => point[axis]);
    return [Math.min(...values), Math.max(...values)] as const;
  };
  const [[left, right], [bottom, top]] = [range(0), range(1)];
  const size = Math.min(right - left, top - bottom);

  const nearEdges = flat.flatMap((loop) => {
    const step = Math.max(1, Math.floor(loop.length / 12));
    return loop.flatMap((start, index) => {
      if (index % step !== 0) return [];
      const end = loop[(index + 1) % loop.length]!;
      const [dx, dy] = [end[0] - start[0], end[1] - start[1]];
      const long = Math.hypot(dx, dy);
      const middle = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2] as const;
      // Clear of the flat facets that stand in for a round wall, or as far as a thin ring allows.
      for (const inset of [0.02, 0.005, 0.001]) {
        for (const turn of [1, -1]) {
          const by = (turn * inset * size) / long;
          const spot = [middle[0] - dy * by, middle[1] + dx * by] as const;
          if (isInside(spot, flat)) return [spot];
        }
      }
      return [];
    });
  });
  const between = [1, 2, 3, 4, 5].flatMap((column) =>
    [1, 2, 3, 4, 5].map(
      (row) => [left + ((right - left) * column) / 6, bottom + ((top - bottom) * row) / 6] as const,
    ),
  );
  return [...nearEdges, ...between.filter((spot) => isInside(spot, flat))].map(([across, up]) =>
    move(move(origin!, x, across), y, up),
  );
};

/** The stretches of a ray that are inside the part, or null if its surface does not close. */
const stretchesOf = (crossings: ReadonlyArray<CadCrossing>) => {
  const stretches: Array<readonly [number, number]> = [];
  for (let index = 0; index < crossings.length; index += 2) {
    const [into, out] = [crossings[index]!, crossings[index + 1]];
    if (!into.enters || out === undefined || out.enters) return null;
    stretches.push([into.at - OUTSIDE, out.at - OUTSIDE]);
  }
  return stretches;
};

/**
 * Asks the part whether the whole sweep really cuts or adds. Red has to be solid now, green has to be
 * empty, and every spot has to agree, or there is no telling what the sweep does.
 */
const confirm = async (
  sweep: Sweep,
  partId: string,
  model: HintModel,
): Promise<ReadonlyArray<CadHintVolume> | null> => {
  const { loops, toward, from, to, effect, startsOnSurface = false, isAll = false } = sweep;
  const { oldTip = 0, newTip = 0 } = sweep;
  const spots = spotsIn(loops, toward);
  if (spots.length < 8) return null;
  const answers = await model.crossings(
    partId,
    spots.map((spot) => ({ from: move(spot, toward, -OUTSIDE), toward })),
  );
  if (answers === null) return null;
  const all = answers.map(stretchesOf);
  const volume = (start: number, end: number): CadHintVolume => ({
    effect,
    loops: loops.map((loop) => loop.map((point) => move(point, toward, start))),
    along: move([0, 0, 0], toward, end - start),
  });

  if (effect === "add") {
    const isEmpty = all.every((stretches) =>
      stretches?.every(([start, end]) => end < from + EXACT || start > to - EXACT),
    );
    return isEmpty ? [volume(from, to)] : null;
  }
  const cuts = all.map((stretches) => {
    const inReach = stretches?.filter(([start, end]) => end > from + EXACT && start < to - EXACT);
    if (startsOnSurface && Math.abs((inReach?.[0]?.[0] ?? Infinity) - from) > EXACT) return null;
    if (isAll && stretches?.some(([start, end]) => start < from - EXACT || end > to + EXACT)) {
      return null;
    }
    // Where the tip would come out, the hole is open and not as deep as it looks.
    if (inReach?.some(([, end]) => end > to + EXACT && end < to + newTip + EXACT)) return null;
    return inReach?.map(([start, end], index) => {
      const begin = Math.max(start, from);
      const isTip = index === 0 && begin > from && begin < from + oldTip + EXACT;
      return [isTip ? from : begin, Math.min(end, to)] as const;
    });
  });
  const [first] = cuts;
  if (!first || first.length === 0) return null;
  const agrees = cuts.every(
    (stretches) =>
      stretches?.length === first.length &&
      stretches.every((stretch, index) =>
        stretch.every((value, end) => Math.abs(value - first[index]![end]!) < EXACT),
      ),
  );
  return agrees ? first.map(([start, end]) => volume(start, end)) : null;
};

const CIRCLE_POINTS = 64;
const circle = (center: Vec3, normal: Vec3, radius: number): ReadonlyArray<Vec3> => {
  const { x, y } = axesAcross(normal);
  return Array.from({ length: CIRCLE_POINTS }, (_, index) => {
    const turn = (index / CIRCLE_POINTS) * 2 * Math.PI;
    return move(move(center, x, Math.cos(turn) * radius), y, Math.sin(turn) * radius);
  });
};

type Features = CadDraft["workingFeatures"];
type Draft = Pick<CadDraft, "baseFeatures" | "workingFeatures" | "variableTables">;

const isSame = (a: OnshapeFeature, b: OnshapeFeature) => JSON.stringify(a) === JSON.stringify(b);

/** What other pending changes do to the shape that is not on screen yet. */
interface Pending {
  /** Features that changed, or are built on one that did, or may be. */
  readonly affected: ReadonlySet<string>;
  /** A new feature that could reshape what is there. */
  readonly isReshaped: boolean;
}

const pendingIn = async (
  draft: Draft,
  except: string | null,
  /** New features that cannot get in the way. */
  harmless: ReadonlyArray<string>,
): Promise<Pending> => {
  const working = new Map(draft.workingFeatures.map((each) => [each.featureId, each]));
  const changed = draft.baseFeatures.filter((each) => {
    const now = working.get(each.featureId);
    return each.featureId !== except && (now === undefined || !isSame(each, now));
  });
  const affected = await Promise.all(
    changed.map(async ({ featureId }) => {
      const { dependents, unreadable } = await dependentsOf(draft.baseFeatures, featureId);
      return [featureId, ...[...dependents, ...unreadable].map((each) => each.featureId)];
    }),
  );
  // One that was suppressed has no faces to be found by, so it counts as new.
  const shown = draft.baseFeatures.filter((each) => each.suppressed !== true);
  const synced = new Set(shown.map((each) => each.featureId));
  return {
    affected: new Set(affected.flat()),
    isReshaped: draft.workingFeatures.some(
      (each) =>
        each.suppressed !== true &&
        !synced.has(each.featureId) &&
        !harmless.includes(each.featureType),
    ),
  };
};

/** Later features whose changes to the part show in their own faces. */
const LOCAL = new Set([
  "newSketch",
  "assignVariable",
  "cPlane",
  "extrude",
  "revolve",
  "hole",
  "fillet",
  "chamfer",
]);

/** Whether a later feature copies, moves or reshapes more than one volume can show. */
const isCopied = async (features: Features, feature: OnshapeFeature) => {
  const later = features
    .slice(features.indexOf(feature) + 1)
    .filter(({ suppressed }) => suppressed !== true);
  // Patterns and mirrors copy whole parts unless they say that they copy features.
  const isKnown = later.every(
    (each) =>
      LOCAL.has(each.featureType) ||
      (/pattern$|^mirror$/i.test(each.featureType) &&
        inputsOf(each).get("patternType") === "FEATURE"),
  );
  if (!isKnown) return true;
  const { dependents, unreadable } = await dependentsOf(features, feature.featureId);
  return [...dependents, ...unreadable].some(
    (each) => each.suppressed !== true && !LOCAL.has(each.featureType),
  );
};

interface Changed {
  readonly before: OnshapeFeature;
  readonly size: FeatureSize;
  /** What the size was and will be, in meters. */
  readonly was: number;
  readonly willBe: number;
  readonly valueOf: (key: string) => number | null;
}

/** The one size that differs from the model on screen. Null when more than that does. */
const changeOf = (draft: Draft, before: OnshapeFeature, after: OnshapeFeature): Changed | null => {
  const old = new Map(sizesOf(before).sizes.map((size) => [size.key, size]));
  const differing = sizesOf(after).sizes.filter(
    ({ key, expression }) => old.get(key)?.expression !== expression,
  );
  const [size] = differing;
  if (size === undefined || differing.length > 1) return null;
  const from = old.get(size.key);
  if (from === undefined || !isSame(setSize(after, size.key, from.expression), before)) return null;
  const synced = { ...draft, workingFeatures: draft.baseFeatures };
  const indexIn = (features: Features) =>
    features.findIndex(({ featureId }) => featureId === before.featureId);
  const evaluated = (expression: string, source: Draft) =>
    evaluateSize(expression, source, indexIn(source.workingFeatures), "length");
  const [was, willBe] = [evaluated(from.expression, synced), evaluated(size.expression, draft)];
  if (was === null || willBe === null || was <= 0 || willBe <= 0) return null;
  return {
    before,
    size,
    was,
    willBe,
    valueOf: (key) => {
      const expression = old.get(key)?.expression;
      return expression === undefined ? null : evaluated(expression, synced);
    },
  };
};

const AXES: ReadonlyArray<Vec3> = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

/** How much deeper than its depth a drill of this radius goes. Null for an angle of the user's own. */
const tipOf = (hole: OnshapeFeature, radius: number): number | null => {
  const style = inputsOf(hole).get("tipAngleStyle") ?? "DEGREE118";
  if (style === "FLAT") return 0;
  const angle = style === "DEGREE118" ? 118 : style === "DEGREE135" ? 135 : null;
  return angle && radius / Math.tan(((angle / 2) * Math.PI) / 180);
};

type Box = Pick<CadFeatureBox, "min" | "max">;

/** A round hole that is already there. Its own faces say where it is, so no pick has to be read. */
const holeSweep = async (
  { before, size, was, willBe, valueOf }: Changed,
  partId: string,
  model: HintModel,
): Promise<Sweep | null> => {
  const inputs = inputsOf(before);
  const isV2 = inputs.get("isV2") === true;
  const end = inputs.get(isV2 ? "endStyleV2" : "endStyle");
  // Nothing with a head, and nothing that ends where something else does.
  if (inputs.get(isV2 ? "styleV2" : "style") !== "SIMPLE") return null;
  if (end !== "THROUGH" && end !== "BLIND") return null;
  const isDiameter = size.label === "diameter";
  if (!isDiameter && size.label !== "depth") return null;
  const keyOf = (label: string) =>
    sizesOf(before).sizes.find((each) => each.label === label)?.key ?? "";
  const diameter = isDiameter ? was : valueOf(keyOf("diameter"));
  const box = await model.boundsOf(before.featureId);
  if (diameter === null || box === null) return null;

  const wide = AXES.map((_, axis) => box.max[axis]! - box.min[axis]!);
  // Facets make a round wall up to this much narrower.
  const isRound = (width: number) => width > diameter * 0.97 && width < diameter + EXACT;
  const along = wide.flatMap((_, axis) =>
    wide.every((width, other) => other === axis || isRound(width)) ? [axis] : [],
  );
  if (along.length !== 1) return null;
  const axis = along[0]!;
  const long = wide[axis]!;
  const endAt = (value: number) =>
    AXES.map((_, index) =>
      index === axis ? value : (box.min[index]! + box.max[index]!) / 2,
    ) as unknown as Vec3;
  const effect = "cut";
  const loopsAt = (start: Vec3, inward: Vec3) => [
    circle(start, inward, (isDiameter ? willBe : diameter) / 2),
    ...(isDiameter ? [circle(start, inward, was / 2)] : []),
  ];
  const toward = AXES[axis]!;
  const start = endAt(box.min[axis]!);
  if (end === "THROUGH") {
    return { loops: loopsAt(start, toward), toward, from: 0, to: long, effect, isAll: true };
  }

  // The wall right around the hole shows at which end it is open.
  const wall = await confirm(
    {
      loops: [circle(start, toward, (diameter / 2) * 1.02), circle(start, toward, diameter / 2)],
      toward,
      from: -OUTSIDE / 2,
      to: OUTSIDE / 2,
      effect: "cut",
    },
    partId,
    model,
  );
  const [only] = wall ?? [];
  if (only === undefined || wall!.length !== 1) return null;
  const heightOf = (point: Vec3) => dot(point, toward) - box.min[axis]!;
  const from = heightOf(only.loops[0]![0]!);
  const to = from + dot(only.along, toward);
  const [opensLow, opensHigh] = [Math.abs(from) < EXACT, Math.abs(to - long) < EXACT];
  const depth = isDiameter ? valueOf(keyOf("depth")) : was;
  const oldTip = tipOf(before, diameter / 2);
  const newTip = tipOf(before, (isDiameter ? willBe : diameter) / 2);
  if (depth === null || oldTip === null || newTip === null || opensLow === opensHigh) return null;
  // Depth counts from the sketch. Only when the tip ends where it must is that the surface.
  if (Math.abs(long - depth - oldTip) > EXACT) return null;
  const inward: Vec3 = opensLow ? toward : move([0, 0, 0], toward, -1);
  const loops = loopsAt(endAt(opensLow ? box.min[axis]! : box.max[axis]!), inward);
  const shared = { loops, toward: inward, effect, newTip } as const;
  return isDiameter
    ? { ...shared, from: 0, to: depth, startsOnSurface: true }
    : { ...shared, from: was, to: willBe, oldTip };
};

/** The space of a sweep, with the tip of its drill. */
const boxOf = ({ loops, toward, from, to, newTip = 0 }: Sweep): Box => {
  const points = loops[0]!.flatMap((point) => [
    move(point, toward, from),
    move(point, toward, to + newTip),
  ]);
  const side = (pick: (...values: ReadonlyArray<number>) => number) =>
    AXES.map((_, axis) => pick(...points.map((point) => point[axis]!))) as unknown as Vec3;
  return { min: side(Math.min), max: side(Math.max) };
};
const meet = (a: Box, b: Box) =>
  AXES.every(
    (_, axis) => a.min[axis]! < b.max[axis]! + EXACT && a.max[axis]! > b.min[axis]! - EXACT,
  );

/** Whether a feature can put material where there was none. */
const addsMaterial = (feature: OnshapeFeature) =>
  ["extrude", "revolve"].includes(feature.featureType) &&
  inputsOf(feature).get("operationType") !== "REMOVE";

/**
 * Whether nothing else shares the space of the sweep that rays through today's shape cannot tell apart:
 * other pending changes, other parts, and what was built after the hole.
 */
const isAlone = async (
  sweep: Sweep,
  /** Null for a new feature, which comes after all others and is told which part it is for. */
  hole: OnshapeFeature | null,
  partId: string,
  { affected }: Pending,
  features: Features,
  model: HintModel,
): Promise<boolean> => {
  const box = boxOf(sweep);
  const own = hole === null ? Infinity : features.indexOf(hole);
  // In build order, so that a copy of a copy counts too.
  const adding = new Set<string>();
  for (const each of features) {
    const isCopy = repeatedFeatureIds(each).some((id) => adding.has(id));
    if (isCopy || addsMaterial(each)) adding.add(each.featureId);
  }
  for (const [index, { featureId }] of features.entries()) {
    const isAffected = affected.has(featureId);
    if (index === own || (hole === null && !isAffected)) continue;
    // One at a time: the viewer looks through every face for each, and clicks have to get in between.
    const bounds = await model.boundsOf(featureId);
    if (bounds === null || !meet(box, bounds)) continue;
    // The hole was there first, so it never cuts into what came later.
    const isLaterMaterial = index > own && adding.has(featureId);
    if (isAffected || isLaterMaterial || bounds.partIds.some((id) => id !== partId)) return false;
  }
  return true;
};

const hintOf = async (
  sweep: Sweep | null,
  hole: OnshapeFeature | null,
  partId: string,
  pending: Pending,
  draft: Draft,
  model: HintModel,
): Promise<SizeHint> => {
  if (!sweep || !(await isAlone(sweep, hole, partId, pending, draft.baseFeatures, model))) {
    return UNSURE;
  }
  const volumes = await confirm(sweep, partId, model);
  return volumes === null
    ? UNSURE
    : { volumes, effect: sweep.effect, isThrough: sweep.to === OUTSIDE };
};

const withoutHint = (featureType: string): SizeHint =>
  featureType === "fillet" || featureType === "chamfer" ? { none: featureType } : UNSURE;

/** What the size typed into a feature changes on the model. Null while it changes nothing. */
export const hintForFeature = async (input: {
  /** With what is typed already in its working features. */
  readonly draft: Draft;
  readonly featureId: string;
  readonly model: HintModel;
}): Promise<SizeHint | null> => {
  const { draft, featureId, model } = input;
  const findIn = (features: Features) => features.find((each) => each.featureId === featureId);
  const [before, after] = [findIn(draft.baseFeatures), findIn(draft.workingFeatures)];
  if (before === undefined || after === undefined || isSame(before, after)) return null;
  const { featureType } = after;
  if (featureType !== "hole") return withoutHint(featureType);
  const changed = changeOf(draft, before, after);
  if (changed === null || after.suppressed === true) return UNSURE;
  const { was, willBe } = changed;
  if (Math.abs(was - willBe) < EXACT || isPassing(willBe, was)) return null;
  // Going back needs what was there before, and the model cannot tell.
  if (willBe < was || (await isCopied(draft.baseFeatures, before))) return UNSURE;
  const pending = await pendingIn(draft, featureId, ["newSketch", "assignVariable"]);
  if (pending.isReshaped || pending.affected.has(featureId)) return UNSURE;
  // Of several parts it is on, the hint could show only one.
  const partIds = (await model.boundsOf(featureId))?.partIds ?? [];
  const [partId] = partIds;
  if (partId === undefined || partIds.length > 1) return UNSURE;
  const sweep = await holeSweep(changed, partId, model);
  return hintOf(sweep, before, partId, pending, draft, model);
};

/** What the feature being added does. Null until its inputs are there. */
export const hintForTool = async (input: {
  readonly draft: Draft;
  readonly tool: FeatureTool;
  readonly model: HintModel;
}): Promise<SizeHint | null> => {
  const { draft, tool, model } = input;
  if (tool.kind === "fillet" || tool.kind === "chamfer") {
    return tool.picks.length === 0 ? null : { none: tool.kind };
  }
  const { pick } = tool;
  if (!pick?.normal) return null;
  const metersOf = (text: string) => {
    const read = typedExpression(text, {
      key: "",
      label: "length",
      parameterId: "",
      expression: "",
    });
    if ("problem" in read) return { isMissing: true } as const;
    const value = evaluateSize(read.expression, draft, draft.workingFeatures.length, "length");
    return { isMissing: false, value: value !== null && value > 0 ? value : null } as const;
  };
  const size = metersOf(tool.size);
  const isThrough = tool.kind === "hole" && tool.through;
  const depth = tool.kind === "extrude" ? size : isThrough ? null : metersOf(tool.depth);
  if (size.isMissing || depth?.isMissing) return null;
  if (tool.kind === "hole" && (tool.spot === null || Object.keys(tool.unread).length > 0)) {
    return null;
  }
  if (size.value === null || depth?.value === null) return UNSURE;
  if (isPassing(size.value) || isPassing(depth?.value ?? 0)) return null;
  // Several new holes in a row stay apart. A pushed face could hold one of them.
  const pending = await pendingIn(draft, null, [
    "newSketch",
    "assignVariable",
    ...(tool.kind === "hole" ? ["hole"] : []),
  ]);
  const makers = pick.featureIds ?? [];
  const isMoved =
    makers.length === 0
      ? pending.affected.size > 0
      : makers.some((maker) => pending.affected.has(maker));
  if (pending.isReshaped || isMoved) return UNSURE;

  const { normal, partId } = pick;
  const inward = move([0, 0, 0], normal, -1);
  if (tool.kind === "hole") {
    const center = pointAtSpot(pick.point, normal, tool.spot!);
    const sweep: Sweep = {
      loops: [circle(center, inward, size.value / 2)],
      toward: inward,
      from: 0,
      to: depth?.value ?? OUTSIDE,
      effect: "cut",
      startsOnSurface: true,
      // The holes made here have a tip of 118 degrees.
      newTip: isThrough ? 0 : size.value / 2 / Math.tan((59 * Math.PI) / 180),
    };
    return hintOf(sweep, null, partId, pending, draft, model);
  }
  const loops = await model.outlineOf(pick.id);
  if (loops === null) return UNSURE;
  const isCut = tool.operation === "REMOVE";
  const sweep: Sweep = {
    loops,
    toward: isCut ? inward : normal,
    from: 0,
    to: size.value,
    effect: isCut ? "cut" : "add",
    startsOnSurface: isCut,
  };
  return hintOf(sweep, null, partId, pending, draft, model);
};
