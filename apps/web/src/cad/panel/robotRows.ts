import type { CadAssembly, CadAssemblyPiece, CadAssemblyStatus } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";

/** From so many on, the same part in one group is one row with a number. */
const ALIKE = 3;

/** One piece, or several of the same part. */
export interface RobotRow {
  /** Of its first piece. */
  readonly id: string;
  readonly name: string;
  readonly depth: number;
  readonly piece: CadAssemblyPiece;
  /** The parts that a click lights up: the piece itself, those alike, or all that are in the group. */
  readonly partIds: ReadonlyArray<string>;
  /** Whether its group is open, null for a part. */
  readonly isOpen: boolean | null;
}

interface Node {
  readonly id: string;
  readonly piece: CadAssemblyPiece;
  readonly inside: Array<Node>;
}

export const withoutNumber = (name: string) => name.replace(/ <\d+>$/, "");
/** Two pieces with the same key can stand in one row. A piece without a shape stands alone. */
const kindOf = ({ kind, state, shape, name }: CadAssemblyPiece) =>
  kind === "part" && shape !== null
    ? JSON.stringify([state, shape.source, shape.partId, withoutNumber(name)])
    : null;

export const countParts = ({ pieces }: Pick<CadAssembly, "pieces">) =>
  pieces.filter(({ kind, state }) => kind === "part" && state !== "suppressed").length;

const treeOf = (pieces: CadAssembly["pieces"]) => {
  const top: Array<Node> = [];
  const nodes = new Map<string, Node>();
  for (const piece of pieces) {
    const node: Node = { id: pieceId(piece.path), piece, inside: [] };
    nodes.set(node.id, node);
    (nodes.get(pieceId(piece.path.slice(0, -1)))?.inside ?? top).push(node);
  }
  return top;
};
/** Kept for as long as the pieces are: a robot's status changes with every shape, and its tree does not. */
const trees = new WeakMap<CadAssembly["pieces"], ReadonlyArray<Node>>();
const treeFor = (pieces: CadAssembly["pieces"]) => {
  const known = trees.get(pieces) ?? treeOf(pieces);
  trees.set(pieces, known);
  return known;
};
const partsIn = ({ id, piece, inside }: Node): ReadonlyArray<string> =>
  piece.kind === "part" ? [id] : inside.flatMap(partsIn);

/**
 * The list as it is to be drawn. With `search`, only parts whose name has it, and the groups they are in,
 * all open.
 */
export function robotRows(
  { pieces }: Pick<CadAssembly, "pieces">,
  opened: ReadonlySet<string>,
  search: string,
): ReadonlyArray<RobotRow> {
  const wanted = search.trim().toLowerCase();
  const isNamed = ({ piece }: Node) => piece.name.toLowerCase().includes(wanted);
  const hasFound = ({ inside }: Node): boolean =>
    inside.some((node) => isNamed(node) || hasFound(node));

  /** `isAll` in a group that the search itself names, whose parts can have any name. */
  const rowsOf = (
    nodes: ReadonlyArray<Node>,
    depth: number,
    isAll: boolean,
  ): ReadonlyArray<RobotRow> => {
    const visible = nodes.filter((node) => isAll || isNamed(node) || hasFound(node));
    const alike = Map.groupBy(visible, ({ piece }) => kindOf(piece));
    const names = Map.groupBy(nodes, ({ piece }) => withoutNumber(piece.name));
    return visible.flatMap((node): ReadonlyArray<RobotRow> => {
      const { id, piece, inside } = node;
      const same = (kindOf(piece) !== null && alike.get(kindOf(piece))) || [node];
      const isOneRow = same.length >= ALIKE;
      if (isOneRow && same[0] !== node) return [];
      const isAlone = isOneRow || names.get(withoutNumber(piece.name))?.length === 1;
      const isGroup = piece.kind === "group";
      const isOpen = isGroup ? opened.has(id) || (!isAll && hasFound(node)) : null;
      const row: RobotRow = {
        id,
        name: isAlone ? withoutNumber(piece.name) : piece.name,
        depth,
        piece,
        partIds: isOneRow ? same.map((one) => one.id) : partsIn(node),
        isOpen,
      };
      return [row, ...(isOpen ? rowsOf(inside, depth + 1, isAll || isNamed(node)) : [])];
    });
  };
  return rowsOf(treeFor(pieces), 0, wanted === "");
}

/** The names in each group that differ only in their numbers. Kept like the trees, because a list asks for hundreds. */
const names = new WeakMap<ReadonlyArray<CadAssemblyPiece>, ReadonlyMap<string, Set<string>>>();
const namesFor = (pieces: ReadonlyArray<CadAssemblyPiece>) => {
  const known = names.get(pieces);
  if (known !== undefined) return known;
  const found = new Map<string, Set<string>>();
  for (const { name, path } of pieces) {
    const key = `${pieceId(path.slice(0, -1))} ${withoutNumber(name)}`;
    const same = found.get(key);
    if (same) same.add(name);
    else found.set(key, new Set([name]));
  }
  names.set(pieces, found);
  return found;
};

/** A piece's name as in the list, which has its number only among others of that name. */
export const nameAmong = (
  pieces: ReadonlyArray<CadAssemblyPiece>,
  { name, path }: CadAssemblyPiece,
) => {
  const short = withoutNumber(name);
  const others = namesFor(pieces).get(`${pieceId(path.slice(0, -1))} ${short}`);
  const isAlone = others === undefined || [...others].every((other) => other === name);
  return isAlone ? short : name;
};

/** Where its Part Studio can be changed: in the robot's own workspace. Null for a part from elsewhere. */
export const studioOf = ({ ref, sources }: CadAssembly, { shape }: CadAssemblyPiece) => {
  const source = shape && sources[shape.source];
  if (!source || source.versionId !== null || source.documentId !== ref.documentId) return null;
  const { documentId, workspaceId } = ref;
  return { documentId, workspaceId, elementId: source.elementId };
};

/** The group a piece is in, undefined at the top. */
export const groupOf = ({ pieces }: CadAssembly, { path }: CadAssemblyPiece) => {
  const around = pieceId(path.slice(0, -1));
  return pieces.find((piece) => pieceId(piece.path) === around);
};

/** What is picked, when that is one part or several of the same. Null for anything else. */
export const pickedPart = ({ pieces }: CadAssembly, lit: ReadonlyArray<string>) => {
  const wanted = new Set(lit);
  const picked = pieces.filter(({ path }) => wanted.has(pieceId(path)));
  const [piece] = picked;
  const isSame = ({ shape }: CadAssemblyPiece) =>
    shape !== null && shape.source === piece?.shape?.source && shape.partId === piece.shape.partId;
  if (piece === undefined || (picked.length > 1 && !picked.every(isSame))) return null;
  const around = pieceId(piece.path.slice(0, -1));
  return {
    piece,
    ids: picked.map(({ path }) => pieceId(path)),
    /** All in one group. */
    isTogether: picked.every(({ path }) => pieceId(path.slice(0, -1)) === around),
  };
};
export type PickedPart = NonNullable<ReturnType<typeof pickedPart>>;

/** The ids of the groups a piece is in, the outermost first. */
export const groupsAround = (id: string) => {
  const path = id.split(" ");
  return path.slice(1).map((_, at) => pieceId(path.slice(0, at + 1)));
};

/** What there is to say about how a piece is drawn, null when it is on screen like any other. */
export type PieceNote =
  | "loading"
  | "failed"
  | "no-shape"
  | "lost"
  | "unreadable"
  | "hidden"
  | "suppressed"
  /** A new part that the draft does not make now. */
  | "unbuilt";
export function noteOf(
  { path, state, shape }: CadAssemblyPiece,
  {
    shapes,
    robot,
    revision,
    isLoading,
  }: Pick<CadAssemblyStatus, "shapes" | "robot" | "revision" | "isLoading">,
): PieceNote | null {
  if (state === "lost" || state === "unreadable" || state === "suppressed") return state;
  const loaded = shape && shapes[shape.source];
  if (loaded === "failed") return "failed";
  // While shapes are to be confirmed, an older one can be what lacks the part.
  const isMissing =
    robot?.revision === revision && !robot.isUnconfirmed && robot.missing.includes(pieceId(path));
  if (loaded === "empty" || isMissing) return "no-shape";
  if (state === "hidden") return state;
  if (loaded !== "waiting") return null;
  // Once the reading was stopped, nothing more comes by itself.
  return isLoading ? "loading" : "failed";
}

/** The ids of the parts that belong on screen, and are not there because Onshape gave no shape for them. */
export const shapelessParts = ({ pieces }: CadAssembly, status: CadAssemblyStatus) =>
  pieces.flatMap((piece) =>
    piece.kind === "part" && piece.state === "shown" && noteOf(piece, status) === "no-shape"
      ? pieceId(piece.path)
      : [],
  );
