// oxlint-disable effecttsgo/node-builtin-import -- sha256 and gzip, as elsewhere in the server
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import {
  CadDraft,
  CadManifest,
  CadMilestone,
  CadMilestoneDraft,
  CadMilestoneId,
  type CadPartStudioRef,
  MessageId,
  NonNegativeInt,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { sameFeatureJson } from "../batch/sameFeatureJson.ts";
import { contentIdOf, moveToBase } from "./featureList.ts";
import { hasSameTables } from "./variableChanges.ts";

/** A milestone with its draft, in a file of its own that is never written again. */
const StoredMilestone = Schema.Struct({
  formatVersion: Schema.Literal(1),
  milestone: Schema.Struct(Struct.omit(CadMilestone.fields, ["canRestore"])),
  draft: Schema.Struct(Struct.omit(CadMilestoneDraft.fields, ["variableChanges"])),
  /** Changed values, with the tables they were made on. Only when there are any. */
  variables: Schema.optionalKey(
    Schema.Struct({
      studios: CadDraft.fields.variableStudios,
      changes: CadDraft.fields.variableChanges,
    }),
  ),
  /** Only on the state from before this message. */
  messageId: Schema.optionalKey(MessageId),
  /** The copy's then. See the manifest. */
  unseenReferences: CadManifest.fields.unseenReferences,
});
export type StoredMilestone = typeof StoredMilestone.Type;

/**
 * The state that the draft had before a message changed it is kept like a milestone, in a folder of its
 * own. One for each message, so its id says which.
 */
export const requestStateId = (messageId: MessageId) =>
  CadMilestoneId.make(
    `request-${NodeCrypto.createHash("sha256").update(messageId).digest("hex").slice(0, 32)}`,
  );

class DamagedFileError extends Schema.TaggedError<DamagedFileError>()("DamagedFileError", {
  cause: Schema.Defect(),
}) {}

const PACKED = ".json.gz";
/** What a file is called after the number that sorts it. */
const endingsOf = (milestoneId: CadMilestoneId) => [
  `-${milestoneId}.json`,
  `-${milestoneId}${PACKED}`,
];

const StoredMilestoneJson = Schema.fromJsonString(StoredMilestone);
const decode = Schema.decodeEffect(StoredMilestoneJson);
const encode = Schema.encodeEffect(StoredMilestoneJson);

/** The user went back, which made this revision of the draft. Kept beside the states from before messages. */
const WentBack = Schema.Struct({
  revision: NonNegativeInt,
  /** The revision that the draft had where it went back to. */
  to: NonNegativeInt,
  /** The milestone or the message's state that it went back to. */
  toId: CadMilestoneId,
  /** The milestone that holds what the draft was until then. */
  presentId: CadMilestoneId,
});
export type WentBack = typeof WentBack.Type;
const WentBackJson = Schema.fromJsonString(WentBack);
const decodeWentBack = Schema.decodeEffect(WentBackJson);
const encodeWentBack = Schema.encodeEffect(WentBackJson);
const WENT_BACK = ".back";

/** What the thread's draft is made from now. */
interface Base {
  readonly source: CadPartStudioRef | null;
  readonly baseFeatures: CadMilestoneDraft["baseFeatures"];
  readonly variableStudios: CadDraft["variableStudios"];
}

/** What a list needs of a milestone. The drafts themselves are too large to keep in memory. */
interface Summary {
  readonly milestone: CadMilestone;
  /** Of the draft that going back to it would give. Null when that is not possible. */
  readonly contentId: string | null;
  readonly messageId: MessageId | null;
}

/** The draft that going back to a milestone gives. The base stays as Onshape was last read. */
export const draftOn = ({ draft, variables }: StoredMilestone, now: Base) => ({
  // Said also when there are none, or those of the draft before it would stay.
  partLooks: draft.partLooks ?? [],
  workingFeatures: moveToBase(draft.baseFeatures, draft.workingFeatures, now.baseFeatures),
  variableChanges: variables?.changes ?? [],
});

/** Of all of it, because another read of the same microversion can bring ids that were missing. */
const digestOf = (base: Base | null) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(base)).digest("hex");

/**
 * Whether a milestone's draft is one of the very features the thread has as its base now, and of the
 * same tables if it changes any. A draft made from nothing holds nothing of Onshape's, so it belongs to
 * no Part Studio in particular.
 */
export const isOfBase = ({ milestone, draft, variables }: StoredMilestone, now: Base) =>
  (now.baseFeatures.length === 0 ||
    (milestone.source?.documentId === now.source?.documentId &&
      milestone.source?.workspaceId === now.source?.workspaceId &&
      milestone.source?.elementId === now.source?.elementId)) &&
  sameFeatureJson(draft.baseFeatures, now.baseFeatures) &&
  (variables === undefined || hasSameTables(now.variableStudios, variables.studios));

/**
 * Keeps milestones in `folder`, one file each, named so that they sort by age. There is no list to
 * lose, and a file that cannot be read hides one milestone. Callers hold the thread's lock.
 */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  /** By folder, for the base they were compared with. The files never change. */
  const known = new Map<
    string,
    { readonly base: string; readonly byName: ReadonlyMap<string, Summary> }
  >();

  const namesIn = Effect.fn("Milestones.namesIn")(function* (folder: string) {
    if (!(yield* fs.exists(folder))) return [];
    return (yield* fs.readDirectory(folder))
      .filter((name) => name.endsWith(".json") || name.endsWith(PACKED))
      .toSorted();
  });

  /** Null when it cannot be read. It stays where it is, for whoever can repair it. */
  const readFile = (folder: string, name: string) =>
    fs.readFile(path.join(folder, name)).pipe(
      Effect.flatMap((bytes) =>
        Effect.try({
          try: () =>
            new TextDecoder().decode(name.endsWith(PACKED) ? NodeZlib.gunzipSync(bytes) : bytes),
          catch: (cause) => new DamagedFileError({ cause }),
        }),
      ),
      Effect.flatMap(decode),
      Effect.catch((error) =>
        Effect.logError("A CAD milestone cannot be read.", { name, error }).pipe(Effect.as(null)),
      ),
    );

  /** Oldest first. Without a base, none of them can be gone back to. */
  const list = Effect.fn("Milestones.list")(function* (folder: string, now: Base | null) {
    const base = digestOf(now);
    const before = known.get(folder);
    const byName = new Map<string, Summary>();
    for (const name of yield* namesIn(folder)) {
      const earlier = before?.base === base ? before.byName.get(name) : undefined;
      if (earlier !== undefined) {
        byName.set(name, earlier);
        continue;
      }
      const stored = yield* readFile(folder, name);
      // `read` finds a milestone by its file's name, so a copy or a renamed file is none.
      if (stored === null) continue;
      if (!endingsOf(stored.milestone.milestoneId).some((ending) => name.endsWith(ending)))
        continue;
      const canRestore = now !== null && isOfBase(stored, now);
      const {
        workingFeatures = [],
        variableChanges = [],
        partLooks,
      } = canRestore ? draftOn(stored, now) : {};
      byName.set(name, {
        milestone: { ...stored.milestone, canRestore },
        contentId: canRestore
          ? contentIdOf(now.baseFeatures, workingFeatures, variableChanges, partLooks)
          : null,
        messageId: stored.messageId ?? null,
      });
    }
    known.set(folder, { base, byName });
    return [...byName.values()];
  });

  const nameOf = Effect.fn("Milestones.nameOf")(function* (
    folder: string,
    milestoneId: CadMilestoneId,
  ) {
    const endings = endingsOf(milestoneId);
    return (yield* namesIn(folder)).find((name) => endings.some((ending) => name.endsWith(ending)));
  });

  const read = Effect.fn("Milestones.read")(function* (
    folder: string,
    milestoneId: CadMilestoneId,
  ) {
    const name = yield* nameOf(folder, milestoneId);
    return name === undefined ? null : yield* readFile(folder, name);
  });

  const add = Effect.fn("Milestones.add")(function* (
    folder: string,
    stored: Omit<StoredMilestone, "formatVersion">,
    /** Packs the file, and then drops the oldest ones past this. Without it nothing is ever dropped. */
    limit?: { readonly files: number; readonly bytes: number },
  ) {
    // Files that cannot be read keep their place.
    const taken = (yield* namesIn(folder)).map((name) => Number.parseInt(name, 10) || 0);
    const position = String(Math.max(0, ...taken) + 1).padStart(6, "0");
    const contents = yield* encode({ formatVersion: 1, ...stored });
    const file = path.join(folder, `${position}-${stored.milestone.milestoneId}`);
    if (limit === undefined)
      return yield* writeFileStringAtomically({ filePath: `${file}.json`, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFile(`${file}.new`, NodeZlib.gzipSync(contents));
    yield* fs.rename(`${file}.new`, `${file}${PACKED}`);
    let bytes = 0;
    for (const [index, name] of (yield* namesIn(folder)).toReversed().entries()) {
      const one = path.join(folder, name);
      bytes += Number((yield* fs.stat(one)).size);
      // The newest stays however large it is.
      if (index > 0 && (index >= limit.files || bytes > limit.bytes)) yield* fs.remove(one);
    }
  });

  const has = (folder: string, milestoneId: CadMilestoneId) =>
    Effect.map(nameOf(folder, milestoneId), (name) => name !== undefined);

  const noteWentBack = Effect.fn("Milestones.noteWentBack")(function* (
    folder: string,
    note: WentBack,
  ) {
    yield* writeFileStringAtomically({
      filePath: path.join(folder, `${note.revision}${WENT_BACK}`),
      contents: yield* encodeWentBack(note),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  /** Every time the user went back, in no order. */
  const wentBack = Effect.fn("Milestones.wentBack")(function* (folder: string) {
    if (!(yield* fs.exists(folder))) return [];
    const names = (yield* fs.readDirectory(folder)).filter((name) => name.endsWith(WENT_BACK));
    return yield* Effect.forEach(names, (name) =>
      fs.readFileString(path.join(folder, name)).pipe(Effect.flatMap(decodeWentBack)),
    );
  });

  return { list, read, add, has, noteWentBack, wentBack };
});
