import {
  type CadDraft,
  type CadLocalError,
  type CadMilestone,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import { wordlessReferences } from "../mirror/featureList.ts";
import type { LatestShape } from "./latestShape.ts";
import { reasonOf, shapeFrom } from "./localShape.ts";

/** Longer than for the draft, because there is no other shape to show instead. */
const WAIT = "40 seconds";
const MAX_LISTED = 20;

/** For agents. One that Weaver kept by itself has the name that the panel shows for it in English. */
export const milestoneName = ({ name }: Pick<CadMilestone, "name">) => name ?? "Before going back";

export class MilestoneNotFound extends Schema.TaggedError<MilestoneNotFound>()(
  "MilestoneNotFound",
  { wanted: Schema.String, saved: Schema.Array(Schema.String) },
) {
  override get message() {
    // Each name once, where it was last used, because only that one can be asked for.
    const names = this.saved.filter((one, index) => this.saved.lastIndexOf(one) === index);
    const latest = names.slice(-MAX_LISTED);
    const which = names.length > MAX_LISTED ? `The last ${MAX_LISTED} saved` : "Saved";
    return this.saved.length === 0
      ? `There is no milestone "${this.wanted}": none is saved in this thread.`
      : `There is no milestone "${this.wanted}". ${which}, latest last: ${latest.map((one) => `"${one}"`).join(", ")}.`;
  }
}

interface MilestoneShape {
  readonly milestone: CadMilestone;
  /** The draft it was, with its own revision. */
  readonly draft: CadDraft;
  /** The thread's draft, from the same sync. */
  readonly now: CadDraft;
  readonly shape: LatestShape | null;
  /** Why there is no shape. */
  readonly reason: string | null;
}

/** The last milestone saved under `name`, rebuilt on this computer. Changes neither the draft nor its shape. */
export const milestoneShape = Effect.fn("cad.milestoneShape")(function* (
  threadId: ThreadId,
  name: string,
): Effect.fn.Return<
  MilestoneShape,
  MilestoneNotFound | CadLocalError,
  CadMirror.CadMirror | CadLocalRebuilds.CadLocalRebuilds
> {
  const mirror = yield* CadMirror.CadMirror;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const saved = Option.getOrElse(
    yield* Stream.runHead(mirror.milestones({ threadId })),
    (): ReadonlyArray<CadMilestone> => [],
  );
  const milestone = saved.findLast((one) => milestoneName(one) === name.trim());
  if (milestone === undefined)
    return yield* new MilestoneNotFound({
      wanted: name,
      saved: saved.map(milestoneName),
    });

  const input = { threadId, milestoneId: milestone.milestoneId };
  const { draft, canRestore } = yield* mirror.milestoneDraft(input);
  // The panel can still have a shape from before the sync. An agent would take it for the part as it is.
  if (!canRestore)
    return {
      milestone,
      draft,
      now: yield* mirror.readDraft({ threadId }),
      shape: null,
      reason: CadLocalRebuilds.OLDER_BASE,
    };
  // On its own, because parts of it cannot be interrupted, and a wait for it must be.
  const rebuilding = yield* Effect.forkDetach(rebuilds.rebuildMilestone(input));
  const result = yield* Fiber.join(rebuilding).pipe(
    Effect.timeoutOption(WAIT),
    // Nobody can pick it up later, and the next one would wait for it.
    Effect.ensuring(Effect.forkDetach(Fiber.interrupt(rebuilding))),
  );
  const now = yield* mirror.readDraft({ threadId });
  const hasShape = Option.exists(result, ({ modelId }) => modelId !== null);
  // Then the shape, the milestone and the draft can each go by other tables. One that was of an older
  // base all along has no shape, and the rebuild says why.
  if ((canRestore || hasShape) && now.manifest?.syncedAt !== draft.manifest?.syncedAt)
    return {
      milestone,
      draft,
      now,
      shape: null,
      reason:
        "The part was synced or replaced while this computer rebuilt it. Look again to see it.",
    };
  if (Option.isNone(result))
    return {
      milestone,
      draft,
      now,
      shape: null,
      reason: "This computer needs too long to rebuild it for a picture.",
    };
  const { modelId, stop } = result.value;
  if (modelId === null)
    return {
      milestone,
      draft,
      now,
      shape: null,
      reason: reasonOf(draft, stop) ?? "It has no solid part.",
    };
  const shape = shapeFrom(draft, result.value, modelId);
  // The rebuild takes from the last sync what a milestone may not hold.
  const isSyncedSince = milestone.source?.microversionId !== draft.manifest?.source.microversionId;
  const usesStudios = draft.variableTables.some((table) => table.variableStudioReference != null);
  const doubts = [
    ...(isSyncedSince && usesStudios
      ? [
          "Values in Variable Studios that this milestone did not change are as of the last sync, which can be newer than the milestone.",
        ]
      : []),
    ...(isSyncedSince && wordlessReferences(draft.baseFeatures).size > 0
      ? [
          "What sketches refer to by Onshape's ids alone is as of the last sync, which can be newer than the milestone.",
        ]
      : []),
  ];
  // Not looked up again: the panel can have had another one built since, but the id names the content,
  // and its file stays for a while.
  return {
    milestone,
    draft,
    now,
    shape: { ...shape, doubts: [...shape.doubts, ...doubts] },
    reason: null,
  };
});
