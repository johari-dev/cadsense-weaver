import type { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { draftBrief } from "./brief.ts";
import { earlierWords } from "./userWords.ts";

/** Agents once kept what the user wants in this file. Nobody writes it any more, but what is in it still holds. */
const OLD_FILE = "CAD-REQUIREMENTS.md";

/**
 * What a message in a thread with a part starts with: what the user wrote before the context was shortened, once
 * each time, and what is in the part. Reading the part waits for an edit that runs, as every reading does. While
 * one still waits for a slow disk, no other joins it.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const mirror = yield* CadMirror.CadMirror;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const notes = yield* TurnNotes.TurnNotes;

    /** For each thread, the last time its context was shortened that its agent was told the words from before. */
    const told = new Map<ThreadId, TurnItemId>();
    yield* notes.signUp(
      Effect.fnUntraced(function* (threadId) {
        if (!(yield* mirror.hasPart({ threadId }))) return null;
        const words = yield* earlierWords(threadId, ({ id }) => told.get(threadId) !== id).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
        );
        if (words === null) return null;
        const { text, compactionId } = words;
        return { text, sent: Effect.sync(() => void told.set(threadId, compactionId)) };
      }),
    );

    yield* notes.signUp(
      Effect.fnUntraced(
        function* (threadId) {
          if (!(yield* mirror.hasPart({ threadId }))) return null;
          const { thread } = yield* threads.getThreadRecords(threadId, []);
          const folder =
            thread.worktreePath ??
            Option.getOrUndefined(yield* projects.getById(thread.projectId))?.workspaceRoot;
          if (folder === undefined || !(yield* fs.exists(path.join(folder, OLD_FILE)))) return null;
          return {
            text: `[${OLD_FILE} in the working folder says what the user wanted of earlier designs. Read it before you change this one, if you have not. Add nothing to it.]`,
          };
        },
        Effect.orElseSucceed(() => null),
      ),
    );

    const reading = new Set<ThreadId>();
    yield* notes.signUp(
      Effect.fnUntraced(function* (threadId) {
        if (reading.has(threadId)) return null;
        reading.add(threadId);
        const brief = yield* mirror.hasSmallPart({ threadId }).pipe(
          // Most threads have none. The lines about a large one would only count its features.
          Effect.flatMap((isSmall) =>
            isSmall ? Effect.map(mirror.readDraft({ threadId }), draftBrief) : Effect.succeed(null),
          ),
          Effect.orElseSucceed(() => null),
          Effect.ensuring(Effect.sync(() => reading.delete(threadId))),
        );
        return brief === null ? null : { text: brief };
      }),
    );
  }),
);
