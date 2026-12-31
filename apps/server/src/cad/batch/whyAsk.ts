import type {
  CadAskReason,
  CadBatchState,
  CadFeatureProblem,
  CadPlan,
  CadShapeCheck,
} from "@t3tools/contracts";

type Checked = Extract<CadBatchState, { readonly _tag: "ready-to-merge" }>;
type NotCompared = Extract<CadShapeCheck, { readonly _tag: "not-compared" }>["reason"];

/** Fails to compile with a field that nobody has decided about here, and is false for one from a later version. */
const hasNoMore = (rest: Record<string, never>) => Object.keys(rest).length === 0;

/** Onshape built all of it, and only the comparison with the preview is missing. That is said afterwards. */
const PASSED_OVER: ReadonlySet<NotCompared> = new Set([
  "not-built-here",
  "no-shape",
  "out-of-time",
  "copy-changed",
]);

/** What the batch itself knows beside what its check found. */
interface Around {
  /** Onshape decides itself where a hole lands, which the panel otherwise looks at beside the card. */
  readonly hasNewHole: boolean;
  /** Every write on the branch is proven to be Weaver's own. */
  readonly isBranchOwn: boolean;
  /** Somebody has changed the document since the user's last sync. */
  readonly isMainNewer: boolean;
  /** A part that Onshape had before gets a name or a color, which somebody can have changed there too. */
  readonly namesOldPart: boolean;
}

/**
 * The most serious thing in a check that the user has to decide, null when there is none, so that a merge they
 * agreed to before it can go on. It passes over only what it knows: anything else is a reason to ask.
 */
export const whyAsk = (
  plan: Pick<CadPlan, "operations" | "variableChanges" | "partLooks" | "placed">,
  {
    _tag,
    problems,
    otherPartsGone,
    assemblies,
    alsoChanges,
    placed,
    shape,
    looks,
    ...rest
  }: Checked,
  { hasNewHole, isBranchOwn, isMainNewer, namesOldPart }: Around,
): CadAskReason | null => {
  const changesPart = plan.operations.length + (plan.variableChanges?.length ?? 0) > 0;
  // There only with parts that nobody picked, or without an answer.
  if (otherPartsGone !== undefined) return "parts-gone";
  // There only with parts that would be lost, or assemblies that could not be read.
  if (assemblies !== undefined) return "assembly";
  if (shape?._tag === "differs") return "shape-differs";
  // One from before is no news, unless the user has just tried to fix it or nobody knows how it is now.
  const isNoNews = ({ brokenBefore, operationIndex, status }: CadFeatureProblem) =>
    brokenBefore && operationIndex === null && (status === "ERROR" || status === "WARNING");
  if (!problems.every(isNoNews)) return "feature";
  const parts = whyAskOfPlaced(placed, plan.placed ?? null);
  if (parts !== null) return parts;
  if (looks === undefined ? plan.partLooks?.length : !accountsForLooks(looks, plan.partLooks))
    return "look";
  if (looks?.count === 0 && !changesPart && !plan.placed) return "look";
  if (alsoChanges !== undefined) {
    const {
      partStudios,
      notChecked,
      assemblies: _assemblies,
      warnings = [],
      ...other
    } = alsoChanges;
    if (notChecked.length || warnings.length || !partStudios.length || !hasNoMore(other))
      return "other-tabs";
  }
  if (
    shape?._tag === "not-compared" &&
    !(isMainNewer && shape.reason === "newer-main") &&
    !PASSED_OVER.has(shape.reason)
  )
    return "unknown";
  if (shape === undefined && changesPart) return "unknown";
  if (hasNewHole && shape?._tag !== "same") return "hole";
  if (!isBranchOwn) return "branch";
  if (isMainNewer && namesOldPart) return "same-look";
  if (!hasNoMore(rest)) return "unknown";
  // Last, because one more click is enough for it. So it must be the only one.
  return shape?._tag === "not-compared" && isMainNewer ? "others-changed" : null;
};

const whyAskOfPlaced = (
  placed: Checked["placed"],
  /** Null when no parts were sent. */
  sent: Pick<NonNullable<CadPlan["placed"]>, "count" | "held"> | null,
): CadAskReason | null => {
  if (placed === undefined) return sent === null ? null : "unknown";
  const {
    count,
    others: _others,
    changedSinceSync,
    maybeDifferent,
    alsoChanged,
    held,
    ...rest
  } = placed;
  // Others of the robot can move with a part that is held.
  if (changedSinceSync.length + alsoChanged.length + (held?.moved.length ?? 0) > 0) return "robot";
  if (maybeDifferent.length > 0) return "placed-part";
  const isAllThere = count === sent?.count && (held?.count ?? 0) === (sent.held ?? 0);
  return isAllThere && hasNoMore(rest) ? null : "unknown";
};

/** A skipped name or color is reported after the merge. An incomplete check still stops it. */
const accountsForLooks = (
  { count, missing, incomplete, ...rest }: NonNullable<Checked["looks"]>,
  wanted: CadPlan["partLooks"] = [],
) =>
  !incomplete &&
  hasNoMore(rest) &&
  wanted.length > 0 &&
  count + missing.length === wanted.length &&
  missing.every(({ madeBy, nth }) =>
    wanted.some((one) => one.madeBy === madeBy && one.nth === nth),
  );
