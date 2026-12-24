import type { CadAssemblyPiece } from "@t3tools/contracts";

/** Names one piece of an assembly, also as the part of a robot's model file. Onshape's ids have no spaces. */
export const pieceId = (path: CadAssemblyPiece["path"]) => path.join(" ");
