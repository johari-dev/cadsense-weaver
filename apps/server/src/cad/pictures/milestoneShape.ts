import {
  type CadDraft,
  type CadLocalError,
  type CadMilestone,
  CadMilestoneName,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import type { LatestShape } from "./latestShape.ts";
import { reasonOf, shapeFrom } from "./localShape.ts";

/** Longer than for the draft, because there is no other shape to show instead. */
const WAIT = "40 seconds";
const MAX_LISTED = 20;

export class MilestoneNotFound extends Schema.TaggedError<MilestoneNotFound>()(
  "MilestoneNotFound",
  { wanted: Schema.String, saved: Schema.Array(CadMilestoneName) },
) {
  override get message() {
    const latest = this.saved.slice(-MAX_LISTED);
    return this.saved.length === 0
      ? `There is no milestone "${this.wanted}": none with a name is saved in this thread.`
      : `There is no milestone "${this.wanted}". Saved, latest last: ${latest.map((one) => `"${one}"`).join(", ")}.`;
  }
}

interface MilestoneShape {
  readonly milestone: CadMilestone;
  /** The draft it was, with its own revision. */
  readonly draft: CadDraft;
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
  const milestone = saved.findLast((one) => one.name === name.trim());
  if (milestone === undefined)
    return yield* new MilestoneNotFound({
      wanted: name,
      saved: saved.flatMap((one) => one.name ?? []),
    });

  const input = { threadId, milestoneId: milestone.milestoneId };
  // On its own, because parts of it cannot be interrupted, and a wait for it must be.
  const rebuilding = yield* Effect.forkDetach(rebuilds.rebuildMilestone(input));
  const result = yield* Fiber.join(rebuilding).pipe(
    Effect.timeoutOption(WAIT),
    // Nobody can pick it up later, and the next one would wait for it.
    Effect.ensuring(Effect.forkDetach(Fiber.interrupt(rebuilding))),
  );
  const { draft } = yield* mirror.milestoneDraft(input);
  if (Option.isNone(result))
    return {
      milestone,
      draft,
      shape: null,
      reason: "This computer needs too long to rebuild it for a picture.",
    };
  const { modelId, stop } = result.value;
  if (modelId === null)
    return {
      milestone,
      draft,
      shape: null,
      reason: reasonOf(draft, stop) ?? "It has no solid part.",
    };
  const shape = shapeFrom(draft, result.value, modelId);
  // A milestone keeps no tables but those it changed a value in, and says nothing of the others.
  const syncedAt = draft.manifest?.syncedAt;
  const mayFollowNewer =
    // The part's own variables are features, and those are the milestone's.
    draft.variableTables.some((table) => table.variableStudioReference != null) &&
    syncedAt !== undefined &&
    syncedAt > milestone.savedAt;
  const doubts = mayFollowNewer
    ? [
        "The part was synced after this milestone was saved. Sizes that follow Variable Studios are as of that sync, and can differ from then.",
      ]
    : [];
  // Not looked up again: the panel can have had another one built since, but the id names the content,
  // and its file stays for a while.
  return {
    milestone,
    draft,
    shape: { ...shape, doubts: [...shape.doubts, ...doubts] },
    reason: null,
  };
});
