import type { CadDraft, ThreadId } from "@t3tools/contracts";
import { cadViewNote } from "@t3tools/shared/cadView";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { diffFeatures, sameJson } from "../../../cad/mirror/featureList.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { assemblyBrief, draftOrNone } from "./assemblyDraft.ts";
import { changeLines } from "./describe.ts";
import { draftBrief } from "./brief.ts";
import * as UserWords from "./userWords.ts";

/** Agents once kept what the user wants in this file. Nobody writes it any more, but what is in it still holds. */
const OLD_FILE = "CAD-REQUIREMENTS.md";

/** The panel saves undo and redo as new revisions. Compare their contents with the last
 * state before the user's changes, including edits made while the agent was still talking. */
const recentChanges = Effect.fnUntraced(function* (
  mirror: CadMirror.CadMirror["Service"],
  threadId: ThreadId,
  draft: CadDraft,
  delivered: number | undefined,
) {
  if (delivered === draft.revision) return null;
  const history = yield* mirror.readHistory({ threadId });
  const [now, prior] = history;
  if (!now || now.revision !== draft.revision || now.author === "agent") return null;
  // The agent can make several edits after its message starts. On restart its last saved edit
  // also gives us a comparison if no message has yet carried this draft.
  const before = history.find((v) => v.author === "agent" || v.revision === delivered);
  if (!before) return delivered === undefined ? null : "new baseline. Earlier changes may be gone";
  if (before.contentId === now.contentId) return null;
  const kind =
    now.redoTo === prior?.revision
      ? "undo"
      : prior?.redoTo &&
          history.find((v) => v.revision === prior.redoTo)?.contentId === now.contentId
        ? "redo"
        : "edit";
  const old = yield* mirror.readDraftVersion({ threadId, revision: before.revision });
  const details = changeLines({
    ...draft,
    baseFeatures: old.workingFeatures,
    operations: diffFeatures(old.workingFeatures, draft.workingFeatures),
    variableChanges: [],
  });
  const sizes = draft.variableStudios.flatMap(({ elementId, variables }) =>
    variables.flatMap(({ name, expression }) => {
      const value = (changes: CadDraft["variableChanges"]) =>
        changes.find((v) => v.elementId === elementId && v.name === name)?.expression ?? expression;
      const from = value(old.variableChanges);
      const to = value(draft.variableChanges);
      return from === to ? [] : [`#${name} in ${elementId} from ${from} to ${to}`];
    }),
  );
  const lines = [
    kind,
    ...sizes,
    ...details,
    ...(!sameJson(old.partLooks ?? [], draft.partLooks ?? [])
      ? ["part names or colors changed"]
      : []),
  ];
  const text = plain(lines.join(", "));
  return text.length > 800 ? text.slice(0, 800) + "… More changes omitted. Use cad_read" : text;
});

const plain = (text: string) => text.replaceAll(/[\r\n]/g, " ").replace(/[/@\p{Sc}]/gu, "$&\u2060");

const sharedValues = (draft: CadDraft) => {
  const rows = draft.variableStudios.flatMap((table) =>
    table.variables.map((row) => {
      const edit = draft.variableChanges.find(
        (v) => v.elementId === table.elementId && v.name === row.name,
      );
      return plain(`#${row.name} = ${edit?.expression ?? row.expression} (${table.elementId})`);
    }),
  );
  if (!rows.length) return null;
  const text = rows.slice(0, 24).join("\n");
  const values =
    rows.length > 24 || text.length > 1800
      ? text.slice(0, 1800) + "\nMore shared sizes omitted. Use cad_read."
      : text;
  return `[Shared sizes in draft revision ${draft.revision}:\n${values}]`;
};

/**
 * What a message in a thread with a part starts with: what the user wrote before the context was shortened, if the
 * agent has not got that yet, and what is in the part. Reading the part waits for an edit that runs, as every reading does. While
 * one still waits for a slow disk, no other joins it.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const assemblies = yield* CadAssemblies.CadAssemblies;
    const mirror = yield* CadMirror.CadMirror;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const words = yield* UserWords.UserWords;
    const notes = yield* TurnNotes.TurnNotes;

    const hasCad = (turn: { threadId: ThreadId }) =>
      mirror.hasPart(turn).pipe(
        Effect.flatMap((part) =>
          part
            ? Effect.succeed(true)
            : assemblies.readFrom(turn).pipe(
                Effect.map((robot) => robot !== null),
                Effect.orElseSucceed(() => false),
              ),
        ),
      );
    yield* notes.signUp((turn) =>
      Effect.flatMap(hasCad(turn), (isThere) =>
        isThere ? words.ahead(turn) : Effect.succeed(null),
      ).pipe(
        // Before the turn gives up on it, because by then it counts as told.
        Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(null) }),
      ),
    );

    yield* notes.signUp(
      Effect.fnUntraced(
        function* ({ threadId }) {
          if (!(yield* hasCad({ threadId }))) return null;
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

    // The camera came with this message. Reading the current draft may time out independently.
    yield* notes.signUp(({ cadView }) =>
      Effect.succeed(cadView ? { text: cadViewNote(cadView) } : null),
    );

    const reading = new Set<ThreadId>();
    const delivered = new Map<
      ThreadId,
      { revision: number; runId: TurnNotes.StartingTurn["runId"]; before: number | undefined }
    >();
    yield* notes.signUp(
      Effect.fnUntraced(function* (turn) {
        const { threadId } = turn;
        if (reading.has(threadId)) return null;
        reading.add(threadId);
        return yield* Effect.gen(function* () {
          const assembly = yield* assemblies
            .read({ threadId })
            .pipe(Effect.orElseSucceed(() => null));
          const small = yield* mirror.hasSmallPart({ threadId });
          const reread =
            "[Use cad_read for the current draft. Panel changes supersede earlier messages.]";
          if (!small && !assembly)
            return (yield* mirror.hasPart({ threadId }))
              ? {
                  text: reread,
                }
              : null;
          const draft = yield* draftOrNone(threadId).pipe(
            Effect.provideService(CadMirror.CadMirror, mirror),
          );
          const previous = delivered.get(threadId);
          const before = previous?.runId === turn.runId ? previous.before : previous?.revision;
          const changes =
            draft && small
              ? yield* recentChanges(mirror, threadId, draft, before).pipe(
                  Effect.timeoutOption(350),
                  Effect.map(Option.getOrNull),
                  Effect.orElseSucceed(() => null),
                )
              : null;
          const text = [
            assembly && assemblyBrief(assembly, draft),
            small &&
              draft &&
              (draftBrief(draft) ?? `[The draft is empty at revision ${draft.revision}.]`),
            !small &&
              draft &&
              "[Use cad_read if you need the part's features. Panel changes supersede earlier messages.]",
            small && draft && (!assembly || assembly.sizes) && sharedValues(draft),
            changes &&
              `[Since your last turn: ${changes}. Use the current draft above. Do not restore removed work unless asked.]`,
          ]
            .filter(Boolean)
            .join("\n\n");
          if (!text) return null;
          if (!draft || !small) return { text };
          const sent = { revision: draft.revision, runId: turn.runId, before };
          delivered.set(threadId, sent);
          return {
            text,
            unsent: Effect.sync(() => {
              if (delivered.get(threadId) !== sent) return;
              if (previous) delivered.set(threadId, previous);
              else delivered.delete(threadId);
            }),
          };
        }).pipe(
          Effect.orElseSucceed(() => null),
          Effect.ensuring(Effect.sync(() => reading.delete(threadId))),
        );
      }),
    );
  }),
);
