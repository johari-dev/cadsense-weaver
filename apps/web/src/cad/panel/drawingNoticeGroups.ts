import type { CadDrawingCoverage } from "@t3tools/contracts";

type Size = CadDrawingCoverage["sizes"][number];
export const uncheckedThickness = " (unchecked thickness)";

// Only shorten a label when the original names can be expanded together.
function partGroups(parts: readonly string[]) {
  const families = Map.groupBy(parts, (name) =>
    name.replace(/ [LR] .+$/, " …").replace(/ (?:\d+|<\d+>)$/, ""),
  );
  return Array.from(families, ([family, names]) => ({
    label: names.every((name) => name === names[0]) ? names[0]! : family,
    names,
  }));
}
export type PartGroup = ReturnType<typeof partGroups>[number];

/** Share an uncertainty only among sizes that name that exact part.
 * An unchecked thickness can give the same plate a different label for one size. */
export function drawingNoticeGroups(sizes: readonly Size[]) {
  const individual = new Map(
    sizes.map((size) => [
      size,
      {
        missing: partGroups(size.missingParts ?? []),
        unchecked: (size.uncertainParts ?? [])
          .filter((name) => name.endsWith(uncheckedThickness))
          .map((name) => name.slice(0, -uncheckedThickness.length)),
        uncertain: [] as PartGroup[],
      },
    ]),
  );
  const byPart = new Map<string, number[][]>();
  sizes.forEach(({ uncertainParts }, index) => {
    // Pair repeated names by occurrence so that each size retains its count.
    for (const [part, copies] of Map.groupBy(uncertainParts ?? [], (name) => name)) {
      if (part.endsWith(uncheckedThickness)) continue;
      const occurrences = byPart.get(part) ?? [];
      copies.forEach((_, copy) => (occurrences[copy] ??= []).push(index));
      byPart.set(part, occurrences);
    }
  });
  const shared = new Map<string, { sizes: Size[]; parts: string[] }>();
  for (const [part, occurrences] of byPart) {
    for (const indices of occurrences) {
      const key = indices.join(",");
      const row = shared.get(key) ?? { sizes: indices.map((index) => sizes[index]!), parts: [] };
      row.parts.push(part);
      shared.set(key, row);
    }
  }
  const together = [];
  for (const { sizes: affected, parts } of shared.values()) {
    const groups = partGroups(parts);
    if (affected.length === 1) individual.get(affected[0]!)!.uncertain = groups;
    else together.push({ sizes: affected, groups });
  }
  return { individual, together };
}
