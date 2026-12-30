import type { CadLocalRebuild, CadLocalResult } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { sameJson } from "../mirror/featureList.ts";
import { checkBodies, type BodyFile, type BodyWarnings, type DrawingSplit } from "./bodyWorker.ts";

// Keep advisory data on the exact published result only. It must not enter
// saved models, comparison decisions, the Undo cache or the Send verdict.
type Picture = BodyFile & { readonly splits?: readonly DrawingSplit[] };
interface Report {
  base: BodyFile;
  picture: Picture;
  before: Picture;
  skipped: boolean;
  splits: readonly DrawingSplit[];
  done: Deferred.Deferred<void>;
  warnings?: BodyWarnings;
}
const reports = new WeakMap<CadLocalResult, Report>();

export const compareDrawing = Effect.fnUntraced(function* (
  scope: Scope.Scope,
  result: CadLocalResult,
  previous: CadLocalResult | null,
  base: BodyFile,
  picture: Picture,
  publish: Effect.Effect<void> = Effect.void,
) {
  const prior = previous ? reports.get(previous) : undefined;
  const skipped = !!prior && (!prior.warnings || prior.warnings.incomplete);
  // A successful retry can supply Main's face names for the first time.
  // Reuse proof only for the same content-addressed file.
  if (!base.queries && prior?.base.modelId === base.modelId && prior.base.queries)
    base = { ...base, queries: prior.base.queries };
  const last = skipped ? prior.before : prior?.picture;
  const before: Picture = last && last.modelId !== base.modelId ? last : base;
  // The rebuild already knows whether a blank split, even when the
  // mesh check finishes after cad_edit returns.
  const old = new Set(before.splits?.map((split) => split.name));
  const splits = picture.splits?.filter(({ name }) => !old.has(name)) ?? [];
  const report: Report = {
    base,
    picture,
    splits,
    done: Deferred.makeUnsafe<void>(),
    before,
    skipped: skipped || !!(previous && result.draftRevision > previous.draftRevision + 1),
  };
  reports.set(result, report);
  // A reader can resume as soon as the picture is published. Register
  // the split and pending state first, then start the disposable worker.
  yield* publish;
  return yield* checkBodies({
    before,
    after: picture,
    ...(before.modelId !== base.modelId && { main: base }),
  }).pipe(
    Effect.tap((warnings) =>
      Effect.sync(() => {
        report.warnings = warnings;
      }),
    ),
    Effect.asVoid,
    Effect.ensuring(Deferred.succeed(report.done, undefined)),
    Effect.forkIn(scope),
  );
});

function confirmed(report: Report) {
  const splits = new Map<string, DrawingSplit>();
  for (const split of [...report.splits, ...(report.warnings?.splits ?? [])])
    splits.set(split.name, split);
  const overlaps =
    report.warnings?.overlaps.flatMap(({ possible, parts }) => (possible ? [] : [parts])) ?? [];
  return { overlaps, splits: [...splits.values()] };
}

// Subscribe after preview scheduling and estimate selection. Replacing the
// drawing cancels just this panel's wait, never the worker or another reader.
export const withDrawingWarnings = Stream.switchMap((state: CadLocalRebuild) => {
  const { result } = state;
  const report = result && reports.get(result);
  if (!report || report.picture.modelId !== (result.partly?.modelId ?? result.modelId))
    return Stream.make(state);
  const current = (): CadLocalRebuild => {
    const { overlaps, splits } = confirmed(report);
    if (!overlaps.length && !splits.length) return state;
    return {
      ...state,
      warnings: {
        draftRevision: result.draftRevision,
        modelId: report.picture.modelId,
        overlaps,
        splits,
      },
    };
  };
  const first = current();
  if (report.warnings) return Stream.make(first);
  return Stream.fromEffect(Deferred.await(report.done)).pipe(
    Stream.map(current),
    Stream.filter(({ warnings }) => !sameJson(warnings, first.warnings)),
    Stream.prepend([first]),
  );
});

function label(name: string) {
  const text = name.trim().replace(/\s+/g, " ");
  return text.length > 96 ? text.slice(0, 95) + "…" : text;
}

export function warningLines(
  result: CadLocalResult,
  mode: "edit" | "check" | "view",
  seen?: Set<string>,
) {
  const report = reports.get(result);
  if (!report || report.picture.modelId !== (result.partly?.modelId ?? result.modelId)) return [];
  const { warnings } = report;
  const { splits, overlaps } = confirmed(report);
  const findings = [
    ...overlaps.map(([a, b]) => `“${label(a)}” now overlaps “${label(b)}”.`),
    ...splits.map(({ name }) => `“${label(name)}” would split into separate solids.`),
  ].filter((line) => !seen?.has(line));
  const possible = (warnings?.overlaps ?? [])
    .flatMap(({ parts: [a, b], possible }) =>
      possible ? [`Possible new overlap between “${label(a)}” and “${label(b)}”.`] : [],
    )
    .filter((line) => !seen?.has(line));
  const lines = [...findings, ...possible];
  // Leave room for the guidance, count and check status in the 500-character line.
  const shown: string[] = [];
  for (const line of lines.slice(0, 3)) {
    if ([...shown, line].join(" ").length > (possible.length ? 235 : 285)) break;
    seen?.add(line);
    shown.push(line);
  }
  if (lines.length > shown.length)
    shown.push(`${lines.length - shown.length} more drawing warnings.`);
  if (lines.length && report.skipped) shown.unshift("Since the last check,");
  if (findings.length)
    shown.push(
      possible.length
        ? "Tell the user only confirmed findings in one sentence."
        : "Tell the user in one sentence.",
    );
  if (possible.length) shown.push("Keep possible overlaps private.");
  if (lines.length) shown.push("Keep the requested edit and only make repairs if asked.");
  if (mode === "check") {
    if (!warnings) shown.push("The interference check is still running.");
    else if (warnings.incomplete) shown.push("Some parts could not be checked for interference.");
  }
  return shown.length ? [shown.join(" ")] : [];
}
