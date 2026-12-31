import type { CadDrawingCoverage, CadLocalResult } from "@t3tools/contracts";
import type { DrawingPart } from "../../../cad/local/drawingParts.ts";
import { omittedNames, partialSize, sizeNotes } from "./sizeNotes.ts";

const names = (parts: readonly string[], limit: number) =>
  parts
    .slice(0, limit)
    .map((name) => name.replace(/\s+/g, " ").trim().slice(0, 48))
    .join(", ") + (parts.length > limit ? ` and ${parts.length - limit} more` : "");

type Drawing = {
  parts: readonly DrawingPart[];
  made?: NonNullable<CadLocalResult["partly"]>["made"];
  doubtful?: NonNullable<CadLocalResult["partly"]>["doubtful"];
  sizes?: CadDrawingCoverage["sizes"];
  incomplete?: boolean;
  unchecked?: boolean;
};

const label = (part: DrawingPart) => part.name || part.partId;

function drawing({ parts, made = [], doubtful = [], sizes = [] }: Drawing) {
  const ids = new Map(made.map(({ partId, syncedPartId }) => [partId, syncedPartId]));
  const uncertain = new Set(doubtful.map((part) => part.partId));
  const visible = new Set(parts.map((part) => part.partId));
  const shown = new Set(parts.map(label));
  // A doubtful body can be retained or left out. Some previews only report
  // the size's missing names, including retained bodies and missing cuts.
  const omitted = doubtful.filter((part) => !visible.has(part.partId));
  const omittedIds = new Set(omitted.map((part) => part.partId));
  const absent = new Set(omitted.map((part) => part.name || part.partId));
  const missing = sizes.flatMap((size) => (size.drawn ? [] : (size.missingParts ?? [])));
  const byNameOnly = new Set(missing.filter((name) => !absent.has(name)));
  for (const name of omittedNames([...byNameOnly], shown)) absent.add(name);
  return {
    parts: parts.map((part) => ({
      ...part,
      partId: ids.get(part.partId) ?? part.partId,
      // A rebuilt body can be doubtful because its origin is unknown.
      // Only a retained body could have missed recalculation altogether.
      uncertain: uncertain.has(part.partId) && !ids.has(part.partId),
    })),
    absent,
    includes: (part: DrawingPart) => !omittedIds.has(part.partId),
    // A trailing operation can leave only the name of a withheld body.
    // Match visible siblings first, then withhold any ambiguous difference.
    unpaired(parts: Set<DrawingPart>) {
      const known = [];
      for (const part of parts) {
        const name = label(part);
        if (byNameOnly.has(name)) absent.add(name);
        else known.push(name);
      }
      return known;
    },
  };
}

export function partChangeLines(before: Drawing, after: Drawing) {
  const prior = drawing(before);
  const current = drawing(after);
  const remaining = new Set(prior.parts.filter(current.includes));
  const shapes = Map.groupBy(remaining, (part) => part.shape);
  let same = 0;
  let unsure = 0;
  const different = current.parts.filter(prior.includes).filter((part) => {
    const match = shapes.get(part.shape)?.pop();
    if (!match) return true;
    remaining.delete(match);
    same++;
    if (part.uncertain || match.uncertain) unsure++;
    return false;
  });

  // Reserve stable ids first. A mirror gives replacements fresh ids, so
  // pair the rest by name, consuming each old occurrence at most once.
  const unmatched = new Set(different);
  for (const key of ["partId", "name"] as const) {
    const groups = Map.groupBy(remaining, (part) => part[key]);
    for (const part of unmatched) {
      const match = part[key] && groups.get(part[key])?.pop();
      if (!match) continue;
      remaining.delete(match);
      unmatched.delete(part);
    }
  }
  const changed = different.filter((part) => !unmatched.has(part)).map(label);
  const added = prior.unpaired(unmatched);
  const removed = current.unpaired(remaining);
  const total = `${after.parts.length} ${after.parts.length === 1 ? "part" : "parts"}`;
  const lines = [];
  if (changed.length) lines.push(`Changed: ${names(changed, 6)} (${changed.length} of ${total}).`);
  if (added.length)
    lines.push(
      `Added: ${names(added, 6)}${changed.length ? "" : ` (${added.length} of ${total})`}.`,
    );
  if (removed.length)
    lines.push(`Removed: ${names(removed, 6)}${lines.length ? "" : ` (${total} now)`}.`);
  const previously = [...prior.absent].filter((name) => !current.absent.has(name));
  const incomplete = before.incomplete || after.incomplete;
  if (
    !lines.length &&
    !current.absent.size &&
    !previously.length &&
    !incomplete &&
    !before.unchecked &&
    !after.unchecked
  )
    lines.push("Nothing changed in the drawing.");
  const others = changed.length + added.length;
  if (same && (others || removed.length || unsure)) {
    lines.push(
      same === 1
        ? `${others ? "The other" : "One"} part looks as before.`
        : `${others ? "The other" : "All"} ${same} look as before.`,
    );
    if (unsure)
      lines.push(
        same === 1
          ? "It couldn’t be recalculated here."
          : `${unsure} of those couldn’t be recalculated here.`,
      );
  }
  const sizes = after.sizes ?? [];
  const missing = sizes.filter((size) => !size.drawn && !partialSize(size));
  const notes = sizeNotes(sizes, current.absent);
  if (missing.length)
    notes.push(`Not in this picture: ${missing.map((size) => "#" + size.name).join(", ")}.`);
  if (previously.length) lines.push(`Not drawn previously: ${names(previously, 6)}.`);
  if (!notes.length && !previously.length && incomplete) lines.push("Some changes are not drawn.");
  return { summary: lines.join(" "), notes };
}
