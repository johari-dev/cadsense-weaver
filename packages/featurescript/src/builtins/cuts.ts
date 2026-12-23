import { imagesOf, type History } from "../geometry/Model.ts";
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
): (Result & { readonly pieceOf: (solid: Shape) => readonly string[] }) | null {
  const cut = (target: Shape, by: readonly Shape[]) => {
    const algorithm = kind === "Cut" ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Common();
    algorithm.SetArguments(toList(oc, [target]));
    algorithm.SetTools(toList(oc, by));
    algorithm.SetNonDestructive(true);
    return finish(algorithm, [target, ...by]);
  };
  const [only, ...others] = targets;
  if (only && others.length === 0) {
    const result = cut(only.shape, tools);
    return result && { ...result, pieceOf: () => [only.id] };
  }
  const reaches = tools.map((tool) => boxOf(oc, tool));
  const all = new oc.TopoDS_Compound();
  const builder = new oc.TopoDS_Builder();
  builder.MakeCompound(all);
  /** The cuts made, each with the shapes that went into it. */
  const cuts: { readonly history: History; readonly inputs: ShapeSet<true> }[] = [];
  /** The target each solid left is a piece of (see `Replacement.pieceOf`). */
  const owners = new ShapeSet<string>(oc);
  for (const { id, shape: target } of targets) {
    const box = boxOf(oc, target);
    const near = tools.filter((_, i) => !box.IsOut(reaches[i]!));
    const inputs = new ShapeSet<true>(oc);
    for (const shape of [target, ...near])
      for (const part of ["SOLID", "SHELL", "FACE", "WIRE", "EDGE", "VERTEX"] as const)
        for (const sub of subShapes(oc, shape, part)) inputs.set(sub, true);
    // Out of every tool's reach: it stays as it is, or for what's inside them, nothing is left.
    if (near.length === 0) {
      const gone = kind === "Common";
      cuts.push({
        inputs,
        history: { deleted: () => gone, modified: () => [], generated: () => [] },
      });
      if (!gone) {
        builder.Add(all, target);
        owners.set(target, id);
      }
      continue;
    }
    const result = cut(target, near);
    if (!result) return null;
    cuts.push({ inputs, history: result.history });
    for (const solid of subShapes(oc, result.shape, "SOLID")) {
      builder.Add(all, solid);
      owners.set(solid, id);
    }
  }
  // A tool's face ends up in every part it cut.
  const from = (shape: Shape) => cuts.filter(({ inputs }) => inputs.has(shape));
  const images = (shape: Shape) => from(shape).flatMap(({ history }) => imagesOf(history, shape));
  return {
    shape: all,
    pieceOf: (solid) => [owners.get(solid)!],
    history: {
      deleted: (shape) => images(shape).length === 0,
      modified: (shape) => {
        const out = images(shape);
        return out.length === 1 && out[0]!.IsSame(shape) ? [] : out;
      },
      generated: (shape) => from(shape).flatMap(({ history }) => history.generated(shape)),
    },
  };
}
