import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { OnshapeFeatureId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { importParts } from "./localCopies.testkit.ts";
import { blocks } from "./plate.testkit.ts";
import * as TurnNote from "./turnNote.ts";

const mine = ThreadId.make("thread-mine");
const other = ThreadId.make("thread-other");

type Threads = ThreadManagementService.ThreadManagementService["Service"];
type Projects = ProjectService.ProjectService["Service"];
/** The thread as it is stored: its folder, and what was said and shortened in it. */
const storedAs = (
  folder: string,
  turnItems: () => ReadonlyArray<{ readonly type: string }> = () => [],
) =>
  Layer.merge(
    Layer.succeed(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: ((id, _fields, filter) =>
        Effect.sync(() => {
          const wanted: ReadonlyArray<string> = filter?.turnItemTypes ?? [];
          return {
            thread: { id, worktreePath: null, projectId: "project" },
            runs: [{ id: "run", ordinal: 1, status: "completed" }],
            providerThreads: [{ id: "root", appThreadId: id, ownerNodeId: null }],
            turnItems: turnItems().filter(({ type }) => wanted.includes(type)),
          } as never;
        })) satisfies Threads["getThreadRecords"],
    } as unknown as Threads),
    Layer.succeed(ProjectService.ProjectService)({
      getById: (() =>
        Effect.succeedSome({ workspaceRoot: folder } as never)) satisfies Projects["getById"],
    } as unknown as Projects),
  );

// Failures these guard against: a message tells of another thread's part or of an older draft, one that has no part
// waits for nothing, or messages pile up behind a disk that hangs.
it.effect("starts a message with the part as it is then, and only in its own thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const copies = yield* importParts(new Map([[mine, blocks("rail", "Rail", [0])]]));
      let [looks, reads] = [0, 0];
      const mirror = CadMirror.CadMirror.of({
        ...copies.mirror,
        hasSmallPart: (input) => {
          looks++;
          return copies.mirror.hasSmallPart(input);
        },
        readDraft: (input) => {
          reads++;
          return copies.mirror.readDraft(input);
        },
      });
      const notes = yield* TurnNotes.TurnNotes;
      yield* Layer.build(
        TurnNote.layer.pipe(
          Layer.provide(Layer.succeed(CadMirror.CadMirror)(mirror)),
          Layer.provide(Layer.succeed(TurnNotes.TurnNotes)(notes)),
          Layer.provide(storedAs("/nowhere")),
        ),
      );
      const [first] = yield* notes.of(mine);
      expect(first?.text).toContain("revision 1, 2 features");
      expect(first?.text).toContain("rail extrude");
      expect(yield* notes.of(other)).toEqual([]);
      expect(reads).toBe(1);

      yield* copies.editAsUser(mine, [
        { _tag: "delete-feature", featureId: OnshapeFeatureId.make("rail") },
      ]);
      expect((yield* notes.of(mine))[0]?.text).toMatch(/revision 2, 1 feature\./);

      // Two messages while the disk hangs: neither waits long, and only the first one goes to the disk.
      const before = looks;
      copies.beforeReads(Effect.sleep("1 hour"));
      for (const _ of [1, 2]) {
        const asked = yield* Effect.forkChild(notes.of(mine));
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(asked)).toEqual([]);
      }
      expect(looks).toBe(before + 1);
    }),
  ).pipe(Effect.provide(Layer.merge(TurnNotes.layer, NodeHttpServer.layerTest))),
);

// Failures these guard against: what the user wrote before is lost after the context was shortened, also when the
// first message after that could not be sent. It comes with every message. A thread without a part gets it. A file
// with what somebody wanted earlier is forgotten, or named where there is none.
it.effect(
  "tells once what the user wrote before the context was shortened, ahead of the part",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const copies = yield* importParts(new Map([[mine, blocks("rail", "Rail", [0])]]));
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped();
        const said = {
          type: "user_message",
          id: "said",
          runId: "run",
          ordinal: 1,
          createdBy: "user",
          attachments: [],
          text: "Keep the strip empty",
        };
        let items: ReadonlyArray<{ readonly type: string }> = [said];
        const shorten = (ordinal: number) => {
          const compaction = {
            type: "compaction",
            id: `shortened-${ordinal}`,
            status: "completed",
            runId: "run",
            ordinal,
            providerThreadId: "root",
            providerTurnId: "turn",
          };
          items = [...items, compaction];
        };
        const notes = yield* TurnNotes.TurnNotes;
        yield* Layer.build(
          TurnNote.layer.pipe(
            Layer.provide(Layer.succeed(CadMirror.CadMirror)(copies.mirror)),
            Layer.provide(Layer.succeed(TurnNotes.TurnNotes)(notes)),
            Layer.provide(storedAs(folder, () => items)),
          ),
        );
        /** What a message starts with, and whether it goes out. */
        const starts = Effect.fnUntraced(function* (threadId: ThreadId, goesOut = true) {
          const all = yield* notes.of(threadId);
          if (goesOut) yield* Effect.forEach(all, ({ sent }) => sent ?? Effect.void);
          return all.map(({ text }) => /Keep the strip empty|CAD-REQ|revision/.exec(text)?.[0]);
        });
        expect(yield* starts(mine)).toEqual(["revision"]);
        shorten(2);
        expect(yield* starts(other)).toEqual([]);
        expect(yield* starts(mine, false)).toEqual(["Keep the strip empty", "revision"]);
        expect(yield* starts(mine)).toEqual(["Keep the strip empty", "revision"]);
        expect(yield* starts(mine)).toEqual(["revision"]);
        shorten(3);
        expect(yield* starts(mine)).toEqual(["Keep the strip empty", "revision"]);

        yield* fs.writeFileString(`${folder}/CAD-REQUIREMENTS.md`, "Rollers turn the same way");
        expect(yield* starts(mine)).toEqual(["CAD-REQ", "revision"]);
        expect(yield* starts(other)).toEqual([]);
      }),
    ).pipe(Effect.provide(Layer.merge(TurnNotes.layer, NodeHttpServer.layerTest))),
);
