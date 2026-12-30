import type { CadPart, OnshapeFeature } from "@t3tools/contracts";
import type { Changes } from "@t3tools/featurescript";
import { VARIABLE_REFERENCE } from "@t3tools/shared/cadVariables";
import type * as Schema from "effect/Schema";

import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { sameJson } from "../mirror/featureList.ts";
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import type { DraftToBuild, Original } from "./buildDraft.ts";
import { evaluate, table } from "./estimateBodies.ts";
import type { PartByPart } from "./partByPart.ts";
import { plateMesh } from "./plateMesh.ts";

const list = (v: Schema.Json | undefined): ReadonlyArray<Readonly<Record<string, Schema.Json>>> =>
  Array.isArray(v) ? v.filter(isJsonObject) : [];
const param = (f: OnshapeFeature, key: string) =>
  list(f.parameters).find((p) => p.parameterId === key);
const value = (f: OnshapeFeature, key: string) => param(f, key)?.value;
const quantity = (f: OnshapeFeature, key: string, values: ReadonlyMap<string, number>) => {
  const text = param(f, key)?.expression;
  return typeof text === "string" ? evaluate(text, values) : NaN;
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const only = <T>(items: readonly T[]) => (items.length === 1 ? items[0] : undefined);
const circles = (f: OnshapeFeature) =>
  list(f.entities).flatMap((e) =>
    !e.isConstruction &&
    isJsonObject(e.geometry) &&
    e.geometry.btType === "BTCurveGeometryCircle-115"
      ? [{ geometry: e.geometry, center: e.entityId + ".center" }]
      : [],
  );

// Stock thickness and bore diameters don't locate a pad. Follow only the
// dimensions that place off-centre circles back to their table rows.
function centers(sketch: OnshapeFeature, variables: DraftToBuild["variables"]) {
  const points = new Set(
    circles(sketch)
      .filter(({ geometry: g }) => g.xCenter !== 0 || g.yCenter !== 0)
      .map((g) => g.center),
  );
  const names = new Set<string>();
  const read = (text: string) => {
    for (const [, name] of text.matchAll(VARIABLE_REFERENCE)) names.add(name!);
  };
  for (const c of list(sketch.constraints)) {
    if (c.constraintType !== "DISTANCE") continue;
    const args = list(c.parameters);
    if (
      !args.some(
        (p) =>
          (p.parameterId === "localFirst" || p.parameterId === "localSecond") &&
          typeof p.value === "string" &&
          points.has(p.value),
      )
    )
      continue;
    const length = args.find((p) => p.parameterId === "length")?.expression;
    if (typeof length === "string") read(length);
  }
  for (const v of variables.toReversed()) if ("formula" in v && names.has(v.name)) read(v.formula);
  return names;
}

function verticalAxis(axis: OnshapeFeature) {
  const line = only(list(axis.entities).filter((e) => isJsonObject(e.geometry)));
  if (
    !line ||
    typeof line.entityId !== "string" ||
    !isJsonObject(line.geometry) ||
    line.geometry.btType !== "BTCurveGeometryLine-117" ||
    line.geometry.dirX !== 0 ||
    !sameJson(only(list(param(axis, "sketchPlane")?.queries))?.deterministicIds, ["JCC"])
  )
    return false;
  const constraints = list(axis.constraints);
  return (
    constraints.some(
      (c) =>
        c.constraintType === "VERTICAL" &&
        list(c.parameters).some((p) => p.parameterId === "localFirst" && p.value === line.entityId),
    ) &&
    constraints.every((c) => {
      if (!JSON.stringify(c).includes("#")) return true;
      const ends = list(c.parameters)
        .filter((p) => p.parameterId === "localFirst" || p.parameterId === "localSecond")
        .map((p) => p.value);
      return (
        c.constraintType === "DISTANCE" &&
        ends.length === 2 &&
        ends.includes(line.entityId + ".start") &&
        ends.includes(line.entityId + ".end")
      );
    })
  );
}

// Read the grid's explicit target. Even after undoing a mirror has lost
// its face makers, the blank and drilled profile can still name a missed edit.
export function plateDrawing(
  original: Original,
  input: Pick<DraftToBuild, "features" | "variables">,
  changes: Changes,
  shown: Pick<PartByPart, "file" | "made" | "doubtful">,
) {
  const { features } = input;
  const grids = features.filter(
    (f) =>
      !f.suppressed &&
      f.namespace &&
      typeof value(f, "targetFeature") === "string" &&
      param(f, "topZ") &&
      param(f, "thk") &&
      param(f, "rings") &&
      param(f, "sectors"),
  );
  if (!grids.length || !shown.file || !shown.doubtful.length) return;
  const old = new Map<string, OnshapeFeature>(original.features.map((f) => [f.featureId, f]));
  const byId = new Map<string, OnshapeFeature>(features.map((f) => [f.featureId, f]));
  const before = table(original.variables),
    after = table(input.variables);
  const parents = (f: OnshapeFeature, type: string) =>
    [...(changes.shapedBy.get(f.featureId) ?? [])].flatMap((id) => {
      const row = byId.get(id);
      return row && !row.namespace && !row.suppressed && row.featureType === type ? [row] : [];
    });
  const source = readShapeFile(shown.file);
  const synced = readShapeFile(original.onshape);
  const doubtful = new Set(shown.doubtful.map((p) => p.partId));
  const made = new Set(shown.made.flatMap((p) => [p.partId, p.syncedPartId]));
  const pads: { keys: Set<string>; name: string }[] = [];
  const estimates: {
    part: CadPart;
    mesh: NonNullable<ReturnType<typeof plateMesh>>;
    blank: string;
    grid: string;
    cut: string;
  }[] = [];
  // Changes to a formula input matter even if the feature JSON is unchanged.
  const stable = (f: OnshapeFeature, allowed: string[] = []) => {
    const prior = old.get(f.featureId);
    if (!prior || f.suppressed || f.suppressionConfigured) return false;
    const fixed = (row: OnshapeFeature) => ({
      ...row,
      parameters: list(row.parameters).map((p) =>
        allowed.includes(String(p.parameterId)) ? { ...p, expression: null, value: null } : p,
      ),
    });
    const current = fixed(f);
    return (
      sameJson(fixed(prior), current) &&
      [...JSON.stringify(current).matchAll(VARIABLE_REFERENCE)].every(([, name]) => {
        const v = before.get(name!);
        return v !== undefined && Number.isFinite(v) && v === after.get(name!);
      })
    );
  };
  const planeOf = (sketch: OnshapeFeature) => only(parents(sketch, "cPlane"));
  const horizontal = (plane: OnshapeFeature) =>
    value(plane, "cplaneType") === "OFFSET" &&
    !value(plane, "oppositeDirection") &&
    sameJson(only(list(param(plane, "entities")?.queries))?.deterministicIds, ["JDC"]);
  for (const grid of grids) {
    const blank = only(parents(grid, "extrude"));
    if (
      !blank ||
      value(grid, "targetFeature") !== blank.featureId ||
      value(blank, "operationType") !== "NEW" ||
      !changes.features.has(blank.featureId)
    )
      continue;
    const outline = only(parents(blank, "newSketch"));
    if (!outline) continue;
    const cuts = features.filter(
      (f) =>
        !f.suppressed &&
        !f.namespace &&
        f.featureType === "extrude" &&
        changes.targets.get(f.featureId)?.has(blank.featureId),
    );
    const ids = synced.header.bodyQueries?.createdBy[blank.featureId];
    const named = synced.header.parts.filter((p) =>
      p.faceFeatureIds.some((face) => face.includes(blank.featureId)),
    );
    const restored =
      !ids && !named.length && synced.header.parts.some((p) => p.partId.startsWith("restored:"));
    const target = only(named);
    if (
      source.header.parts.some(
        (p) =>
          made.has(p.partId) && p.faceFeatureIds.some((face) => face.includes(blank.featureId)),
      )
    )
      continue;
    if (
      !restored &&
      (!target ||
        !sameJson(ids, [target.partId]) ||
        !doubtful.has(target.partId) ||
        made.has(target.partId))
    )
      continue;
    if (changes.features.has(outline.featureId) && circles(outline).length > 1) {
      for (const cut of cuts) {
        const holes = only(parents(cut, "newSketch"));
        if (
          !holes ||
          !changes.features.has(holes.featureId) ||
          value(cut, "operationType") !== "REMOVE"
        )
          continue;
        const keys = centers(outline, input.variables).intersection(
          centers(holes, input.variables),
        );
        if (keys.size) pads.push({ keys, name: target?.name || blank.name });
      }
      continue;
    }
    const cut = only(cuts);
    if (
      original.mateQueries?.length ||
      !cut ||
      !stable(blank, ["depth"]) ||
      !stable(grid, ["topZ", "thk"]) ||
      !stable(cut, ["depth"]) ||
      !stable(outline) ||
      value(blank, "oppositeDirection") ||
      value(blank, "symmetric") ||
      value(cut, "operationType") !== "REMOVE" ||
      !value(cut, "oppositeDirection") ||
      value(cut, "symmetric") ||
      value(cut, "defaultScope")
    )
      continue;
    const base = planeOf(outline),
      holes = only(parents(cut, "newSketch"));
    const lid = holes && planeOf(holes);
    if (
      !base ||
      !holes ||
      !lid ||
      !horizontal(base) ||
      !horizontal(lid) ||
      !stable(base) ||
      !stable(lid, ["offset"]) ||
      !stable(holes)
    )
      continue;
    const bevel = only(
      features.filter(
        (f) =>
          f.featureType === "chamfer" &&
          !f.namespace &&
          changes.uses.get(f.featureId)?.has(cut.featureId),
      ),
    );
    const pattern =
      bevel &&
      only(
        features.filter(
          (f) =>
            f.featureType === "circularPattern" &&
            !f.namespace &&
            sameJson(param(f, "instanceFunction")?.featureIds, [cut.featureId, bevel.featureId]),
        ),
      );
    if (
      !bevel ||
      !pattern ||
      !stable(bevel) ||
      !stable(pattern) ||
      value(bevel, "chamferType") !== "OFFSET_ANGLE" ||
      !value(pattern, "fullFeaturePattern") ||
      !value(pattern, "equalSpace") ||
      !near(quantity(pattern, "angle", after), 2 * Math.PI)
    )
      continue;
    const bottom = quantity(base, "offset", after),
      top = quantity(old.get(lid.featureId)!, "offset", before),
      next = quantity(lid, "offset", after);
    if (!(next > bottom && top > bottom) || near(top, next)) continue;
    const matches = (row: OnshapeFeature, key: string, was: number, now: number) =>
      near(quantity(old.get(row.featureId)!, key, before), was) &&
      near(quantity(row, key, after), now);
    // Only a changed table dimension can carry the unchecked-size notice.
    // A feature-only edit to the depth has no such row in drawing coverage.
    const thickness = param(grid, "thk")?.expression;
    if (
      typeof thickness !== "string" ||
      ![...thickness.matchAll(VARIABLE_REFERENCE)].some(([, name]) =>
        input.variables.some(
          (v) => "formula" in v && v.name === name && before.get(v.name) !== after.get(v.name),
        ),
      ) ||
      !matches(grid, "topZ", top, next) ||
      !matches(grid, "thk", top - bottom, next - bottom) ||
      ![blank, cut].every((f) => matches(f, "depth", top - bottom, next - bottom))
    )
      continue;
    // A pick can name the unchanged maker of a solid moved later. The drill
    // follows its lid, but every other support must stay put.
    const picks = changes.uses.get(holes.featureId);
    if (!picks) continue;
    const supports = new Set([...picks].filter((id) => id !== lid.featureId));
    if (
      !supports.isDisjointFrom(changes.features) ||
      features.slice(0, features.indexOf(holes)).some((f) => {
        if (
          !changes.features.has(f.featureId) ||
          (f.featureType !== "transform" && f.featureType !== "moveFace")
        )
          return false;
        const moved = changes.uses.get(f.featureId);
        return !moved || [...moved].some((id) => byId.has(id) && supports.has(id));
      })
    )
      continue;
    // Only default geometry can anchor the axis. Its length may change.
    const axis = only(parents(pattern, "newSketch"));
    const anchors = axis && changes.uses.get(axis.featureId);
    if (
      !axis ||
      !anchors ||
      [...anchors].some((id) => byId.has(id) || changes.features.has(id)) ||
      !sameJson(old.get(axis.featureId), axis) ||
      !changes.uses.get(pattern.featureId) ||
      !verticalAxis(axis)
    )
      continue;
    const family = [blank, grid, cut, bevel, pattern];
    const makers = new Set<string>(family.map((f) => f.featureId));
    if (
      target &&
      target.faceFeatureIds.some((ids) => !ids.length || ids.some((id) => !makers.has(id)))
    )
      continue;
    // Compare the whole surviving order. Only a separate, explicitly
    // inventoried solid may have disappeared from the synced sequence.
    const surviving = original.features.filter((f) => byId.has(f.featureId));
    if (
      surviving.length !== features.length ||
      surviving.some((f, i) => features[i]?.featureId !== f.featureId) ||
      original.features.some(
        (f) => !byId.has(f.featureId) && !synced.header.bodyQueries?.createdBy[f.featureId]?.length,
      )
    )
      continue;
    const positions = family.map((f) => original.features.indexOf(old.get(f.featureId)!));
    if (positions.some((at, i) => at < 0 || (i > 0 && at <= positions[i - 1]!))) continue;
    // A newly introduced operation may cut the plate even if it never ran.
    // For an existing all-body drill, require its entire sweep to miss the
    // slab, including the new thickness, in both versions.
    const start = features.indexOf(blank) + 1;
    const earlier = new Set(features.slice(0, start).map((f) => f.featureId));
    const rotations = new Set<string>();
    const clear = features.slice(start).every((f) => {
      const prior = old.get(f.featureId);
      if (
        !prior ||
        prior.suppressed !== f.suppressed ||
        prior.featureType !== f.featureType ||
        prior.namespace !== f.namespace
      )
        return false;
      if (makers.has(f.featureId) || f.suppressed) return true;
      if (f.namespace && !sameJson(f, prior)) return false;
      const uses = changes.uses.get(f.featureId);
      if (uses) {
        if ([...uses].some((id) => makers.has(id))) return false;
        // A mirror or nested pattern can repeat a drill without naming
        // its scope. Follow the seeds in feature order. Each repeat must
        // preserve the height of the whole sweep.
        if (f.featureType === "mirror" || f.featureType.endsWith("Pattern")) {
          // Seeds before the blank never had their sweep checked here.
          const seeds = list(f.parameters).flatMap((p) =>
            Array.isArray(p.featureIds) ? p.featureIds : [],
          );
          if (seeds.some((id) => earlier.has(id))) return false;
          if (![...uses].some((id) => changes.uses.get(id) === null || rotations.has(id)))
            return true;
          rotations.add(f.featureId);
          return (
            !f.namespace &&
            f.featureType === "circularPattern" &&
            stable(f) &&
            only(parents(f, "newSketch")) === axis
          );
        }
        return true;
      }
      if (
        f.featureType !== "extrude" ||
        f.namespace ||
        value(f, "operationType") !== "REMOVE" ||
        value(f, "symmetric") ||
        (param(f, "endBound") && value(f, "endBound") !== "BLIND") ||
        value(f, "hasSecondDirection") ||
        value(f, "hasOffset") ||
        !stable(f)
      )
        return false;
      const sketch = only(parents(f, "newSketch")),
        plane = sketch && planeOf(sketch);
      if (!plane || !horizontal(plane) || !stable(plane, ["offset"])) return false;
      const depth = quantity(f, "depth", after);
      return (
        depth > 0 &&
        Math.min(
          quantity(old.get(plane.featureId)!, "offset", before),
          quantity(plane, "offset", after),
        ) -
          depth >
          Math.max(top, next)
      );
    });
    if (!clear) continue;
    const loops = circles(outline).map((c) => c.geometry);
    if (
      loops.length !== 2 ||
      loops.some((g) => g.xCenter !== 0 || g.yCenter !== 0 || typeof g.radius !== "number")
    )
      continue;
    const radii = loops.map((g) => Number(g.radius));
    const outer = Math.max(...radii);
    const diameter = only(list(holes.constraints).filter((c) => c.constraintType === "DIAMETER"));
    const text = list(diameter?.parameters).find((p) => p.parameterId === "length")?.expression;
    if (typeof text !== "string" || circles(holes).length !== 1) continue;
    const profile = {
      bottom,
      top,
      delta: next - top,
      bore: evaluate(text, after) / 2,
      width: quantity(bevel, "width", after),
      angle: quantity(bevel, "angle", after),
      count: quantity(pattern, "instanceCount", after),
    };
    // The grid encodes the two counts as lengths, one inch per unit.
    const gridCount = (key: string) => {
      const n = quantity(grid, key, after) / 0.0254;
      return near(n, Math.round(n)) ? Math.round(n) : NaN;
    };
    const repeat = restored
      ? { rings: gridCount("rings"), sectors: gridCount("sectors") }
      : undefined;
    const paired = only(
      synced.header.parts.flatMap((part) => {
        if (
          restored
            ? !part.partId.startsWith("restored:") || part.faceFeatureIds.some((ids) => ids.length)
            : part.partId !== target?.partId
        )
          return [];
        const bounds = synced.header.meshes[part.mesh]!.bounds;
        if (
          !near(part.transform[12]!, 0) ||
          !near(part.transform[13]!, 0) ||
          !near(bounds.max[0], outer) ||
          !near(bounds.min[0], -outer)
        )
          return [];
        const mesh = plateMesh(synced, part, profile, radii, repeat);
        return mesh ? [{ part, mesh }] : [];
      }),
    );
    if (
      paired &&
      paired.part.name.trim() &&
      synced.header.parts.filter((p) => p.name === paired.part.name).length === 1 &&
      doubtful.has(paired.part.partId) &&
      !made.has(paired.part.partId) &&
      source.header.parts.some((p) => p.partId === paired.part.partId)
    )
      estimates.push({
        ...paired,
        blank: blank.featureId,
        grid: grid.featureId,
        cut: cut.featureId,
      });
  }
  const plate = only(estimates);
  if (!plate) return pads.length ? { pads } : undefined;
  const file = joinParts(
    source.header.parts.map((part) =>
      part.partId === plate.part.partId
        ? { from: plate.mesh, part: { ...part, mesh: 0 } }
        : { from: source, part },
    ),
  );
  return { pads, plate, file };
}
