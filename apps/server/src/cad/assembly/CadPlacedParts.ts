import {
  type CadAssembly,
  type CadLocalError,
  CadPlacedId,
  type CadPlacedOn,
  CadPlacedPart,
  type CadPlacing,
  type CadPlacingEdit,
  CadRequestError,
  NonNegativeInt,
  OnshapeFeatureId,
  type ThreadId,
  type CadThreadInput,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { sameJson } from "../mirror/featureList.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import { placeOf } from "./readAssembly.ts";
import { rigidPlace } from "./rigidPlace.ts";

/** More would be a mistake, and every one is drawn. */
const MAX_PARTS = 1_000;
const MAX_STEPS = 50;

interface PlacedOn extends CadThreadInput, Pick<CadPlacing, "on"> {}

/** The list that an edit was made on. */
interface SeenPlacing extends CadThreadInput, Pick<CadPlacing, "on" | "revision"> {}

/**
 * The parts that were put on a thread's assembly here and are not in Onshape. Each assembly of a thread has
 * its own, which are still there when it is opened again. Apart from the thread's open part and its draft,
 * because those are replaced and start over for reasons of their own. Never contacts Onshape.
 */
export class CadPlacedParts extends Context.Service<
  CadPlacedParts,
  {
    /** Fails with `no-assembly` when there is none. */
    readonly read: (input: CadThreadInput) => Effect.Effect<CadPlacing, CadLocalError>;
    /**
     * All of the edits, or none. Fails with `places-changed` when that is not the list as it is now, also
     * because another assembly is open.
     */
    readonly edit: (
      input: SeenPlacing & {
        readonly edits: ReadonlyArray<CadPlacingEdit>;
      },
      author: CadPlacedPart["placedBy"],
    ) => Effect.Effect<CadPlacing, CadLocalError>;
    /** Changes nothing where there is nothing to undo or redo. */
    readonly step: (
      input: SeenPlacing & { readonly step: "undo" | "redo" },
    ) => Effect.Effect<CadPlacing, CadLocalError>;
    /** What is on one of the thread's assemblies, whichever is open now. */
    readonly partsOn: (input: PlacedOn) => Effect.Effect<CadPlacing["parts"], CadLocalError>;
    /**
     * These are in Onshape by now, as they were sent. Takes them out, also of what undo and redo lead to, or
     * they would come back and be sent twice. One that has moved since stays as `movedTooLate`.
     */
    readonly settle: (
      input: PlacedOn & { readonly sent: ReadonlyArray<CadPlacedPart> },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * The ids that Onshape has for features of the thread's draft. They count once `adoptIds` finds them in the
     * draft, which gets them with the sync after a merge. So this may come before anybody knows of a merge.
     */
    readonly rename: (
      input: CadThreadInput & { readonly pairs: ReadonlyArray<NewId> },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * Parts of the draft follow its features to their new ids, on every assembly of the thread and in every step,
     * or they would be of nothing. For good, because somebody may give a new feature the old id. Call it
     * whenever the draft may have got them. The revisions stay.
     */
    readonly adoptIds: (
      input: CadThreadInput & { readonly inDraft: ReadonlySet<OnshapeFeatureId> },
    ) => Effect.Effect<void, CadLocalError>;
    /** The current state first, null without an assembly, then the newest one after changes. */
    readonly status: (input: CadThreadInput) => Stream.Stream<CadPlacing | null, CadLocalError>;
  }
>()("t3/cad/assembly/CadPlacedParts") {}

const Parts = Schema.Array(CadPlacedPart);
const NewId = Schema.Struct({ from: OnshapeFeatureId, to: OnshapeFeatureId });
export type NewId = typeof NewId.Type;
/** One file for the thread, because a list is only read again when its assembly is opened. */
const NewIds = Schema.fromJsonString(
  Schema.Struct({
    formatVersion: Schema.Literal(1),
    expected: Schema.Array(NewId),
    /** In the order in which the draft got them. An old id can be in it twice, for two features. */
    adopted: Schema.Array(NewId),
  }),
);
type NewIds = typeof NewIds.Type;
const decodeNewIds = Schema.decodeUnknownEffect(NewIds);
const encodeNewIds = Schema.encodeEffect(NewIds);
const Saved = Schema.fromJsonString(
  Schema.Struct({
    formatVersion: Schema.Literal(1),
    revision: NonNegativeInt,
    parts: Parts,
    /** What undo and redo lead to, the next step last. */
    before: Schema.Array(Parts),
    after: Schema.Array(Parts),
    movedTooLate: Schema.optionalKey(Parts),
    /** How many of the thread's `adopted` ids these parts have followed. */
    adoptedUpTo: Schema.optionalKey(NonNegativeInt),
  }),
);
type Saved = typeof Saved.Type;
const decodeSaved = Schema.decodeUnknownEffect(Saved);
const encodeSaved = Schema.encodeEffect(Saved);
const NOTHING: Saved = { formatVersion: 1, revision: 0, parts: [], before: [], after: [] };

/** The list with each part named as the draft names it by now. */
const followed = (saved: Saved, { adopted }: NewIds): Saved => {
  const news = adopted.slice(saved.adoptedUpTo ?? 0);
  if (news.length === 0) return saved;
  const renamed = (list: Saved["parts"]) =>
    list.map((one) => {
      if (one.part._tag !== "draft") return one;
      const madeBy = news.reduce((id, { from, to }) => (id === from ? to : id), one.part.madeBy);
      return { ...one, part: { ...one.part, madeBy } };
    });
  return {
    ...saved,
    parts: renamed(saved.parts),
    before: saved.before.map(renamed),
    after: saved.after.map(renamed),
    adoptedUpTo: adopted.length,
  };
};

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

const shown = (
  assembly: CadAssembly,
  { revision, parts, before, after, movedTooLate = [] }: Saved,
): CadPlacing => ({
  on: placeOf(assembly),
  revision,
  parts,
  movedTooLate,
  canUndo: before.length > 0,
  canRedo: after.length > 0,
});

/** A copy of somebody else's part can only go in at a version, or it would change by itself. */
const canGoOn = ({ documentId }: CadPlacedOn, { part }: Pick<CadPlacedPart, "part">) =>
  part._tag === "draft" || part.source.versionId !== null || part.source.documentId === documentId;
/** How to ask Onshape for one of several configurations is not known. A list can have one from before. */
const isConfigured = ({ part }: Pick<CadPlacedPart, "part">) =>
  part._tag === "known" && part.source.configuration !== "default";

/** Whether edits could have led here. Otherwise undo would bring back what no edit is allowed to make. */
const isSound = (on: CadPlacedOn, { parts, before, after }: Saved) =>
  before.length + after.length <= MAX_STEPS &&
  [parts, ...before, ...after].every(
    (list) =>
      list.length <= MAX_PARTS &&
      // An exact place comes back as the same one.
      list.every((one) => canGoOn(on, one) && rigidPlace(one.place) === one.place),
  );

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* KeyedLock.make<ThreadId>();
  const changes = yield* PubSub.unbounded<ThreadId>();

  const storageFailed = (cause: unknown) =>
    Effect.logError("Could not keep the parts placed on a CAD assembly.", { cause }).pipe(
      Effect.andThen(Effect.fail(refuse("storage-failed"))),
    );
  /** The same for every version of an assembly, because a sync does not change what was placed. */
  const fileOf = (threadId: ThreadId, { documentId, workspaceId, elementId }: CadPlacedOn) => {
    const name = JSON.stringify([threadId, documentId, workspaceId, elementId]);
    return digest
      .digestHex(Digest.sha256, new TextEncoder().encode(name))
      .pipe(Effect.map((hash) => path.join(stateDir, "cad-assemblies", "placed", `${hash}.json`)));
  };
  const idsFileOf = (threadId: ThreadId) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(
        Effect.map((hash) => path.join(stateDir, "cad-assemblies", "placed", `${hash}.ids.json`)),
      );
  const loadIds = Effect.fnUntraced(function* (threadId: ThreadId) {
    const file = yield* idsFileOf(threadId);
    const none: NewIds = { formatVersion: 1, expected: [], adopted: [] };
    const ids = (yield* fs.exists(file))
      ? yield* fs.readFileString(file).pipe(Effect.flatMap(decodeNewIds))
      : none;
    return { file, ids };
  });
  /** Nobody else has them, so a file that cannot be read is an error, never an empty list. */
  const loadOn = Effect.fnUntraced(function* ({ threadId, on }: PlacedOn) {
    const file = yield* fileOf(threadId, on);
    const { ids } = yield* loadIds(threadId);
    const saved = (yield* fs.exists(file))
      ? yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSaved))
      : { ...NOTHING, adoptedUpTo: ids.adopted.length };
    if (!isSound(on, saved)) return yield* Effect.fail(`${file} holds unknown changes.`);
    return { file, saved: followed(saved, ids) };
  }, Effect.catch(storageFailed));
  const load = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { assembly } = yield* assemblies.read({ threadId });
    return { assembly, ...(yield* loadOn({ threadId, on: placeOf(assembly) })) };
  });
  const write = <E>(threadId: ThreadId, file: string, encoded: Effect.Effect<string, E>) =>
    encoded.pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(storageFailed),
      Effect.andThen(PubSub.publish(changes, threadId)),
    );
  const save = (threadId: ThreadId, file: string, changed: Saved) =>
    write(threadId, file, encodeSaved(changed));

  /** One change, seen by nobody before it is saved. `next` gives null when it changes nothing. */
  const change = Effect.fn("CadPlacedParts.change")(
    function* (
      { threadId, on, revision }: SeenPlacing,
      next: (
        saved: Saved,
        assembly: CadAssembly,
      ) => Effect.Effect<Omit<Saved, "revision" | "formatVersion"> | null, CadLocalError>,
    ) {
      const { assembly, file, saved } = yield* load(threadId);
      if (saved.revision !== revision || !sameJson(placeOf(assembly), on))
        return yield* refuse("places-changed");
      const wanted = yield* next(saved, assembly);
      if (wanted === null) return shown(assembly, saved);
      const changed: Saved = { ...saved, ...wanted, revision: revision + 1 };
      yield* save(threadId, file, changed);
      return shown(assembly, changed);
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const edit: CadPlacedParts["Service"]["edit"] = Effect.fn("CadPlacedParts.edit")(function* (
    { edits, ...seen },
    author,
  ) {
    return yield* change(seen, (saved, assembly) =>
      Effect.gen(function* () {
        const parts = [...saved.parts];
        let movedTooLate = saved.movedTooLate ?? [];
        for (const one of edits) {
          const isNote = (part: CadPlacedPart) =>
            one._tag === "take-back" && part.placedId === one.placedId;
          if (movedTooLate.some(isNote)) {
            movedTooLate = movedTooLate.filter((part) => !isNote(part));
            continue;
          }
          const place = one._tag === "take-back" ? null : rigidPlace(one.place);
          if (one._tag !== "take-back" && place === null) return yield* refuse("not-placeable");
          if (one._tag === "place") {
            if (!canGoOn(placeOf(assembly), one) || isConfigured(one) || parts.length === MAX_PARTS)
              return yield* refuse("not-placeable");
            // Onshape's ids have no such start.
            const uuid = yield* random.uuidV4().pipe(Effect.orDie);
            const placedId = CadPlacedId.make(`placed-${uuid}`);
            const { part, name } = one;
            parts.push({ placedId, part, name, place: place!, placedBy: author });
            continue;
          }
          const index = parts.findIndex(({ placedId }) => placedId === one.placedId);
          if (index === -1) return yield* refuse("unknown-placed-part");
          if (place === null) parts.splice(index, 1);
          else parts[index] = { ...parts[index]!, place };
        }
        const isSame = sameJson(parts, saved.parts);
        // Reading a note is no step, so there is nothing to undo about it.
        if (isSame && movedTooLate.length < (saved.movedTooLate ?? []).length)
          return { ...saved, movedTooLate };
        if (isSame) return null;
        const before = [...saved.before, saved.parts].slice(-MAX_STEPS);
        return { parts, before, after: [], movedTooLate };
      }),
    );
  });

  const step: CadPlacedParts["Service"]["step"] = Effect.fn("CadPlacedParts.step")(function* ({
    step,
    ...seen
  }) {
    return yield* change(seen, ({ parts, before, after }) => {
      const next = (step === "undo" ? before : after).at(-1);
      if (next === undefined) return Effect.succeed(null);
      return Effect.succeed(
        step === "undo"
          ? { parts: next, before: before.slice(0, -1), after: [...after, parts] }
          : { parts: next, before: [...before, parts], after: after.slice(0, -1) },
      );
    });
  });

  const read: CadPlacedParts["Service"]["read"] = ({ threadId }) =>
    load(threadId).pipe(
      Effect.map(({ assembly, saved }) => shown(assembly, saved)),
      (effect) => lock.withLock(threadId, effect),
    );

  const partsOn: CadPlacedParts["Service"]["partsOn"] = (input) =>
    loadOn(input).pipe(
      Effect.map(({ saved }) => saved.parts),
      (effect) => lock.withLock(input.threadId, effect),
    );

  const settle: CadPlacedParts["Service"]["settle"] = Effect.fn("CadPlacedParts.settle")(
    function* ({ threadId, on, sent }) {
      const { file, saved } = yield* loadOn({ threadId, on });
      const asSent = new Map(sent.map((part) => [part.placedId, part]));
      const without = (list: Saved["parts"]) =>
        list.filter(({ placedId }) => !asSent.has(placedId));
      const parts = without(saved.parts);
      const moved = saved.parts.filter((part) => {
        const before = asSent.get(part.placedId);
        return before !== undefined && !sameJson(before.place, part.place);
      });
      /** A step that only differed in those parts is none any more. The last one leads to `parts`. */
      const steps = (lists: Saved["before"]) =>
        lists.map(without).filter((list, at, all) => !sameJson(list, all[at + 1] ?? parts));
      const left = {
        ...saved,
        parts,
        before: steps(saved.before),
        after: steps(saved.after),
        movedTooLate: [...(saved.movedTooLate ?? []), ...moved],
      };
      if (sameJson(left, { movedTooLate: [], ...saved })) return;
      yield* save(threadId, file, { ...left, revision: saved.revision + 1 });
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const rename: CadPlacedParts["Service"]["rename"] = Effect.fn("CadPlacedParts.rename")(
    function* ({ threadId, pairs }) {
      const { file, ids } = yield* loadIds(threadId).pipe(Effect.catch(storageFailed));
      const known = [...ids.expected, ...ids.adopted];
      const news = pairs.filter((pair) => !known.some((one) => sameJson(one, pair)));
      if (news.length === 0) return;
      const expected = [...ids.expected, ...news];
      yield* write(threadId, file, encodeNewIds({ ...ids, expected }));
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const adoptIds: CadPlacedParts["Service"]["adoptIds"] = Effect.fn("CadPlacedParts.adoptIds")(
    function* ({ threadId, inDraft }) {
      const { file, ids } = yield* loadIds(threadId).pipe(Effect.catch(storageFailed));
      const isThere = ({ from, to }: NewId) => !inDraft.has(from) && inDraft.has(to);
      const found = ids.expected.filter(isThere);
      if (found.length === 0) return;
      // One feature that got into main twice. Which of them was meant, nobody knows.
      const isClear = ({ from }: NewId) => found.filter((one) => one.from === from).length === 1;
      yield* write(
        threadId,
        file,
        encodeNewIds({
          ...ids,
          expected: ids.expected.filter((one) => !isThere(one)),
          adopted: [...ids.adopted, ...found.filter(isClear)],
        }),
      );
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const status: CadPlacedParts["Service"]["status"] = ({ threadId }) =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (announced) => {
        const edits = Stream.fromSubscription(announced).pipe(
          Stream.filter((changed) => changed === threadId),
        );
        // The first one is there at once. After that another assembly has other parts.
        return assemblies.status({ threadId }).pipe(
          Stream.map((status) => status?.ref ?? null),
          Stream.changesWith(sameJson),
          Stream.merge(edits),
          Stream.mapEffect(() =>
            read({ threadId }).pipe(
              Effect.catchIf(
                (error) => error._tag === "CadRequestError" && error.reason === "no-assembly",
                () => Effect.succeed(null),
              ),
            ),
          ),
          Stream.changesWith<CadPlacing | null>(sameJson),
        );
      }),
    );

  return CadPlacedParts.of({ read, edit, step, partsOn, settle, rename, adoptIds, status });
});

export const layer = Layer.effect(CadPlacedParts, make);
