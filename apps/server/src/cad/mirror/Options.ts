import {
  type CadDraft,
  type CadMilestone,
  CadOption,
  MessageId,
  NonNegativeInt,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { contentIdOf } from "./featureList.ts";
import { StoredMilestone } from "./Milestones.ts";

export interface Proposal {
  readonly name: string;
  readonly tradeoff: string;
  readonly volumeMm3: number | null;
  readonly shape: string;
  readonly workingFeatures: CadDraft["workingFeatures"];
}

// The entire set is replaced atomically. A crash cannot publish just the first option.
const Group = Schema.Struct({
  historySince: NonNegativeInt,
  start: Schema.String,
  startShape: Schema.String,
  messageId: Schema.NullOr(MessageId),
  items: Schema.Array(
    Schema.Struct({
      shape: Schema.String,
      stored: Schema.Struct({
        ...StoredMilestone.fields,
        milestone: Schema.Struct({ ...StoredMilestone.fields.milestone.fields, option: CadOption }),
      }),
    }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
});
export type Group = typeof Group.Type;
const json = Schema.fromJsonString(Group);

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = Effect.fnUntraced(function* (file: string) {
    if (!(yield* fs.exists(file))) return null;
    return yield* Schema.decodeEffect(json)(yield* fs.readFileString(file));
  });
  const save = Effect.fnUntraced(function* (filePath: string, group: Group) {
    const contents = yield* Schema.encodeEffect(json)(group);
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });
  return { read, save };
});

/** A choice, undo or redo can return to the same contents under a different revision. */
export function summaries(
  group: Group & { readonly beforeSync?: boolean },
  present: string,
): ReadonlyArray<CadMilestone> {
  const current = group.items.find(
    ({ stored: { draft, variables } }) =>
      contentIdOf(
        draft.baseFeatures,
        draft.workingFeatures,
        variables?.changes ?? [],
        draft.partLooks,
      ) === present,
  );
  return group.items.map((item) => {
    const { milestone } = item.stored;
    return {
      ...milestone,
      canRestore: !group.beforeSync && (group.start === present || current !== undefined),
      option: {
        ...milestone.option,
        isCurrent: !group.beforeSync && current === item,
        ...(group.beforeSync && { beforeSync: true as const }),
      },
    };
  });
}
