import type { CadLocalResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { checkBodies, type BodyFile, type BodyWarnings } from "./bodyWorker.ts";

// Keep advisory data on the exact published result only. It must not enter
// saved models, comparison decisions, the Undo cache or the Send verdict.
type Picture = BodyFile & { readonly splits?: readonly string[] };
interface Report {
  base: BodyFile;
  picture: Picture;
  before: Picture;
  skipped: boolean;
  splits: readonly string[];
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
  const old = new Set(before.splits);
  const splits = picture.splits?.filter((name) => !old.has(name)) ?? [];
  const report: Report = {
    base,
    picture,
    splits,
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
    Effect.forkIn(scope),
  );
});

function label(name: string) {
  const text = name.trim().replace(/\s+/g, " ");
  return text.length > 96 ? text.slice(0, 95) + "…" : text;
}

export function warningLines(result: CadLocalResult, mode: "edit" | "check" | "view") {
  const report = reports.get(result);
  if (!report || report.picture.modelId !== (result.partly?.modelId ?? result.modelId)) return [];
  const { warnings } = report;
  const splits = new Set([...report.splits, ...(warnings?.splits ?? [])]);
  const overlaps = warnings?.overlaps ?? [];
  const lines = [
    ...overlaps.flatMap(({ parts: [a, b], possible }) =>
      possible ? [] : [`“${label(a)}” now overlaps “${label(b)}”.`],
    ),
    ...[...splits].map((name) => `“${label(name)}” would split into separate solids.`),
    ...overlaps.flatMap(({ parts: [a, b], possible }) =>
      possible ? [`Possible new overlap between “${label(a)}” and “${label(b)}”.`] : [],
    ),
  ];
  // Leave space for the count and the check status inside the tool's
  // 500-character line limit. Never lose the other part of a pair.
  const shown: string[] = [];
  for (const line of lines.slice(0, 3)) {
    if ([...shown, line].join(" ").length > 375) break;
    shown.push(line);
  }
  if (lines.length > shown.length)
    shown.push(`${lines.length - shown.length} more drawing warnings.`);
  if (lines.length && report.skipped) shown.unshift("Since the last check,");
  if (mode === "check") {
    if (!warnings) shown.push("The interference check is still running.");
    else if (warnings.incomplete) shown.push("Some parts could not be checked for interference.");
  }
  return shown.length ? [shown.join(" ")] : [];
}
