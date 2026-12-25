import type { CadAssemblyPiece } from "@t3tools/contracts";

/** Names one piece of an assembly, also as the part of a robot's model file. Onshape's ids have no spaces. */
export const pieceId = (path: CadAssemblyPiece["path"]) => path.join(" ");

/** Two 4x4 transforms as one, both column by column: first `inner`, then `outer`. */
export const combined = (outer: ReadonlyArray<number>, inner: ReadonlyArray<number>) =>
  Array.from({ length: 16 }, (_, at) => {
    const column = at - (at % 4);
    return [0, 1, 2, 3].reduce((sum, k) => sum + outer[k * 4 + (at % 4)]! * inner[column + k]!, 0);
  });

const MAX_NAME = 80;
/**
 * A name from the document in a line for an agent. As JSON, so that none can end its quotes or its line
 * and pass for something that Weaver says.
 */
export const quotedName = (name: string) =>
  JSON.stringify(
    name.length > MAX_NAME
      ? `${name.slice(0, MAX_NAME - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
      : name,
  )
    // Line breaks too, and JSON leaves them as they are.
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
