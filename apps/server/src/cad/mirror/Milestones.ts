import { CadMilestone, CadMilestoneDraft, type CadMilestoneId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { sameFeatureJson } from "../batch/sameFeatureJson.ts";

/** A milestone with its draft, in a file of its own that is never written again. */
const StoredMilestone = Schema.Struct({
  formatVersion: Schema.Literal(1),
  milestone: Schema.Struct(Struct.omit(CadMilestone.fields, ["canRestore"])),
  draft: CadMilestoneDraft,
});
export type StoredMilestone = typeof StoredMilestone.Type;

const StoredMilestoneJson = Schema.fromJsonString(StoredMilestone);
const decode = Schema.decodeEffect(StoredMilestoneJson);
const encode = Schema.encodeEffect(StoredMilestoneJson);

export const isSameBase = (
  { baseFeatures }: CadMilestoneDraft,
  now: CadMilestoneDraft["baseFeatures"],
) => sameFeatureJson(baseFeatures, now);

/**
 * Keeps milestones in `folder`, one file each, named so that they sort by age. There is no list to
 * lose, and one damaged file hides one milestone. Callers hold the thread's lock.
 */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const list = Effect.fn("Milestones.list")(function* (folder: string) {
    if (!(yield* fs.exists(folder))) return [];
    const names = (yield* fs.readDirectory(folder)).filter((name) => name.endsWith(".json"));
    const read = yield* Effect.forEach(
      names.toSorted(),
      (name) =>
        fs.readFileString(path.join(folder, name)).pipe(
          Effect.flatMap(decode),
          Effect.map((stored) => [stored]),
          // Left where it is, for whoever can repair it.
          Effect.catchTags({
            SchemaError: (error) =>
              Effect.logError("A CAD milestone is damaged.", { name, error }).pipe(Effect.as([])),
          }),
        ),
      { concurrency: 8 },
    );
    return read.flat();
  });

  const add = Effect.fn("Milestones.add")(function* (
    folder: string,
    position: number,
    { milestone, draft }: Omit<StoredMilestone, "formatVersion">,
  ) {
    const name = `${String(position).padStart(6, "0")}-${milestone.milestoneId}.json`;
    const contents = yield* encode({ formatVersion: 1, milestone, draft });
    yield* writeFileStringAtomically({ filePath: path.join(folder, name), contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  /** The place of the next milestone. Damaged ones keep theirs. */
  const nextPosition = Effect.fn("Milestones.nextPosition")(function* (folder: string) {
    if (!(yield* fs.exists(folder))) return 1;
    const taken = (yield* fs.readDirectory(folder)).map((name) => Number.parseInt(name, 10) || 0);
    return Math.max(0, ...taken) + 1;
  });

  const find = (all: ReadonlyArray<StoredMilestone>, milestoneId: CadMilestoneId) =>
    all.find(({ milestone }) => milestone.milestoneId === milestoneId);

  return { list, add, nextPosition, find };
});
