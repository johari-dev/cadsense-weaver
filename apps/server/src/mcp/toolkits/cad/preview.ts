import type { CadDraftCause, CadDraftVerdict, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import type { McpThreadCaller } from "../../McpInvocationContext.ts";
import { inTime } from "./inTime.ts";

export const currentVerdict = (
  batches: CadBatches.CadBatches["Service"],
  caller: McpThreadCaller,
  draftRevision?: number,
) =>
  inTime(
    batches
      .currentVerdict({
        threadId: caller.threadId,
        ...(draftRevision === undefined ? {} : { draftRevision }),
      })
      .pipe(Effect.catchDefect(() => Effect.succeed(null))),
    100,
  );

/** Schedule inside the save fiber so a late disk write still gets checked. */
export const scheduleCheck =
  (threadId: ThreadId) =>
  ({ revision }: { readonly revision: number }) =>
    Effect.flatMap(CadBatches.CadBatches, (batches) =>
      batches.checkDraft({ threadId, draftRevision: revision }),
    ).pipe(
      Effect.catchDefect((defect) =>
        Effect.logWarning("Could not schedule the background draft check.", { defect }),
      ),
    );

// The registry keeps this caller for the lifetime of its credential, across all CAD tools.
const delivered = new WeakMap<McpThreadCaller, { revision: number; causes: Set<string> }>();

const describe = (cause: CadDraftCause) => {
  switch (cause._tag) {
    case "failed": {
      const { name, featureId, parameterId, reason, status, brokenBefore } = cause.problem;
      if (brokenBefore || status !== "ERROR") return null;
      return `"${name || featureId}" (${featureId})${parameterId ? " input " + parameterId : ""}: ${reason ?? "Onshape could not build this feature."}`;
    }
    case "missing":
      return `"${cause.name}" is missing in Onshape.`;
    case "extra":
      return `"${cause.name}" is an extra part in Onshape.`;
    case "different":
      return `"${cause.name}" differs from the local shape by ${Number((cause.off * 1000).toPrecision(4))} mm.`;
  }
};

/** Claim each cause when returning a result, so racing tools cannot announce it twice. */
export const previewNotice = (
  caller: McpThreadCaller,
  verdict: CadDraftVerdict | null,
  beforeEdit?: number,
) => {
  if (!verdict || verdict._tag !== "disagrees") return [];
  const revision = verdict.draftRevision;
  if (beforeEdit !== undefined && revision !== beforeEdit) return [];
  let seen = delivered.get(caller);
  if (seen && seen.revision > revision) return [];
  if (!seen || seen.revision !== revision) {
    seen = { revision, causes: new Set() };
    delivered.set(caller, seen);
  }
  const lines: string[] = [];
  for (const cause of verdict.causes) {
    const id = cause._tag === "failed" ? cause.problem.featureId : cause.partId;
    const key = `${cause._tag}/${id}`;
    if (seen.causes.has(key)) continue;
    const line = describe(cause);
    if (line === null) continue;
    if (lines.length < 12) seen.causes.add(key);
    lines.push(line.slice(0, 500));
  }
  if (!lines.length) return [];
  return [
    `Onshape found a problem with draft revision ${revision}${beforeEdit === undefined ? "" : " before this edit"}.`,
    ...lines.slice(0, 12),
    ...(lines.length > 12 ? [`${lines.length - 12} more problems.`] : []),
  ];
};
