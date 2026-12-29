import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { OnshapeFeatureId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { noAssembly, importParts } from "./localCopies.testkit.ts";
import { blocks } from "./plate.testkit.ts";
import * as TurnNote from "./turnNote.ts";
import * as UserWords from "./userWords.ts";

const mine = ThreadId.make("thread-mine");
const other = ThreadId.make("thread-other");
const turn = (threadId: ThreadId, run = "run") => ({ threadId, runId: RunId.make(run) });

type Threads = ThreadManagementService.ThreadManagementService["Service"];
type Projects = ProjectService.ProjectService["Service"];
/** The thread as it is stored: its folder, and what was said and shortened in it. */
const storedAs = (
  folder: string,
  turnItems: () => ReadonlyArray<{ readonly type: string }> = () => [],
  runs: () => ReadonlyArray<object> = () => [],
) =>
  Layer.merge(
    Layer.succeed(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: ((id, _fields, filter) =>
        Effect.sync(() => {
          const wanted: ReadonlyArray<string> = filter?.turnItemTypes ?? [];
          return {
            thread: { id, worktreePath: null, projectId: "project" },
            runs: runs(),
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
          Layer.provide(noAssembly),
          Layer.provide(Layer.succeed(CadMirror.CadMirror)(mirror)),
          Layer.provide(Layer.succeed(TurnNotes.TurnNotes)(notes)),
          Layer.provide(UserWords.layer),
          Layer.provide(storedAs("/nowhere")),
        ),
      );
      const [first] = yield* notes.of(turn(mine));
      expect(first?.text).toContain("revision 1, 2 features");
      expect(first?.text).toContain("rail extrude");
      expect(yield* notes.of(turn(other))).toEqual([]);
      expect(reads).toBe(1);

      // Messages queued at different angles keep their own direction when delivered.
      const top = { ...turn(mine, "top"), cadView: { azimuth: 90, elevation: 90 } };
      const bottom = { ...turn(mine, "bottom"), cadView: { azimuth: -90, elevation: -90 } };
      const tilted = { ...turn(mine, "iso"), cadView: { azimuth: -45, elevation: 35.26438968 } };
      const note = (at: TurnNotes.StartingTurn) =>
        Effect.map(notes.of(at), (all) => all.map((one) => one.text).join(" "));
      expect(yield* note(bottom)).toContain("looking up (+Z), right = +X, up = -Y");
      const rotated = yield* note(top);
      expect(rotated).toContain("looking down (-Z), right = -X, up = -Y");
      expect(rotated).toContain("standard view");
      expect(rotated).toContain("top left of your view");
      const iso = yield* note(tilted);
      expect(iso).toContain("(-0.577, +0.577, -0.577)");
      expect(iso).toContain("right");
      expect(iso).toContain("up");
      expect(yield* note(turn(mine, "closed"))).not.toContain("user's screen");

      yield* copies.editAsUser(mine, [
        { _tag: "delete-feature", featureId: OnshapeFeatureId.make("rail") },
      ]);
      expect((yield* notes.of(turn(mine)))[0]?.text).toMatch(/revision 2, 1 feature\./);

      // Two messages while the disk hangs: neither waits long, and only the first one goes to the disk.
      const before = looks;
      copies.beforeReads(Effect.sleep("1 hour"));
      for (const _ of [1, 2]) {
        const asked = yield* Effect.forkChild(notes.of(turn(mine)));
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(asked)).toEqual([]);
      }
      expect(looks).toBe(before + 1);
    }),
  ).pipe(Effect.provide(Layer.merge(TurnNotes.layer, NodeHttpServer.layerTest))),
);

// Failures these guard against: what the user wrote before the context was shortened never reaches the agent, because
// the message that brought it was dropped, or its turn starts again or continues without it. It comes every time. A
// thread without a part gets it. An old file with what somebody wanted is forgotten, or named where there is none.
it.effect("brings what the user wrote before until the agent has it, and then no more", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const copies = yield* importParts(new Map([[mine, blocks("rail", "Rail", [0])]]));
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped();
      const said = {
        type: "user_message",
        id: "said",
        runId: "first",
        ordinal: 1,
        status: "completed",
        messageId: "said",
        createdBy: "user",
        attachments: [],
        text: "Keep the strip empty",
      };
      let items: ReadonlyArray<{ readonly type: string }> = [said];
      const runs = new Map([["first", "completed"]]);
      const shorten = (ordinal: number, runId: string) => {
        const compaction = {
          type: "compaction",
          id: `shortened-${ordinal}`,
          status: "completed",
          runId,
          ordinal,
          providerThreadId: "root",
          providerTurnId: "turn",
        };
        items = [...items, compaction];
      };
      const notes = yield* TurnNotes.TurnNotes;
      const context = yield* Layer.build(
        TurnNote.layer.pipe(
          Layer.provide(noAssembly),
          Layer.provide(Layer.succeed(CadMirror.CadMirror)(copies.mirror)),
          Layer.provide(Layer.succeed(TurnNotes.TurnNotes)(notes)),
          Layer.provideMerge(UserWords.layer),
          Layer.provide(
            storedAs(
              folder,
              () => items,
              () => [...runs].map(([id, status], at) => ({ id, status, ordinal: at + 1 })),
            ),
          ),
        ),
      );
      const words = Context.get(context, UserWords.UserWords);
      const WORDS = "Keep the strip empty";
      /** What the message of a run starts with. */
      const starts = Effect.fnUntraced(function* (run: string, threadId = mine) {
        const all = yield* notes.of(turn(threadId, run));
        runs.set(run, "running");
        return all.map(({ text }) => /Keep the strip empty|CAD-REQ|revision/.exec(text)?.[0]);
      });
      const isInAnswer = Effect.map(words.within(mine), (text) => text?.includes(WORDS) === true);

      expect(yield* starts("a")).toEqual(["revision"]);
      expect(yield* isInAnswer).toBe(false);
      runs.set("a", "completed");
      shorten(2, "a");
      expect(yield* notes.of(turn(other))).toEqual([]);

      // The agent never got the first two. The third runs on, so answers need not say it again.
      expect(yield* starts("b")).toEqual([WORDS, "revision"]);
      runs.set("b", "failed");
      expect(yield* starts("c")).toEqual([WORDS, "revision"]);
      expect(yield* starts("c")).toEqual([WORDS, "revision"]);
      expect(yield* isInAnswer).toBe(false);
      runs.set("c", "completed");
      expect(yield* starts("d")).toEqual(["revision"]);
      expect(yield* isInAnswer).toBe(false);

      // The provider's session was gone, and the same run starts in a new one without notes.
      shorten(3, "c");
      const lost = yield* notes.of(turn(mine, "lost"));
      runs.set("lost", "running");
      yield* Effect.forEach(lost, ({ unsent }) => unsent ?? Effect.void);
      expect(yield* isInAnswer).toBe(true);
      runs.set("lost", "completed");

      // Within a turn, also when a later message was queued and then taken into it.
      shorten(4, "d");
      runs.set("e", "cancelled");
      expect(yield* isInAnswer).toBe(true);
      expect(yield* isInAnswer).toBe(false);
      runs.set("d", "completed");
      expect(yield* starts("f")).toEqual([WORDS, "revision"]);

      // A message that was dropped, and a next turn that could bring no notes.
      runs.set("f", "failed");
      runs.set("g", "running");
      expect(yield* isInAnswer).toBe(true);

      yield* fs.writeFileString(`${folder}/CAD-REQUIREMENTS.md`, "Rollers turn the same way");
      runs.set("g", "completed");
      expect(yield* starts("h")).toEqual([WORDS, "CAD-REQ", "revision"]);
      runs.set("h", "completed");
      expect(yield* starts("i")).toEqual(["CAD-REQ", "revision"]);
      expect(yield* notes.of(turn(other))).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(TurnNotes.layer, NodeHttpServer.layerTest))),
);
