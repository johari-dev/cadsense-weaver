import type { CadAssembly, CadPartStudioRef } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";

/** Only ask the worker about picks on the very Part Studio it is rebuilding. */
export function mateQueries(assembly: CadAssembly, source: CadPartStudioRef): string[] {
  const { ref, mates, sources, pieces } = assembly;
  if (
    !mates ||
    ref.documentId !== source.documentId ||
    ref.workspaceId !== source.workspaceId ||
    ref.microversionId !== source.microversionId
  )
    return [];
  const index = sources.findIndex(
    (s) =>
      s.documentId === source.documentId &&
      s.elementId === source.elementId &&
      s.microversionId === source.microversionId &&
      s.versionId === null &&
      s.configuration === "default",
  );
  if (index < 0) return [];
  const here = new Set(pieces.filter((p) => p.shape?.source === index).map((p) => pieceId(p.path)));
  const queries = new Set<string>();
  for (const feature of mates.features) {
    if (feature._tag !== "mate" || feature.isOff || feature.state !== "ok") continue;
    for (const { path, center } of feature.ends)
      if (center && here.has(pieceId(path))) queries.add(center.query);
  }
  return [...queries];
}
