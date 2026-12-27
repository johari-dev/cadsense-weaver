import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import type { LoadedTools } from "../../McpHttpServer.ts";
import { inTime } from "./inTime.ts";

/** What any work on a part needs. The others are looked up when they are wanted. */
const FOR_A_PART: ReadonlySet<string> = new Set(["cad_read", "cad_edit", "cad_check", "cad_view"]);
const FOR_ASSEMBLY: ReadonlySet<string> = new Set([
  ...FOR_A_PART,
  "cad_read_robot",
  "cad_view_robot",
]);
const NONE: ReadonlySet<string> = new Set();
/** So long a slow disk may hold up the list of tools. Without an answer they are looked up as before. */
const ANSWERED_WITHIN_MS = 2_000;

/**
 * The CAD tools that an agent has from its first request on: none, unless it has a part or assembly. Looking them up
 * costs a request, but in every other thread their long descriptions would be sent along for nothing.
 */
export const loadedTools: LoadedTools<CadMirror.CadMirror | CadAssemblies.CadAssemblies> =
  Effect.gen(function* () {
    const mirror = yield* CadMirror.CadMirror;
    const assemblies = yield* CadAssemblies.CadAssemblies;
    return (threadId: ThreadId) =>
      inTime(
        Effect.gen(function* () {
          if (yield* assemblies.readFrom({ threadId }).pipe(Effect.orElseSucceed(() => null)))
            return FOR_ASSEMBLY;
          return (yield* mirror.hasPart({ threadId })) ? FOR_A_PART : NONE;
        }).pipe(Effect.catchCause(() => Effect.succeed(NONE))),
        ANSWERED_WITHIN_MS,
      ).pipe(Effect.map((tools) => tools ?? NONE));
  });
