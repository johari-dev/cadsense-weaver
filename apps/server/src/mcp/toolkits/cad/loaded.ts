import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import type { LoadedTools } from "../../McpHttpServer.ts";
import { inTime } from "./inTime.ts";

/** What any work on a part needs. The others are looked up when they are wanted. */
const FOR_A_PART: ReadonlySet<string> = new Set(["cad_read", "cad_edit", "cad_check", "cad_view"]);
const NONE: ReadonlySet<string> = new Set();
/** So long a slow disk may hold up the list of tools. Without an answer they are looked up as before. */
const ANSWERED_WITHIN_MS = 2_000;

/**
 * The CAD tools that an agent has from its first request on: none, unless its thread has a part. Looking them up
 * costs a request, but in every other thread their long descriptions would be sent along for nothing.
 */
export const loadedTools: LoadedTools<CadMirror.CadMirror> = Effect.gen(function* () {
  const mirror = yield* CadMirror.CadMirror;
  return (threadId: ThreadId) =>
    inTime(
      mirror.readDraft({ threadId }).pipe(
        Effect.as(FOR_A_PART),
        Effect.catchCause(() => Effect.succeed(NONE)),
      ),
      ANSWERED_WITHIN_MS,
    ).pipe(Effect.map((tools) => tools ?? NONE));
});
