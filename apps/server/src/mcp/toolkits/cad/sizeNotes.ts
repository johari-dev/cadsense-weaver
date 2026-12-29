import type { CadDrawingCoverage } from "@t3tools/contracts";

type Sizes = CadDrawingCoverage["sizes"];

export const partialSize = (size: Sizes[number]) =>
  !size.drawn && !!(size.missingParts?.length || size.uncertainParts?.length);

// A retained plate can be listed as "Plate 1 (missing Bore)" while the model
// still names it "Plate 1". A missing cut doesn't mean the plate is absent.
export function omittedNames(names: readonly string[], visible: ReadonlySet<string>) {
  return names.filter(
    (name) => !visible.has(name) && !visible.has(name.replace(/ \(missing .+\)$/, "")),
  );
}

// Keep unique labels and gaps in the numbering. Only fold consecutive
// siblings that have the same annotation, including nested parentheses.
function grouped(names: readonly string[], limit = Infinity) {
  let remaining = names.length;
  const groups = [];
  const counts = Map.groupBy(names, (name) => name);
  for (const [name, copies] of counts) {
    if (groups.length === limit) break;
    // The worker can give Clip 2 before Clip 1. A later range must
    // never absorb a name we already listed.
    counts.delete(name);
    remaining -= copies.length;
    if (copies.length > 1) {
      groups.push(`${name} (×${copies.length})`);
      continue;
    }
    const [, base, number, suffix = ""] =
      /^(.+) ([1-9]\d{0,5})( \(missing .+\))?$/.exec(name) ?? [];
    if (!number) {
      groups.push(name);
      continue;
    }
    let last = Number(number);
    while (counts.get(`${base} ${last + 1}${suffix}`)?.length === 1) {
      remaining--;
      counts.delete(`${base} ${++last}${suffix}`);
    }
    groups.push(last === Number(number) ? name : `${base} ${number}–${last}${suffix}`);
  }
  if (limit === Infinity) return groups.join(", ");
  const list = groups
    .map((group) =>
      group.length > 56 ? group.slice(0, 55).replace(/[\uD800-\uDBFF]$/, "") + "…" : group,
    )
    .join(", ");
  return remaining ? list + ` and ${remaining} more` : list;
}

export function uncertainSize(size: Sizes[number]) {
  if (size.drawn || !size.uncertainParts?.length) return [];
  return [`#${size.name} may not show on every part yet: ${grouped(size.uncertainParts, 6)}.`];
}

export function sizeNotes(sizes: Sizes, omitted: ReadonlySet<string>) {
  const lines = [];
  for (const size of sizes) {
    if (size.drawn) continue;
    if (size.missingParts?.length) {
      const stale = size.missingParts.filter((name) => !omitted.has(name));
      lines.push(
        stale.length
          ? `#${size.name} isn't shown on: ${grouped(stale)}.`
          : `#${size.name} is missing only on omitted parts.`,
      );
    }
    lines.push(...uncertainSize(size));
  }
  if (omitted.size) lines.push(`Left out of this picture, not deleted: ${grouped([...omitted])}.`);
  return lines;
}
