import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as Milestones from "./Milestones.ts";

// Failures these guard against: a long thread fills the disk; the newest state goes instead of the
// oldest; a single state larger than the limit is not kept at all.

const stateOf = (index: number, text = "") => {
  const messageId = MessageId.make(`message ${index}`);
  return {
    messageId,
    milestone: {
      milestoneId: Milestones.requestStateId(messageId),
      name: null,
      author: "agent" as const,
      savedAt: "2026-03-17T19:12:28.000Z",
      draftRevision: index,
      source: null,
      partStudio: text || null,
      featureCount: 0,
    },
    draft: { baseFeatures: [], workingFeatures: [] },
  };
};

it.layer(NodeServices.layer, { excludeTestServices: true })("Milestones", (it) => {
  it.effect("drops the oldest states past the limit, by number and by size", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const kept = yield* Milestones.make;
      const folder = path.join(yield* fs.makeTempDirectoryScoped(), "requests");
      const revisions = Effect.map(kept.list(folder, null), (all) =>
        all.map(({ milestone }) => milestone.draftRevision),
      );
      for (const index of [1, 2, 3, 4])
        yield* kept.add(folder, stateOf(index), { files: 3, bytes: 1e9 });
      expect(yield* revisions).toEqual([2, 3, 4]);

      const [name] = yield* fs.readDirectory(folder);
      const size = Number((yield* fs.stat(path.join(folder, name!))).size);
      yield* kept.add(folder, stateOf(5), { files: 100, bytes: size * 2.5 });
      expect(yield* revisions).toEqual([4, 5]);
      yield* kept.add(folder, stateOf(6), { files: 100, bytes: 1 });
      expect(yield* revisions).toEqual([6]);
    }).pipe(Effect.scoped),
  );
});
