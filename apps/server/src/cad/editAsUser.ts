import type { CadUpdateDraftInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { CadPlacedDrawing } from "./assembly/CadPlacedDrawing.ts";
import type { CadMirror } from "./mirror/CadMirror.ts";
import { isOpen, withGiven } from "./models/partLooks.ts";

/**
 * An edit from the panel. A part that got its name in the very call that drew it has a shape by now, and this
 * edit may change it. So what it was like is noted first, or the draft would no longer know which one it was.
 */
export const editAsUser = Effect.fn("cad.editAsUser")(function* (
  mirror: Pick<CadMirror["Service"], "readDraft" | "updateDraft">,
  drawing: Pick<CadPlacedDrawing["Service"], "bodiesAt">,
  input: CadUpdateDraftInput,
) {
  const { threadId, revision } = input;
  const draft = yield* mirror.readDraft({ threadId });
  const { partLooks = [] } = draft;
  if (input.partLooks !== undefined || draft.revision !== revision || !partLooks.some(isOpen))
    return yield* mirror.updateDraft(input, "user");
  const bodies = yield* drawing.bodiesAt({ threadId, draftRevision: revision }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => []),
  );
  return yield* mirror.updateDraft({ ...input, partLooks: withGiven(partLooks, bodies) }, "user");
});
