import { chainHistory, copyOf, imagesOf, type History } from "../geometry/Model.ts";
import { ShapeSet, subShapes, toList, type Oc, type Shape } from "../geometry/occt.ts";

type Cut = InstanceType<Oc["BRepAlgoAPI_Cut"]> | InstanceType<Oc["BRepAlgoAPI_Common"]>;
interface Result {
  readonly shape: Shape;
  readonly history: History;
}

/** A box around a shape, a little larger than it. */
function boxOf(oc: Oc, shape: Shape) {
  const box = new oc.Bnd_Box();
  oc.BRepBndLib.Add(shape, box, false);
  box.Enlarge(1e-6);
  return box;
}

/** What cutting several parts came to, as `replaceBodies` takes it. */
export interface CutParts {
  /** The targets a tool could reach. The others stay as they are. */
  readonly cut: readonly string[];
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
): CutParts | null {
  const boxes = targets.length > 1 ? tools.map((tool) => boxOf(oc, tool)) : null;
  const results: { shape: Shape; from: string }[] = [];
  const histories = new Map<string, History>();
  /** The cuts made, each with the tools that went into it. */
  const cuts: { readonly history: History; readonly by: readonly Shape[] }[] = [];
  const solids = new ShapeSet<true>(oc);
  for (const { id, shape: target } of targets) {
    const box = boxes && boxOf(oc, target);
    const by = boxes ? tools.filter((_, i) => !box!.IsOut(boxes[i]!)) : tools;
    if (by.length === 0) {
      // Out of reach: it stays as it is, or for what's inside the tools, nothing is left of it.
      if (kind === "Common")
        histories.set(id, { deleted: () => true, modified: () => [], generated: () => [] });
      continue;
    }
    const algorithm = kind === "Cut" ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Common();
    algorithm.SetArguments(toList(oc, [target]));
    algorithm.SetTools(toList(oc, by));
    let result = finish(algorithm, [target, ...by]);
    if (!result) return null;
    // Two parts around one tool both keep the tool itself. Each is a part of its own.
    if (subShapes(oc, result.shape, "SOLID").some((solid) => solids.has(solid))) {
      const copy = copyOf(oc, result.shape);
      result = { shape: copy.shape, history: chainHistory(result.history, copy.history) };
    }
    for (const solid of subShapes(oc, result.shape, "SOLID")) {
      solids.set(solid, true);
      results.push({ shape: solid, from: id });
    }
    histories.set(id, result.history);
    cuts.push({ history: result.history, by });
  }

  const parts = new Map(
    tools.map((tool) => {
      const inside = new ShapeSet<true>(oc);
      for (const kind of ["SOLID", "SHELL", "FACE", "WIRE", "EDGE", "VERTEX"] as const)
        for (const part of subShapes(oc, tool, kind)) inside.set(part, true);
      return [tool, inside] as const;
    }),
  );
  const found = new ShapeSet<Shape[]>(oc);
  /** A tool's face ends up in every part it cut. */
  const images = (shape: Shape): Shape[] => {
    const before = found.get(shape);
    if (before) return before;
    const seen = new ShapeSet<true>(oc);
    const out = cuts
      .filter(({ by }) => by.some((tool) => parts.get(tool)!.has(shape)))
      .flatMap(({ history }) => imagesOf(history, shape))
      .filter((image) => !seen.has(image) && (seen.set(image, true), true));
    found.set(shape, out);
    return out;
  };
  return {
    cut: [...histories.keys()],
    results,
    historyFor: (body) => histories.get(body),
    history: {
      deleted: (shape) => images(shape).length === 0,
      modified: (shape) => {
        const out = images(shape);
        return out.length === 1 && out[0]!.IsSame(shape) ? [] : out;
      },
      generated: (shape) =>
        cuts
          .filter(({ by }) => by.some((tool) => parts.get(tool)!.has(shape)))
          .flatMap(({ history }) => history.generated(shape)),
    },
  };
}
