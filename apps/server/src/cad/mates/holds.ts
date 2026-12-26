import type { CadAssembly, CadAssemblyPiece, CadMateFeature, CadMates } from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";

type Path = ReadonlyArray<string>;
export type Mate = Extract<CadMateFeature, { readonly _tag: "mate" }>;

/** Of a mate, whichever copy of its assembly it is in. */
export const mateId = ({ owner, id }: Pick<CadMateFeature, "owner" | "id">) =>
  pieceId([...owner, id]);

/** The pieces that a mate, a group or another feature names. */
export const namedBy = (feature: CadMateFeature): ReadonlyArray<Path> => {
  switch (feature._tag) {
    case "mate":
      return feature.ends.map(({ path }) => path);
    case "group":
      return feature.members;
    case "relation":
      return [];
    case "other":
      return feature.names ?? [];
  }
};

/** Parts that fastened mates and groups keep together. */
export interface Body {
  readonly parts: ReadonlyArray<CadAssemblyPiece>;
  /** Those of them whose state Onshape does not say. Without them it may fall apart. */
  readonly unconfirmed: ReadonlyArray<CadMateFeature>;
}
/** A mate that lets its two sides move against each other, if nothing else stops them. */
export interface Joint {
  readonly mate: Mate;
  /** Null for a side that is no listed part: the assembly itself, a group as a whole, a sketch. */
  readonly bodies: readonly [Body | null, Body | null];
}
/** Whether mates lead to something fixed. `unconfirmed` when that rests on one whose state is not known. */
export type Grounding = "fixed" | "leads-to-fixed" | "unconfirmed" | "none-found";

export interface Holds {
  readonly bodies: ReadonlyArray<Body>;
  readonly joints: ReadonlyArray<Joint>;
  readonly bodyOf: (path: Path) => Body | null;
  readonly groundingOf: (path: Path) => Grounding;
  /** That no mate, no group and nothing fixed names them, also not a group they are in. A whole group counts once. */
  readonly unnamed: ReadonlyArray<CadAssemblyPiece>;
  /** Those that nothing names, and of which that cannot be said for sure. */
  readonly unsure: ReadonlyArray<CadAssemblyPiece>;
}

/** Sets of things that belong together. */
const makeSets = () => {
  const above = new Map<string, string>();
  const find = (id: string): string => {
    let top = id;
    for (let next = above.get(top); next !== undefined; next = above.get(top)) top = next;
    // So that the next one finds it at once.
    for (let at = id; at !== top;) {
      const next = above.get(at)!;
      above.set(at, top);
      at = next;
    }
    return top;
  };
  const join = (one: string, other: string) => {
    const [a, b] = [find(one), find(other)];
    if (a !== b) above.set(a, b);
  };
  return { find, join };
};

const around = (path: Path) => path.map((_, depth) => pieceId(path.slice(0, depth + 1)));
const isActive = ({ isOff, state }: CadMateFeature) => !isOff && state !== "broken";

/**
 * What the mates of an assembly come to. It explains them, and proves nothing: no motion is tried, a second mate
 * can stop what one allows, and Onshape does not say which groups somebody locked.
 */
export const holdsOf = ({
  pieces,
  mates,
}: Pick<CadAssembly, "pieces"> & { readonly mates: CadMates }): Holds => {
  const byId = new Map(pieces.map((piece) => [pieceId(piece.path), piece]));
  const parts = pieces.filter(({ kind, state }) => kind === "part" && state !== "suppressed");
  /** Onshape lets a mate rest while one of its pieces is switched off, or a group around it. */
  const isOffAt = (path: Path) => around(path).some((id) => byId.get(id)?.state === "suppressed");
  const active = mates.features.filter(
    (feature) => isActive(feature) && !(feature._tag === "mate" && namedBy(feature).some(isOffAt)),
  );
  const partsIn = (path: Path) => {
    const id = pieceId(path);
    return byId.get(id)?.kind === "group"
      ? parts.filter((part) => part.path.length > path.length && around(part.path).includes(id))
      : [];
  };

  const together = makeSets();
  const holding = active.filter(
    (feature) =>
      feature._tag === "group" || (feature._tag === "mate" && feature.kind === "fastened"),
  );
  for (const feature of holding) {
    const members = namedBy(feature).filter((path) => !isOffAt(path));
    // Only a group that is stiff in itself can be a member, so all that is in it comes along.
    const all = members.flatMap((path) =>
      feature._tag === "group" ? [path, ...partsIn(path).map((part) => part.path)] : [path],
    );
    for (const path of all) together.join(pieceId(all[0]!), pieceId(path));
  }
  const byBody = Map.groupBy(parts, ({ path }) => together.find(pieceId(path)));
  const unconfirmedIn = Map.groupBy(
    holding.filter(({ state }) => state === "unknown"),
    (feature) => together.find(pieceId(namedBy(feature)[0] ?? [])),
  );
  const bodies = new Map(
    [...byBody].map(([key, inIt]): [string, Body] => [
      key,
      { parts: inIt, unconfirmed: unconfirmedIn.get(key) ?? [] },
    ]),
  );
  const isPart = new Set(parts.map(({ path }) => pieceId(path)));
  const bodyOf = (path: Path) =>
    isPart.has(pieceId(path)) ? (bodies.get(together.find(pieceId(path))) ?? null) : null;

  const joints = active.flatMap((mate): ReadonlyArray<Joint> =>
    mate._tag === "mate" && mate.kind !== "fastened"
      ? [{ mate, bodies: [bodyOf(mate.ends[0].path), bodyOf(mate.ends[1].path)] }]
      : [],
  );

  const isFixed = new Set(mates.fixed.map(pieceId));
  /** Once with everything that is on, and once with only what Onshape calls fine. */
  const leadsToFixed = (features: ReadonlyArray<CadMateFeature>) => {
    const linked = makeSets();
    const origin = pieceId([]);
    for (const id of isFixed) linked.join(id, origin);
    for (const feature of features) {
      if (feature._tag === "relation" || feature._tag === "other") continue;
      const named = namedBy(feature).filter((path) => !isOffAt(path));
      const all = named.flatMap((path) =>
        feature._tag === "group" ? [path, ...partsIn(path).map((part) => part.path)] : [path],
      );
      for (const path of all) linked.join(pieceId(all[0]!), pieceId(path));
    }
    return (path: Path) => linked.find(pieceId(path)) === linked.find(origin);
  };
  const leads = leadsToFixed(active);
  const surelyLeads = leadsToFixed(active.filter(({ state }) => state !== "unknown"));
  const groundingOf = (path: Path): Grounding =>
    isFixed.has(pieceId(path))
      ? "fixed"
      : surelyLeads(path)
        ? "leads-to-fixed"
        : leads(path)
          ? "unconfirmed"
          : "none-found";

  const isNamed = new Set(active.flatMap(namedBy).map(pieceId));
  /** Groups of which something outside of them holds a piece. What else is in them may move with it or not. */
  const isHeldInside = new Set(
    active.flatMap((feature) =>
      namedBy(feature).flatMap((path) => around(path).slice(feature.owner.length, -1)),
    ),
  );
  const isCopy = new Set(
    mates.patterns.flatMap(({ from }) => from.flatMap(({ copies }) => copies.map(pieceId))),
  );
  const mayBeFixed = new Set(mates.notKnown.fixed.map(pieceId));
  const isOwnerUnknown = new Set(mates.notKnown.owners.map(pieceId));
  const unnamed: Array<CadAssemblyPiece> = [];
  const unsure: Array<CadAssemblyPiece> = [];
  const isListed = new Set<string>();
  for (const piece of pieces) {
    const ids = around(piece.path);
    const [id] = ids.slice(-1);
    if (id === undefined || isOffAt(piece.path)) continue;
    // Said of the group already.
    if (ids.some((one) => isListed.has(one))) continue;
    const isHeld = ids.some((one) => isNamed.has(one) || isFixed.has(one));
    if (isHeld || (piece.kind === "group" && isHeldInside.has(id))) continue;
    isListed.add(id);
    const isUnsure =
      (piece.kind === "part" && piece.transform === null) ||
      isOwnerUnknown.has(pieceId([])) ||
      ids.some(
        (one) =>
          isOwnerUnknown.has(one) ||
          isCopy.has(one) ||
          mayBeFixed.has(one) ||
          isHeldInside.has(one),
      );
    (isUnsure ? unsure : unnamed).push(piece);
  }
  return { bodies: [...bodies.values()], joints, bodyOf, groundingOf, unnamed, unsure };
};
