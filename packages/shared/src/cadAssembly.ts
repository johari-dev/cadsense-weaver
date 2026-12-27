import type { CadAssemblyPiece, CadBoughtPart, CadMovedTooLate } from "@t3tools/contracts";

/** Names one piece of an assembly, also as the part of a robot's model file. Onshape's ids have no spaces. */
export const pieceId = (path: CadAssemblyPiece["path"]) => path.join(" ");

/** Two 4x4 transforms as one, both column by column: first `inner`, then `outer`. */
export const combined = (outer: ReadonlyArray<number>, inner: ReadonlyArray<number>) =>
  Array.from({ length: 16 }, (_, at) => {
    const column = at - (at % 4);
    return [0, 1, 2, 3].reduce((sum, k) => sum + outer[k * 4 + (at % 4)]! * inner[column + k]!, 0);
  });

const MAX_NAME = 80;
const cutAt = (name: string, length: number) =>
  name.length > length ? `${name.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : name;
/** Without its middle, because what tells two apart is mostly at the end: a size, a date, a number. */
const withoutMiddle = (text: string, length: number) => {
  if (text.length <= length) return text;
  const end = Math.floor((length - 1) / 2);
  const start = text.slice(0, length - 1 - end).replace(/[\uD800-\uDBFF]$/, "");
  return `${start}…${text.slice(-end).replace(/^[\uDC00-\uDFFF]/, "")}`;
};
/** Whole if there is room for it. */
const labelIn = ({ name, tab, version }: CadBoughtPart, room: number) => {
  const whole = `${name} (${tab}, ${version})`;
  if (whole.length <= room) return whole;
  return `${withoutMiddle(name, room - 35)} (${withoutMiddle(tab, 14)}, ${withoutMiddle(version, 16)})`;
};
/**
 * What the panel and agents call bought parts, in the order of the list. Those that would still be the same get
 * a piece of their ids as well. Short enough that `quotedName` never cuts one.
 */
export const boughtLabels = (parts: ReadonlyArray<CadBoughtPart>) => {
  const labels = parts.map((part) => labelIn(part, MAX_NAME));
  return parts.map((part, at) => {
    const label = labels[at]!;
    if (labels.indexOf(label) === labels.lastIndexOf(label)) return label;
    const { source, partId } = part;
    const id = `${source.versionId?.slice(-3)}${source.elementId.slice(-3)}-${partId.slice(0, 6)}`;
    return `${labelIn(part, MAX_NAME - 15)} #${id}`;
  });
};

/**
 * A name from the document in a line for an agent. As JSON, so that none can end its quotes or its line
 * and pass for something that Weaver says.
 */
export const quotedName = (name: string) =>
  JSON.stringify(cutAt(name, MAX_NAME))
    // Line breaks too, and JSON leaves them as they are.
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

/** Somebody moved it here after it was sent. Older notes are all of such parts. */
export const isMovedLate = ({ place, sent }: CadMovedTooLate) =>
  sent === undefined || place.some((value, at) => value !== sent.place[at]);
/** Somebody changed what it is held to after it was sent. */
export const isHeldLate = ({ hold, sent, mateChange }: CadMovedTooLate) =>
  mateChange !== undefined ||
  (sent !== undefined && JSON.stringify(hold ?? null) !== JSON.stringify(sent.hold));
