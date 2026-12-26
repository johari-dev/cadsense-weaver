import type {
  CadAssembly,
  CadAssemblyPiece,
  CadMateFeature,
  CadMateKind,
  CadMates,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { around, type Holds, holdsOf, type Mate, mateId, namedBy } from "@t3tools/shared/cadHolds";

import { nameAmong, withoutNumber } from "./robotRows";

/** Of what is listed in one sentence. */
export const MOST_NAMES = 5;

/** What is at the other side of a mate. Something `unlisted` is a sketch, or a surface. */
export type OtherSide =
  | { readonly _tag: "piece"; readonly name: string }
  | { readonly _tag: "origin" }
  /** Of the module that has the mate. */
  | { readonly _tag: "group-origin"; readonly name: string }
  | { readonly _tag: "unlisted" };
/** What some mates of the same kind do. `isSure` when Onshape says that they work. */
interface Doing {
  readonly to: OtherSide;
  readonly names: ReadonlyArray<string>;
  readonly isSure: boolean;
}

/** One thing to say about what holds a part. Nothing of it was tried. */
export type MateLine = {
  /** Tells it from the others of the part, also after a sync. */
  readonly key: string;
} & (
  | ({
      /** The other parts that it is about. */
      readonly ids: ReadonlyArray<string>;
    } & (
      | {
          /** Named by the part itself, and not switched off. */
          readonly _tag: "trouble";
          readonly state: "broken" | "warning";
          readonly names: ReadonlyArray<string>;
        }
      /** What the part, with all that is held with it, can do against something else. */
      | ({ readonly _tag: "joint"; readonly kind: Exclude<CadMateKind, "fastened"> } & Doing)
      /** Fastened to something that is no part: the origin, a sketch, a group as a whole. */
      | ({ readonly _tag: "attached" } & Doing)
      | { readonly _tag: "held"; readonly isSure: boolean }
    ))
  | { readonly _tag: "fixed" }
  /** Only the group that it is in has a mate. */
  | { readonly _tag: "around"; readonly name: string }
  /** `resting` has only mates that are off, broken or waiting for a part that is off. */
  | { readonly _tag: "no-mate" | "resting" | "not-known" | "not-read" }
);

/** Kept for as long as the mates are, because a robot's status changes with every shape and they do not. */
const known = new WeakMap<
  CadMates,
  {
    readonly of: CadAssembly["pieces"];
    readonly holds: Holds;
    readonly byId: ReadonlyMap<string, CadAssemblyPiece>;
  }
>();
const knownOf = (pieces: CadAssembly["pieces"], mates: CadMates) => {
  const before = known.get(mates);
  if (before?.of === pieces) return before;
  const byId = new Map(pieces.map((piece) => [pieceId(piece.path), piece]));
  const now = { of: pieces, holds: holdsOf({ pieces, mates }), byId };
  known.set(mates, now);
  return now;
};

const idOf = ({ path }: Pick<CadAssemblyPiece, "path">) => pieceId(path);
const idsOf = (pieces: ReadonlyArray<CadAssemblyPiece>) => pieces.map(idOf);
/** The parts themselves, and all that are in the groups. One whose part is gone holds nothing any more. */
const partsOf = (
  { pieces }: Pick<CadAssembly, "pieces">,
  paths: ReadonlyArray<CadAssemblyPiece["path"]>,
) => {
  const wanted = new Set(paths.map(pieceId));
  return idsOf(
    pieces.filter(
      ({ kind, state, path }) =>
        kind === "part" &&
        state !== "suppressed" &&
        state !== "lost" &&
        around(path).some((id) => wanted.has(id)),
    ),
  );
};
/** The pieces that it names. A mate with its own assembly's origin has the path of that one there. */
const piecesOf = (feature: CadMateFeature) =>
  namedBy(feature).filter((path) => pieceId(path) !== pieceId(feature.owner));

/** What holds one part of the assembly, the most serious first. Empty for one that is off, or gone. */
export const linesOfPart = (
  assembly: Pick<CadAssembly, "pieces" | "mates">,
  piece: CadAssemblyPiece,
): ReadonlyArray<MateLine> => {
  const { pieces, mates } = assembly;
  if (piece.kind === "group" || piece.state === "suppressed" || piece.state === "lost") return [];
  if (mates === undefined) return [{ _tag: "not-read", key: "not-read" }];
  const { holds, byId } = knownOf(pieces, mates);
  const id = idOf(piece);
  const ids = around(piece.path);
  const isThis = (path: CadAssemblyPiece["path"]) => pieceId(path) === id;
  const without = (some: ReadonlyArray<string>) => some.filter((one) => one !== id);
  const own = mates.features.filter((feature) => !feature.isOff && namedBy(feature).some(isThis));
  const trouble = (["broken", "warning"] as const).flatMap((state): ReadonlyArray<MateLine> => {
    const some = own.filter((feature) => feature.state === state);
    const names = some.map(({ name }) => name);
    const others = without(partsOf(assembly, some.flatMap(piecesOf)));
    return names.length === 0 ? [] : [{ _tag: "trouble", key: state, state, names, ids: others }];
  });

  const body = holds.bodyOf(piece.path);
  /** What it does against each other side, by that one's place in the assembly. */
  const doing = new Map<string, Extract<MateLine, { readonly _tag: "joint" | "attached" }>>();
  const note = ({ kind, name: mate, state, owner, ends }: Mate, there: 0 | 1) => {
    const { path } = ends[there];
    const other = byId.get(pieceId(path));
    const isOrigin = pieceId(path) === pieceId(owner);
    const name = other && nameAmong(pieces, other);
    const to: OtherSide =
      path.length === 0
        ? { _tag: "origin" }
        : name === undefined
          ? { _tag: "unlisted" }
          : { _tag: isOrigin ? "group-origin" : "piece", name };
    const key = `${kind} ${pieceId(path)}`;
    const same = doing.get(key);
    const common = {
      key,
      to,
      names: [...(same?.names ?? []), mate],
      isSure: state !== "unknown" && (same?.isSure ?? true),
    };
    // Of a part all that hangs on it, and of a group all that is in it.
    const body = holds.bodyOf(path);
    const others = isOrigin ? [] : without(body ? idsOf(body.parts) : partsOf(assembly, [path]));
    doing.set(
      key,
      kind === "fastened"
        ? { _tag: "attached", ...common, ids: others }
        : { _tag: "joint", kind, ...common, ids: others },
    );
  };
  for (const { mate, bodies } of holds.joints) {
    const here = bodies.indexOf(body);
    // Of another body, or both sides are held together in some other way.
    if (body !== null && here !== -1 && bodies[0] !== bodies[1]) note(mate, here === 0 ? 1 : 0);
  }
  for (const feature of holds.active) {
    if (feature._tag !== "mate" || feature.kind !== "fastened") continue;
    const here = feature.ends.findIndex(({ path }) => isThis(path));
    const there = here === 0 ? 1 : 0;
    // With a listed part it is one body, which is said of all of it at once.
    if (here !== -1 && holds.bodyOf(feature.ends[there].path) === null) note(feature, there);
  }
  /** The names of a piece and of the groups around it, the outermost first. */
  const chainOf = ({ key }: MateLine) =>
    around(pathIn(key).split(" ")).flatMap((one) => {
      const found = byId.get(one);
      return found ? [nameAmong(pieces, found)] : [];
    });
  /** Of those with one name: as many of the groups around each as it takes to tell them apart, by their place. */
  const longNames = new Map<string, string>();
  const alike = Map.groupBy(doing.values(), ({ to }) => (to._tag === "piece" ? to.name : null));
  for (const [name, same] of alike) {
    const chains = new Map(same.map((one) => [pathIn(one.key), chainOf(one)]));
    if (name === null || chains.size < 2) continue;
    const most = Math.max(...[...chains.values()].map((chain) => chain.length));
    for (let length = 1; length <= most; length += 1) {
      const names = [...chains].map(
        ([path, chain]) => [path, chain.slice(-length).join(" / ")] as const,
      );
      const isEnough = new Set(names.map(([, one]) => one)).size === chains.size;
      if (!isEnough && length < most) continue;
      for (const [path, one] of names) longNames.set(path, one);
      break;
    }
  }
  const told = [...doing.values()].map((line) => {
    const name = longNames.get(pathIn(line.key));
    return line.to._tag === "piece" && name !== undefined
      ? { ...line, to: { ...line.to, name } }
      : line;
  });
  const others = without(idsOf(body?.parts ?? []));
  const holding: ReadonlyArray<MateLine> = [
    ...told.toSorted((one, other) => (one._tag === other._tag ? 0 : one._tag === "joint" ? -1 : 1)),
    ...(others.length === 0
      ? []
      : [
          {
            _tag: "held",
            key: "held",
            ids: others,
            isSure: body?.unconfirmed.length === 0,
          } as const,
        ]),
    ...(holds.groundingOf(piece.path) === "fixed"
      ? [{ _tag: "fixed", key: "fixed" } as const]
      : []),
  ];
  if (trouble.length + holding.length > 0) return [...trouble, ...holding];

  // Of the part itself. What is only said of the group around it is not known of what is in there.
  const isIn = (some: ReadonlyArray<CadAssemblyPiece>) => some.some(({ path }) => isThis(path));
  if (isIn(holds.unnamed)) return [{ _tag: "no-mate", key: "no-mate" }];
  if (isIn(holds.resting)) return [{ _tag: "resting", key: "resting" }];
  const isNamed = new Set(holds.active.flatMap(piecesOf).map(pieceId));
  const group = pieces.findLast(
    (one) => one.kind === "group" && ids.includes(idOf(one)) && isNamed.has(idOf(one)),
  );
  return group !== undefined && !isNamed.has(id)
    ? [{ _tag: "around", key: "around", name: nameAmong(pieces, group) }]
    : // Such as something of a kind that Weaver does not know, which names it.
      [{ _tag: "not-known", key: "not-known" }];
};
/** Of the key of a joint, whose kind has no space in it. */
const pathIn = (key: string) => key.slice(key.indexOf(" ") + 1);

export interface MateFinding {
  readonly _tag: "broken" | "warning" | "no-mate" | "resting" | "not-known";
  /** The first few, of the mates for the first two, and of the parts and groups for the others. */
  readonly names: ReadonlyArray<string>;
  /** Of all the names, where several of one part are one, such as "4 × Bolt". */
  readonly count: number;
  readonly ids: ReadonlyArray<string>;
}
/**
 * What about the mates of a whole assembly somebody may want to look at. What is only not known, such as every copy
 * that a pattern made, is no reason to say anything by itself. Nor is an assembly in which nobody uses mates.
 */
export const findingsOf = (
  assembly: Pick<CadAssembly, "pieces" | "mates">,
): {
  /** How many of the findings are a reason to look. */
  readonly toLookAt: number;
  readonly findings: ReadonlyArray<MateFinding>;
} => {
  const { pieces, mates } = assembly;
  if (mates === undefined || (mates.features.length === 0 && mates.fixed.length === 0))
    return { toLookAt: 0, findings: [] };
  const { unnamed, resting, unsure } = knownOf(pieces, mates).holds;
  const mateById = new Map(mates.features.map((feature) => [mateId(feature), feature]));
  const inState = (state: "broken" | "warning"): MateFinding => {
    const some = mates.features.filter((feature) => !feature.isOff && feature.state === state);
    const named = some.flatMap((feature) =>
      feature._tag === "relation"
        ? feature.mates.flatMap((one) => {
            const mate = mateById.get(mateId(one));
            return mate ? piecesOf(mate) : [];
          })
        : piecesOf(feature),
    );
    return {
      _tag: state,
      names: some.slice(0, MOST_NAMES).map(({ name }) => name),
      count: some.length,
      ids: partsOf(assembly, named),
    };
  };
  const of = (
    _tag: "no-mate" | "resting" | "not-known",
    all: ReadonlyArray<CadAssemblyPiece>,
  ): MateFinding => {
    // One whose part is gone has a warning of its own.
    const some = all.filter(({ state }) => state !== "lost");
    const alike = [...Map.groupBy(some, ({ name }) => withoutNumber(name))];
    const names = alike
      .slice(0, MOST_NAMES)
      .map(([name, same]) =>
        same.length === 1 ? nameAmong(pieces, same[0]!) : `${same.length} × ${name}`,
      );
    const paths = some.map(({ path }) => path);
    return { _tag, names, count: alike.length, ids: partsOf(assembly, paths) };
  };
  const findings = [
    inState("broken"),
    inState("warning"),
    of("no-mate", unnamed),
    of("resting", resting),
    of("not-known", unsure),
  ].filter(({ count }) => count > 0);
  return { toLookAt: findings.filter(({ _tag }) => _tag !== "not-known").length, findings };
};
