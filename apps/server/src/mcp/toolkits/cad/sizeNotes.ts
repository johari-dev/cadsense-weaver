import type { CadDrawingCoverage } from "@t3tools/contracts";

type Sizes = CadDrawingCoverage["sizes"];

// A retained plate can be listed as "Plate 1 (missing Bore)" while the model
// still names it "Plate 1". A missing cut doesn't mean the plate is absent.
export function omittedNames(names: readonly string[], visible: ReadonlySet<string>) {
  return names.filter(
    (name) => !visible.has(name) && !visible.has(name.replace(/ \(missing .+\)$/, "")),
  );
}

// Keep unique labels and gaps in the numbering. Only fold consecutive
// siblings that have the same annotation, including nested parentheses.
function grouped(names: readonly string[]) {
  const groups = [];
  const counts = Map.groupBy(names, (name) => name);
  for (const [name, copies] of counts) {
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
      counts.delete(`${base} ${++last}${suffix}`);
    }
    groups.push(last === Number(number) ? name : `${base} ${number}–${last}${suffix}`);
  }
  return groups.join(", ");
}

export function sizeNotes(sizes: Sizes, omitted: ReadonlySet<string>) {
  const lines = [];
  for (const size of sizes) {
    if (size.drawn || !size.missingParts?.length) continue;
    const stale = size.missingParts.filter((name) => !omitted.has(name));
    lines.push(
      stale.length
        ? `#${size.name} isn't shown on: ${grouped(stale)}.`
        : `#${size.name} is missing only on omitted parts.`,
    );
  }
  if (omitted.size) lines.push(`Left out of this picture, not deleted: ${grouped([...omitted])}.`);
  return lines;
}
