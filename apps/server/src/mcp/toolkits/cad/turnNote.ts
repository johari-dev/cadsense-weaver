import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import { draftBrief } from "./brief.ts";

/** Has every message in a thread with a part start with what is in the part. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const mirror = yield* CadMirror.CadMirror;
    const notes = yield* TurnNotes.TurnNotes;
    yield* notes.signUp((threadId) =>
      mirror.readDraft({ threadId }).pipe(
        Effect.map(draftBrief),
        // Most threads have no part.
        Effect.orElseSucceed(() => null),
      ),
    );
  }),
);
