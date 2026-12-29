import type { CadLocalResult } from "@t3tools/contracts";
import type { DrawingPart } from "../../../cad/local/drawingParts.ts";

const names = (parts: readonly string[], limit: number) =>
  parts
    .slice(0, limit)
    .map((name) => name.replace(/\s+/g, " ").trim().slice(0, 48))
    .join(", ") + (parts.length > limit ? ` and ${parts.length - limit} more` : "");

export function partChanges(
  before: readonly DrawingPart[],
  after: readonly DrawingPart[],
  doubtful: readonly string[],
  missing: readonly string[],
  incomplete: boolean,
) {
  const uncertain = new Set(doubtful);
  const absent = new Set(missing);
  const known = (part: DrawingPart) => !absent.has(part.name || part.partId);
  before = before.filter(known);
  after = after.filter(known);
  // Match occurrences, not names. Several parts can have the same label or mesh.
  const remaining = new Map<string, DrawingPart[]>();
  for (const part of before) {
    const group = remaining.get(part.shape) ?? [];
    group.push(part);
    remaining.set(part.shape, group);
  }
  let unsure = 0;
  const changed = after.filter((part) => {
    const prior = remaining.get(part.shape)?.pop();
    if (!prior) return true;
    if (uncertain.has(part.partId) || uncertain.has(prior.partId)) unsure++;
    return false;
  });
  const same = after.length - changed.length;
  const added = new Set(changed.map((part) => part.partId));
  const gone = [...remaining.values()].flat().filter((part) => !added.delete(part.partId));
  const affected = [...changed, ...gone].map((part) => part.name || part.partId);
  const total = affected.length + same;
  const lines = [];
  if (affected.length)
    lines.push(
      `Changed: ${names(affected, 6)} (${affected.length} of ${total} ${total === 1 ? "part" : "parts"}).`,
    );
  else if (!absent.size && !incomplete) lines.push("Nothing changed in the drawing.");
  if (same && (affected.length || unsure)) {
    const other = affected.length ? "The other" : "All";
    lines.push(
      same === 1
        ? `${affected.length ? "The other" : "One"} part looks as before.`
        : `${other} ${same} look as before.`,
    );
    if (unsure)
      lines.push(
        same === 1
          ? "It couldn’t be recalculated here."
          : `${unsure} of those couldn’t be recalculated here.`,
      );
  }
  if (absent.size) lines.push(`Not drawn: ${names([...absent], 6)}.`);
  else if (incomplete) lines.push("Some changes are not drawn.");
  return lines.join(" ");
}

export function identify(
  parts: readonly DrawingPart[],
  made: NonNullable<CadLocalResult["partly"]>["made"],
) {
  const ids = new Map(made.map(({ partId, syncedPartId }) => [partId, syncedPartId]));
  return parts.map((part) => ({ ...part, partId: ids.get(part.partId) ?? part.partId }));
}
