import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import { draftBrief } from "./brief.ts";

/**
 * Has every message in a thread with a part start with what is in the part. Reading it waits for an edit that runs,
 * as every reading does. While one still waits for a slow disk, no other joins it.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const mirror = yield* CadMirror.CadMirror;
    const notes = yield* TurnNotes.TurnNotes;
    const reading = new Set<ThreadId>();
    yield* notes.signUp(
      Effect.fnUntraced(function* (threadId) {
        if (reading.has(threadId)) return null;
        reading.add(threadId);
        return yield* mirror.hasSmallPart({ threadId }).pipe(
          // Most threads have none. The lines about a large one would only count its features.
          Effect.flatMap((isSmall) =>
            isSmall ? Effect.map(mirror.readDraft({ threadId }), draftBrief) : Effect.succeed(null),
          ),
          Effect.orElseSucceed(() => null),
          Effect.ensuring(Effect.sync(() => reading.delete(threadId))),
        );
      }),
    );
  }),
);
