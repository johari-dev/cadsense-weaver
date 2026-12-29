import { chainHistory, copyOf, flatNormal, imagesOf, type History } from "../geometry/Model.ts";
import { commonOf, ShapeSet, subShapes, toList, type Oc, type Shape } from "../geometry/occt.ts";
import { volumeOf } from "./faceEdit.ts";

type Cut = InstanceType<Oc["BRepAlgoAPI_Cut"]> | InstanceType<Oc["BRepAlgoAPI_Common"]>;
interface Result {
  readonly shape: Shape;
  readonly history: History;
}

// Only the kernel result is independent. Entity IDs and where a tool's faces
// end up depend on all the targets, so build that history together every time.
interface SavedCut {
  readonly by: readonly Shape[];
  readonly result: Result;
  readonly solids: readonly Shape[];
}
export type SavedCuts = ReadonlyMap<Shape, SavedCut>;

/** A box around a shape, a little larger than it. */
function boxOf(oc: Oc, shape: Shape) {
  const box = new oc.Bnd_Box();
  oc.BRepBndLib.Add(shape, box, false);
  box.Enlarge(1e-6);
  return box;
}

/** Whether tools that cut `target` into `result` took nothing: they lie against it at most. */
function tookNothing(oc: Oc, target: Shape, result: Shape, tools: readonly Shape[]): boolean {
  // Only to spare most cuts the exact answer below.
  const [before, after] = [volumeOf(oc, target), volumeOf(oc, result)];
  if (Math.abs(before - after) > before * 1e-4) return false;
  return tools.every((tool) => {
    const shared = commonOf(oc, target, tool);
    return !shared.HasErrors() && subShapes(oc, shared.Shape(), "SOLID").length === 0;
  });
}
/** Whether flat faces all lie in one plane, facing the same way. True when there are none. */
function inOnePlane(oc: Oc, faces: readonly Shape[]): boolean {
  const planes = faces.map((face) => {
    const normal = flatNormal(oc, face);
    if (!normal) return null;
    const at = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), false).Plane().Location();
    return [...normal, normal[0] * at.X() + normal[1] * at.Y() + normal[2] * at.Z()];
  });
  const [first] = planes;
  return planes.every(
    (plane) => plane && first && plane.every((value, i) => Math.abs(value - first[i]!) < 1e-9),
  );
}
const PARTS = ["FACE", "EDGE", "VERTEX"] as const;

/** What cutting several parts came to, as `replaceBodies` takes it. */
export interface CutParts {
  readonly saved: SavedCuts;
  /** The targets the tools took something from. The others stay as they are. */
  readonly cut: readonly string[];
  /**
   * Targets nothing was taken from, though the tools fit into a space they have, like a pocket cut
   * twice. Whether Onshape counts what a tool lies against as the cut's isn't known. One that a tool
   * only stands against, along a single plane, isn't here: the cut has nothing to do with it.
   */
  readonly against: readonly string[];
  /** The faces, edges and vertices one of a tool's ended up on or against, in every target. */
  readonly onto: (shape: Shape) => readonly Shape[];
  readonly results: readonly { readonly shape: Shape; readonly from: string }[];
  /** What became of a target's own shapes, by its id: only its own cut counts. */
  readonly historyFor: (body: string) => History | undefined;
  /** What became of the tools' shapes, in every part they cut. */
  readonly history: History;
}

/**
 * Cuts `tools` out of each target, or with `Common` keeps only what's inside them, one target at a
 * time. OpenCascade would take all targets of one cut as one arrangement, and cut parts that share
 * space along each other too, where Onshape cuts each part alone.
 *
 * `finish` runs the prepared algorithm for one target. Null when it does; that ends the cut.
 */
export function cutEach(
  oc: Oc,
  kind: "Cut" | "Common",
  targets: readonly { readonly id: string; readonly shape: Shape }[],
  tools: readonly Shape[],
  finish: (algorithm: Cut, inputs: readonly Shape[]) => Result | null,
  previous?: SavedCuts,
): CutParts | null {
  const saved = new Map<Shape, SavedCut>();
  const boxes = targets.length > 1 ? tools.map((tool) => boxOf(oc, tool)) : null;
  const results: { shape: Shape; from: string }[] = [];
  const histories = new Map<string, History>();
  /** The cuts made, each with the tools that went into it. */
  const cuts: { readonly history: History; readonly by: ReadonlySet<Shape> }[] = [];
  const solids = new ShapeSet<true>(oc);
  const against: string[] = [];
  const beside = new ShapeSet<Shape[]>(oc);
  for (const { id, shape: target } of targets) {
    const box = boxes && boxOf(oc, target);
    const by = boxes ? tools.filter((_, i) => !box!.IsOut(boxes[i]!)) : tools;
    if (by.length === 0) {
      // Out of reach: it stays as it is, or for what's inside the tools, nothing is left of it.
      if (kind === "Common")
        histories.set(id, { deleted: () => true, modified: () => [], generated: () => [] });
      continue;
    }
    const old = kind === "Cut" && boxes ? previous?.get(target) : undefined;
    let result: Result | null;
    let pieces: readonly Shape[];
    if (old && old.by.length === by.length && by.every((tool, i) => tool === old.by[i])) {
      result = old.result;
      pieces = old.solids;
    } else {
      const algorithm = kind === "Cut" ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Common();
      algorithm.SetArguments(toList(oc, [target]));
      algorithm.SetTools(toList(oc, by));
      result = finish(algorithm, [target, ...by]);
      if (!result) return null;
      pieces = subShapes(oc, result.shape, "SOLID");
    }
    // Keep the exact solid wrappers too. A later cut can then recognize its input.
    if (kind === "Cut" && boxes) saved.set(target, { by, result, solids: pieces });
    if (kind === "Cut" && tookNothing(oc, target, result.shape, by)) {
      const { history } = result;
      const touching = new ShapeSet<Shape[]>(oc);
      for (const type of PARTS)
        for (const part of by.flatMap((tool) => subShapes(oc, tool, type)))
          for (const image of imagesOf(history, part))
            touching.set(image, [...(touching.get(image) ?? []), part]);
      const touched = PARTS.flatMap((type) =>
        subShapes(oc, target, type).flatMap((part) =>
          imagesOf(history, part).flatMap((image) =>
            (touching.get(image) ?? []).map((tool) => ({ type, part, tool })),
          ),
        ),
      );
      const faces = touched.filter(({ type }) => type === "FACE").map(({ part }) => part);
      if (inOnePlane(oc, faces)) continue;
      against.push(id);
      for (const { part, tool } of touched) beside.set(tool, [...(beside.get(tool) ?? []), part]);
      continue;
    }
    // Two parts around one tool both keep the tool itself. Each is a part of its own.
    if (pieces.some((solid) => solids.has(solid))) {
      const copy = copyOf(oc, result.shape);
      result = { shape: copy.shape, history: chainHistory(result.history, copy.history) };
      pieces = subShapes(oc, copy.shape, "SOLID");
    }
    for (const solid of pieces) {
      solids.set(solid, true);
      results.push({ shape: solid, from: id });
    }
    histories.set(id, result.history);
    cuts.push({ history: result.history, by: new Set(by) });
  }

  // Index a sub-shape by all its tools once. Keep target order, counting
  // a cut only once even when two of its tools share that sub-shape.
  const owners = new ShapeSet<Shape[]>(oc);
  for (const tool of tools)
    for (const kind of ["SOLID", "SHELL", "FACE", "WIRE", "EDGE", "VERTEX"] as const)
      for (const part of subShapes(oc, tool, kind)) {
        const list = owners.get(part);
        if (list) list.push(tool);
        else owners.set(part, [tool]);
      }
  const cutsOf = (shape: Shape) => {
    const tools = owners.get(shape);
    return tools ? cuts.filter(({ by }) => tools.some((tool) => by.has(tool))) : [];
  };
  const found = new ShapeSet<Shape[]>(oc);
  /** A tool's face ends up in every part it cut: one image for each, even where it's the same. */
  const images = (shape: Shape): Shape[] => {
    const before = found.get(shape);
    if (before) return before;
    const out = cutsOf(shape).flatMap(({ history }) => imagesOf(history, shape));
    found.set(shape, out);
    return out;
  };
  return {
    saved,
    cut: [...histories.keys()],
    against,
    onto: (shape) => [...images(shape), ...(beside.get(shape) ?? [])],
    results,
    historyFor: (body) => histories.get(body),
    history: {
      deleted: (shape) => images(shape).length === 0,
      modified: (shape) => {
        const out = images(shape);
        return out.length === 1 && out[0]!.IsSame(shape) ? [] : out;
      },
      generated: (shape) => cutsOf(shape).flatMap(({ history }) => history.generated(shape)),
    },
  };
}
