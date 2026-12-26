import type { CadAssembly, CadAssemblyPiece, CadMateFeature, CadMates } from "@t3tools/contracts";
import { pieceId } from "./cadAssembly.ts";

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

/** The ids of the groups that a piece is in, the outermost first, and its own. */
export const around = (path: Path) => path.map((_, depth) => pieceId(path.slice(0, depth + 1)));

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
  /** Those that are on, not broken, and not to a piece that is switched off or gone. */
  readonly active: ReadonlyArray<CadMateFeature>;
  readonly bodies: ReadonlyArray<Body>;
  readonly joints: ReadonlyArray<Joint>;
  readonly bodyOf: (path: Path) => Body | null;
  readonly groundingOf: (path: Path) => Grounding;
  /**
   * Pieces that nothing fixed and no active mate names, also not a group they are in. A whole group counts
   * once. `resting` are those that others name, which are off or broken, and `unsure` those of which
   * Onshape did not say enough.
   */
  readonly unnamed: ReadonlyArray<CadAssemblyPiece>;
  readonly resting: ReadonlyArray<CadAssemblyPiece>;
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
  const join = (ids: ReadonlyArray<string>) => {
    for (const id of ids) {
      const [a, b] = [find(ids[0]!), find(id)];
      if (a !== b) above.set(b, a);
    }
  };
  return { find, join };
};

/**
 * What the mates of an assembly come to. It explains them, and proves nothing: no motion is tried, a second mate
 * can stop what one allows, and Onshape does not say which groups somebody locked.
 */
export const holdsOf = ({
  pieces,
  mates,
}: Pick<CadAssembly, "pieces"> & { readonly mates: CadMates }): Holds => {
  const parts: Array<CadAssemblyPiece> = [];
  /** Switched off, or its part is gone. Neither can hold anything. */
  const isAway = new Set<string>();
  /** The parts in each group, however deep. */
  const partsIn = new Map<string, Array<string>>();
  for (const piece of pieces) {
    const ids = around(piece.path);
    const id = ids.pop()!;
    if (piece.state === "suppressed" || piece.state === "lost") isAway.add(id);
    else if (piece.kind === "part") {
      parts.push(piece);
      for (const group of ids) {
        const inside = partsIn.get(group);
        if (inside) inside.push(id);
        else partsIn.set(group, [id]);
      }
    }
  }
  const isOffAt = (path: Path) => around(path).some((id) => isAway.has(id));
  /** Onshape lets a mate rest while one of its pieces is away, or a group around it. A group goes on without it. */
  const isActive = (feature: CadMateFeature) =>
    !feature.isOff &&
    feature.state !== "broken" &&
    !(feature._tag === "mate" && namedBy(feature).some(isOffAt)) &&
    // One that is left alone in its group is held to nothing.
    !(feature._tag === "group" && feature.members.filter((path) => !isOffAt(path)).length < 2);
  const active = mates.features.filter(isActive);
  /** What each of them connects, whichever way. */
  const links = active.flatMap((feature) => {
    if (feature._tag !== "mate" && feature._tag !== "group") return [];
    const ids = namedBy(feature)
      .filter((path) => !isOffAt(path))
      // Only a group that is stiff in itself can be a member, so all that is in it comes along.
      .flatMap((path) => {
        const id = pieceId(path);
        return feature._tag === "group" ? [id, ...(partsIn.get(id) ?? [])] : [id];
      });
    return ids.length === 0 ? [] : [{ feature, ids }];
  });

  const together = makeSets();
  const holding = links.filter(
    ({ feature }) =>
      feature._tag === "group" || (feature._tag === "mate" && feature.kind === "fastened"),
  );
  for (const { ids } of holding) together.join(ids);
  const unconfirmedIn = Map.groupBy(
    holding.filter(({ feature }) => feature.state === "unknown"),
    ({ ids }) => together.find(ids[0]!),
  );
  const isPart = new Set(parts.map(({ path }) => pieceId(path)));
  const bodies = new Map(
    [...Map.groupBy(parts, ({ path }) => together.find(pieceId(path)))].map(
      ([key, inIt]): [string, Body] => [
        key,
        { parts: inIt, unconfirmed: (unconfirmedIn.get(key) ?? []).map(({ feature }) => feature) },
      ],
    ),
  );
  const bodyOf = (path: Path) =>
    isPart.has(pieceId(path)) ? (bodies.get(together.find(pieceId(path))) ?? null) : null;
  const joints = active.flatMap((mate): ReadonlyArray<Joint> =>
    mate._tag === "mate" && mate.kind !== "fastened"
      ? [{ mate, bodies: [bodyOf(mate.ends[0].path), bodyOf(mate.ends[1].path)] }]
      : [],
  );

  const isFixed = new Set(mates.fixed.map(pieceId));
  const origin = pieceId([]);
  /** Once with everything that is active, and once with only what Onshape calls fine. */
  const leadsToFixed = (some: typeof links) => {
    const linked = makeSets();
    linked.join([origin, ...isFixed]);
    for (const { ids } of some) linked.join(ids);
    return (path: Path) => linked.find(pieceId(path)) === linked.find(origin);
  };
  const leads = leadsToFixed(links);
  const surelyLeads = leadsToFixed(links.filter(({ feature }) => feature.state !== "unknown"));
  const groundingOf = (path: Path): Grounding =>
    isFixed.has(pieceId(path))
      ? "fixed"
      : surelyLeads(path)
        ? "leads-to-fixed"
        : leads(path)
          ? "unconfirmed"
          : "none-found";

  const isNamed = new Set(active.flatMap(namedBy).map(pieceId));
  const isNamedAtAll = new Set(mates.features.flatMap(namedBy).map(pieceId));
  /** Groups of which something outside of them holds a piece. What else is in them may move with it or not. */
  const isHeldInside = new Set(
    active.flatMap((feature) =>
      namedBy(feature).flatMap((path) => around(path).slice(feature.owner.length, -1)),
    ),
  );
  const isUnsure = new Set([
    ...mates.patterns.flatMap(({ from }) => from.flatMap(({ copies }) => copies.map(pieceId))),
    ...mates.notKnown.fixed.map(pieceId),
    ...mates.notKnown.owners.map(pieceId),
    ...isHeldInside,
  ]);
  const unnamed: Array<CadAssemblyPiece> = [];
  const resting: Array<CadAssemblyPiece> = [];
  const unsure: Array<CadAssemblyPiece> = [];
  const isListed = new Set<string>();
  for (const piece of pieces) {
    const ids = around(piece.path);
    const id = pieceId(piece.path);
    if (ids.some((one) => isAway.has(one) || isNamed.has(one) || isFixed.has(one))) continue;
    // Said of the group already.
    if (ids.some((one) => isListed.has(one))) continue;
    if (piece.kind === "group" && isHeldInside.has(id)) continue;
    isListed.add(id);
    const isKnown =
      !isUnsure.has(origin) &&
      !ids.some((one) => isUnsure.has(one)) &&
      (piece.kind === "group" || piece.transform !== null);
    (!isKnown ? unsure : ids.some((one) => isNamedAtAll.has(one)) ? resting : unnamed).push(piece);
  }
  return {
    active,
    bodies: [...bodies.values()],
    joints,
    bodyOf,
    groundingOf,
    unnamed,
    resting,
    unsure,
  };
};
