import type { CadMateCenter } from "@t3tools/contracts";
import { curveKind, type Rebuild, xyz } from "@t3tools/featurescript";

/** Run in the worker while the final geometry still exists. Transient edge ids can change between builds. */
export function resolveCenters(rebuild: Rebuild, queries: readonly string[]): CadMateCenter[] {
  const { geometry, oc } = rebuild;
  if (!geometry || !oc) return [];
  const centers: CadMateCenter[] = [];
  for (const query of new Set(queries)) {
    try {
      const ids = rebuild.find(rebuild.features.length, query);
      const edge = ids?.length === 1 ? geometry.entities.get(ids[0]!) : undefined;
      if (edge?.type !== "EDGE" || geometry.entities.get(edge.body)?.bodyType !== "SOLID") continue;
      const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge.shape));
      if (curveKind(curve) !== "Circle") continue;
      const position = curve.Circle().Position();
      centers.push({
        query,
        partId: edge.body,
        at: xyz(position.Location()),
        z: xyz(position.Direction()),
        x: xyz(position.XDirection()),
      });
    } catch {
      // An unreadable pick or kernel error costs the local placement, never the rebuilt shape.
    }
  }
  return centers;
}
