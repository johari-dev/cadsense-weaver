import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { OnshapeFeatureId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as TurnNotes from "../../../orchestration-v2/TurnNotes.ts";
import { importParts } from "./localCopies.testkit.ts";
import { blocks } from "./plate.testkit.ts";
import * as TurnNote from "./turnNote.ts";

const mine = ThreadId.make("thread-mine");
const other = ThreadId.make("thread-other");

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
        ),
      );
      const [first] = yield* notes.of(mine);
      expect(first).toContain("revision 1, 2 features");
      expect(first).toContain("rail extrude");
      expect(yield* notes.of(other)).toEqual([]);
      expect(reads).toBe(1);

      yield* copies.editAsUser(mine, [
        { _tag: "delete-feature", featureId: OnshapeFeatureId.make("rail") },
      ]);
      expect((yield* notes.of(mine))[0]).toMatch(/revision 2, 1 feature\./);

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
