import {
  type CadAssembly,
  type CadLocalError,
  CadDraftMate,
  CadMovedTooLate,
  CadPlacedId,
  type CadPlacedOn,
  CadPlacedPart,
  type CadPlacing,
  type CadPlacingEdit,
  CadRequestError,
  IsoDateTime,
  NonNegativeInt,
  type OnshapeMicroversionId,
  type ThreadId,
  type CadThreadInput,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { CanHold, CanMate } from "../enabled.ts";
import { holdTargetOf } from "@t3tools/shared/cadHoldTarget";
import { mateProblem } from "../mates/previewMate.ts";
import { sameJson } from "../mirror/featureList.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import { placeOf } from "./readAssembly.ts";
import { NewId } from "./draftBodies.ts";
import { rigidPlace } from "./rigidPlace.ts";

/** More would be a mistake, and every one is drawn. */
const MAX_PARTS = 1_000;
const MAX_STEPS = 50;

type Snapshot = Pick<CadPlacing, "parts" | "mates">;
// Only for the server after it resolves and previews the picks. The client edit
// schema never accepts a pose for a mate.
type MateEdit =
  | { readonly _tag: "mate"; readonly mate: Omit<CadDraftMate, "mateId"> }
  | { readonly _tag: "unmate"; readonly mateId: string };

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
        /** The robot that the author saw. Without it nothing can be held to a part of it. */
        readonly robotAt?: OnshapeMicroversionId;
        readonly edits: ReadonlyArray<CadPlacingEdit | MateEdit>;
      },
      author: CadPlacedPart["placedBy"],
    ) => Effect.Effect<CadPlacing, CadLocalError>;
    /** Changes nothing where there is nothing to undo or redo. */
    readonly step: (
      input: SeenPlacing & { readonly step: "undo" | "redo" },
    ) => Effect.Effect<CadPlacing, CadLocalError>;
    /** Runs `work` while nobody can change them, or fails with `places-changed` if somebody has. */
    readonly whileAsSeen: <A, E>(
      seen: SeenPlacing,
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | CadLocalError>;
    /** Runs `work` while nobody can change what is on that assembly, if `isRight` says so of it. */
    readonly whileRight: <A, E>(
      input: PlacedOn & { readonly isRight: (now: Snapshot) => boolean },
      work: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | CadLocalError>;
    /** What is on one of the thread's assemblies, whichever is open now. */
    readonly snapshotOn: (input: PlacedOn) => Effect.Effect<Snapshot, CadLocalError>;
    /**
     * These are in Onshape by now, as they were sent. Takes them out, also of what undo and redo lead to, or
     * they would come back and be sent twice. One that has moved since stays as `movedTooLate`.
     */
    readonly settle: (
      input: PlacedOn & {
        readonly sent: ReadonlyArray<CadPlacedPart>;
        readonly mates?: ReadonlyArray<CadDraftMate>;
      },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * The ids that Onshape gave to features of the thread's draft. It does not matter when this comes, or that
     * nobody merged them: `asInDraft` takes those that the draft has by then.
     */
    readonly rename: (
      input: CadThreadInput & { readonly newIds: ReadonlyArray<NewId> },
    ) => Effect.Effect<void, CadLocalError>;
    readonly newIds: (input: CadThreadInput) => Effect.Effect<ReadonlyArray<NewId>, CadLocalError>;
    /** The current state first, null without an assembly, then the newest one after changes. */
    readonly status: (input: CadThreadInput) => Stream.Stream<CadPlacing | null, CadLocalError>;
  }
>()("t3/cad/assembly/CadPlacedParts") {}

const Parts = Schema.Array(CadPlacedPart);
const Entries = Schema.Array(Schema.Union([CadPlacedPart, CadDraftMate]));
type Entries = typeof Entries.Type;
const snapshot = (items: Entries): Snapshot => {
  const parts = items.filter((one) => "placedId" in one);
  const mates = items.filter((one) => "mateId" in one);
  return { parts, ...(mates.length && { mates }) };
};
/** All that a merge can have made of the feature `from`, in the history that began at `since`. */
const NewIds = Schema.fromJsonString(
  Schema.Struct({ formatVersion: Schema.Literal(1), newIds: Schema.Array(NewId) }),
);
const decodeNewIds = Schema.decodeUnknownEffect(NewIds);
const encodeNewIds = Schema.encodeEffect(NewIds);
const noted = {
  revision: NonNegativeInt,
  movedTooLate: Schema.optionalKey(Schema.Array(CadMovedTooLate)),
  agentEditedAt: Schema.optionalKey(IsoDateTime),
};
const Numbers = Schema.Array(NonNegativeInt);
/** Hundreds of parts are in every one of the steps, so the file has each once, and lists of their numbers. */
const Stored = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      ...noted,
      formatVersion: Schema.Literals([2, 3]),
      known: Entries,
      parts: Numbers,
      before: Schema.Array(Numbers),
      after: Schema.Array(Numbers),
    }),
    // As older versions wrote it.
    Schema.Struct({
      ...noted,
      formatVersion: Schema.Literal(1),
      parts: Parts,
      before: Schema.Array(Parts),
      after: Schema.Array(Parts),
    }),
  ]),
);
interface Saved {
  readonly revision: number;
  readonly items: Entries;
  /** What undo and redo lead to, the next step last. */
  readonly before: ReadonlyArray<Entries>;
  readonly after: ReadonlyArray<Entries>;
  readonly movedTooLate?: ReadonlyArray<CadMovedTooLate>;
  readonly agentEditedAt?: string;
}
const decodeStored = Schema.decodeUnknownEffect(Stored);
const encodeStored = Schema.encodeEffect(Stored);
const NOTHING: Saved = { revision: 0, items: [], before: [], after: [] };

/** Null for a missing entry, or one outside every list, which would be lost. */
const savedOf = (stored: typeof Stored.Type): Saved | null => {
  const { formatVersion: _, ...rest } = stored;
  if (!("known" in rest)) {
    // Each once, as `storedOf` needs it.
    const parts = new Map<string, CadPlacedPart>();
    const once = (list: typeof Parts.Type) =>
      list.map((part) => {
        const text = JSON.stringify(part);
        const same = parts.get(text) ?? part;
        parts.set(text, same);
        return same;
      });
    const lists = { before: rest.before.map(once), after: rest.after.map(once) };
    const { parts: current, ...others } = rest;
    return { ...others, ...lists, items: once(current) };
  }
  const { known, parts, before, after, ...others } = rest;
  if (stored.formatVersion === 2 && known.some((one) => "mateId" in one)) return null;
  const used = new Set([parts, ...before, ...after].flat());
  if (used.size !== known.length || known.some((_, at) => !used.has(at))) return null;
  const listed = (numbers: typeof Numbers.Type) => numbers.map((at) => known[at]!);
  return { ...others, items: listed(parts), before: before.map(listed), after: after.map(listed) };
};
const storedOf = ({ items, before, after, ...others }: Saved): typeof Stored.Type => {
  // An edit leaves the parts it does not touch as they are, so one part is one object in all steps.
  const numbers = new Map<Entries[number], number>();
  const numbered = (list: Entries) =>
    list.map((part) => {
      const at = numbers.get(part) ?? numbers.size;
      numbers.set(part, at);
      return at;
    });
  const lists = {
    parts: numbered(items),
    before: before.map(numbered),
    after: after.map(numbered),
  };
  // Older versions must not open the file and silently discard a mate, even in redo.
  const known = [...numbers.keys()];
  return {
    ...others,
    formatVersion:
      known.some((one) => "mateId" in one) || others.movedTooLate?.some((part) => part.mateChange)
        ? 3
        : 2,
    known,
    ...lists,
  };
};

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

/** A copy of somebody else's part can only go in at a version, or it would change by itself. */
const canGoOn = ({ documentId }: CadPlacedOn, { part }: Pick<CadPlacedPart, "part">) =>
  part._tag === "draft" || part.source.versionId !== null || part.source.documentId === documentId;
/** How to ask Onshape for one of several configurations is not known. A list can have one from before. */
const isConfigured = ({ part }: Pick<CadPlacedPart, "part">) =>
  part._tag === "known" && part.source.configuration !== "default";

/** Whether edits could have led here. Otherwise undo would bring back what no edit is allowed to make. */
const isSound = (on: CadPlacedOn, { items, before, after }: Saved) => {
  const lists = [items, ...before, ...after];
  return (
    before.length + after.length <= MAX_STEPS &&
    lists.every((list) => {
      const { parts, mates = [] } = snapshot(list);
      const moving = new Set(mates.map((one) => one.move.id));
      return (
        parts.length <= MAX_PARTS &&
        mates.length <= MAX_PARTS &&
        new Set(parts.map(({ placedId }) => placedId)).size === parts.length &&
        new Set(mates.map(({ mateId }) => mateId)).size === mates.length &&
        moving.size === mates.length &&
        !mates.some((one) => moving.has(one.onto.id))
      );
    }) &&
    // An exact place comes back as the same one.
    [...new Set(lists.flat())].every(
      (one) =>
        rigidPlace(one.place) === one.place &&
        ("part" in one
          ? canGoOn(on, one)
          : rigidPlace(one.move.place) !== null && rigidPlace(one.onto.place) !== null),
    )
  );
};

const make = Effect.gen(function* () {
  const canHold = yield* CanHold;
  const canMate = yield* CanMate;
  const shown = (
    assembly: CadAssembly,
    { revision, items, before, after, movedTooLate = [], agentEditedAt }: Saved,
  ): CadPlacing => ({
    on: placeOf(assembly),
    revision,
    ...snapshot(items),
    movedTooLate,
    ...(agentEditedAt !== undefined && { agentEditedAt }),
    canUndo: before.length > 0,
    canRedo: after.length > 0,
    ...(canHold && { canHold: true }),
  });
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
    const known = (yield* fs.exists(file))
      ? (yield* fs.readFileString(file).pipe(Effect.flatMap(decodeNewIds))).newIds
      : [];
    return { file, known };
  }, Effect.catch(storageFailed));
  /** Nobody else has them, so a file that cannot be read is an error, never an empty list. */
  const loadOn = Effect.fnUntraced(function* ({ threadId, on }: PlacedOn) {
    const file = yield* fileOf(threadId, on);
    const saved = (yield* fs.exists(file))
      ? savedOf(yield* fs.readFileString(file).pipe(Effect.flatMap(decodeStored)))
      : NOTHING;
    if (saved === null || !isSound(on, saved))
      return yield* Effect.fail(`${file} holds unknown changes.`);
    return { file, saved };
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
    write(threadId, file, encodeStored(storedOf(changed)));

  /** One change, seen by nobody before it is saved. `next` gives null when it changes nothing. */
  const loadAsSeen = Effect.fnUntraced(function* ({ threadId, on, revision }: SeenPlacing) {
    const now = yield* load(threadId);
    if (now.saved.revision !== revision || !sameJson(placeOf(now.assembly), on))
      return yield* refuse("places-changed");
    return now;
  });
  const whileAsSeen: CadPlacedParts["Service"]["whileAsSeen"] = (seen, work) =>
    lock.withLock(seen.threadId, Effect.andThen(loadAsSeen(seen), work));

  const whileRight: CadPlacedParts["Service"]["whileRight"] = ({ isRight, ...input }, work) =>
    loadOn(input).pipe(
      Effect.flatMap(({ saved }) =>
        isRight(snapshot(saved.items)) ? Effect.void : Effect.fail(refuse("places-changed")),
      ),
      Effect.andThen(work),
      (effect) => lock.withLock(input.threadId, effect),
    );

  const change = Effect.fn("CadPlacedParts.change")(
    function* (
      seen: SeenPlacing,
      next: (
        saved: Saved,
        assembly: CadAssembly,
      ) => Effect.Effect<Omit<Saved, "revision"> | null, CadLocalError>,
    ) {
      const { threadId, revision } = seen;
      const { assembly, file, saved } = yield* loadAsSeen(seen);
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
    { edits, robotAt, ...seen },
    author,
  ) {
    return yield* change(seen, (saved, assembly) =>
      Effect.gen(function* () {
        const current = snapshot(saved.items);
        const parts = [...current.parts];
        const mates = [...(current.mates ?? [])];
        let movedTooLate = saved.movedTooLate ?? [];
        for (const one of edits) {
          if (one._tag === "mate" || one._tag === "unmate") {
            if (edits.length !== 1) return yield* refuse("not-holdable");
            if (one._tag === "unmate") {
              const index = mates.findIndex((mate) => mate.mateId === one.mateId);
              if (index < 0) return yield* refuse("places-changed");
              mates.splice(index, 1);
            } else {
              if (!canMate || mates.length >= MAX_PARTS) return yield* refuse("not-holdable");
              const problem = mateProblem(assembly, current, one.mate);
              if (problem) return yield* refuse(problem);
              const mateId = yield* random.uuidV4().pipe(Effect.orDie);
              mates.push({ ...one.mate, mateId });
            }
            continue;
          }
          if (
            one._tag !== "place" &&
            mates.some((mate) => mate.move.id === one.placedId || mate.onto.id === one.placedId)
          )
            return yield* refuse("not-holdable");
          const isNote = (part: CadPlacedPart) =>
            one._tag === "take-back" && part.placedId === one.placedId;
          if (movedTooLate.some(isNote)) {
            movedTooLate = movedTooLate.filter((part) => !isNote(part));
            continue;
          }
          const holdTo =
            (one._tag === "place" ? one.holdTo : one._tag === "hold" ? one.to : null) ?? null;
          if (holdTo && mates.some((mate) => mate.move.id === holdTo))
            return yield* refuse("not-holdable");
          const hold = holdTo === null ? null : holdTargetOf(assembly, holdTo);
          if (hold !== null && robotAt !== assembly.ref.microversionId)
            return yield* refuse("places-changed");
          if (typeof hold === "string" || (hold !== null && !canHold))
            return yield* refuse("not-holdable");
          const place = "place" in one ? rigidPlace(one.place) : null;
          if ("place" in one && place === null) return yield* refuse("not-placeable");
          if (one._tag === "place") {
            if (!canGoOn(placeOf(assembly), one) || isConfigured(one) || parts.length === MAX_PARTS)
              return yield* refuse("not-placeable");
            // Onshape's ids have no such start.
            const uuid = yield* random.uuidV4().pipe(Effect.orDie);
            const placedId = CadPlacedId.make(`placed-${uuid}`);
            const { part, name } = one;
            const held = hold && { hold };
            parts.push({ placedId, part, name, place: place!, ...held, placedBy: author });
            continue;
          }
          const index = parts.findIndex(({ placedId }) => placedId === one.placedId);
          if (index === -1) return yield* refuse("unknown-placed-part");
          const { hold: _, ...known } = parts[index]!;
          if (one._tag === "take-back") parts.splice(index, 1);
          // One that is moved stays with what it is held to.
          else if (one._tag === "move") parts[index] = { ...parts[index]!, place: place! };
          else parts[index] = { ...known, ...(hold && { hold }) };
        }
        const items = [...parts, ...mates];
        const isSame = sameJson(items, saved.items);
        // Reading a note is no step, so there is nothing to undo about it.
        if (isSame && movedTooLate.length < (saved.movedTooLate ?? []).length)
          return { ...saved, movedTooLate };
        if (isSame) return null;
        const before = [...saved.before, saved.items].slice(-MAX_STEPS);
        const now = DateTime.formatIso(yield* DateTime.now);
        const byAgent = author === "agent" && { agentEditedAt: now };
        return { items, before, after: [], movedTooLate, ...byAgent };
      }),
    );
  });

  const step: CadPlacedParts["Service"]["step"] = Effect.fn("CadPlacedParts.step")(function* ({
    step,
    ...seen
  }) {
    return yield* change(seen, ({ items, before, after }) => {
      const next = (step === "undo" ? before : after).at(-1);
      if (next === undefined) return Effect.succeed(null);
      return Effect.succeed(
        step === "undo"
          ? { items: next, before: before.slice(0, -1), after: [...after, items] }
          : { items: next, before: [...before, items], after: after.slice(0, -1) },
      );
    });
  });

  const read: CadPlacedParts["Service"]["read"] = ({ threadId }) =>
    load(threadId).pipe(
      Effect.map(({ assembly, saved }) => shown(assembly, saved)),
      (effect) => lock.withLock(threadId, effect),
    );

  const snapshotOn: CadPlacedParts["Service"]["snapshotOn"] = (input) =>
    loadOn(input).pipe(
      Effect.map(({ saved }) => snapshot(saved.items)),
      (effect) => lock.withLock(input.threadId, effect),
    );

  const settle: CadPlacedParts["Service"]["settle"] = Effect.fn("CadPlacedParts.settle")(
    function* ({ threadId, on, sent, mates = [] }) {
      const { file, saved } = yield* loadOn({ threadId, on });
      const asSent = new Map<string, CadPlacedPart>(sent.map((part) => [part.placedId, part]));
      const landed = new Map(mates.map((mate) => [mate.mateId, mate]));
      // A sent part no longer has a local id. No step can restore a mate to
      // that id, even one that was undone just before this click.
      const without = (list: Entries) =>
        list.filter((one) =>
          "placedId" in one
            ? !asSent.has(one.placedId)
            : !asSent.has(one.move.id) &&
              !asSent.has(one.onto.id) &&
              !sameJson(landed.get(one.mateId), one),
        );
      const items = without(saved.items);
      const current = snapshot(saved.items);
      const moved = current.parts.flatMap((part): ReadonlyArray<CadMovedTooLate> => {
        const before = asSent.get(part.placedId);
        if (before === undefined) return [];
        const touches = (mate: CadDraftMate) =>
          mate.move.id === part.placedId || mate.onto.id === part.placedId;
        const wanted = current.mates?.filter(touches) ?? [];
        const went = mates.filter(touches);
        const sent = { place: before.place, hold: before.hold ?? null };
        if (!sameJson(wanted, went)) return [{ ...part, sent, mateChange: { wanted, sent: went } }];
        const isAsSent = sameJson(sent, { place: part.place, hold: part.hold ?? null });
        return isAsSent ? [] : [{ ...part, sent }];
      });
      /** A step that only differed in those parts is none any more. The last one leads to `items`. */
      const steps = (lists: Saved["before"]) =>
        lists.map(without).filter((list, at, all) => !sameJson(list, all[at + 1] ?? items));
      const left = {
        ...saved,
        items,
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
    function* ({ threadId, newIds }) {
      const { file, known } = yield* loadIds(threadId);
      const news = newIds.filter((one) => !known.some((other) => sameJson(one, other)));
      if (news.length === 0) return;
      const encoded = encodeNewIds({ formatVersion: 1, newIds: [...known, ...news] });
      yield* write(threadId, file, encoded);
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const newIds: CadPlacedParts["Service"]["newIds"] = ({ threadId }) =>
    loadIds(threadId).pipe(
      Effect.map(({ known }) => known),
      (effect) => lock.withLock(threadId, effect),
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
            Effect.gen(function* () {
              const known = yield* newIds({ threadId });
              const placing = yield* read({ threadId }).pipe(
                Effect.catchIf(
                  (error) => error._tag === "CadRequestError" && error.reason === "no-assembly",
                  () => Effect.succeed(null),
                ),
              );
              return { placing, known };
            }),
          ),
          // Also when only an id became known, with which a part may be found again.
          Stream.changesWith((one, next) => sameJson(one, next)),
          Stream.map(({ placing }) => placing),
        );
      }),
    );

  return CadPlacedParts.of({
    read,
    edit,
    step,
    whileAsSeen,
    whileRight,
    snapshotOn,
    settle,
    rename,
    newIds,
    status,
  });
});

export const layer = Layer.effect(CadPlacedParts, make);
