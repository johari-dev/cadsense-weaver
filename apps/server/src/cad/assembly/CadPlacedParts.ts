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
    /**
     * Keeps these parts as they are while a merge brings them into Onshape: whatever would move them or take
     * them back fails with `part-is-merging`, or it would be lost without a word. Says false, and holds
     * nothing, unless all of them are still placed just so. Whichever assembly is open, and also after a restart.
     */
    readonly hold: (
      input: PlacedOn & { readonly parts: CadPlacing["parts"] },
    ) => Effect.Effect<boolean, CadLocalError>;
    /** The merge did not happen. */
    readonly release: (input: PlacedOn) => Effect.Effect<void, CadLocalError>;
    /**
     * Takes out parts that are in Onshape by now, also from what undo and redo lead to, or they would come
     * back and be sent twice. Whichever assembly is open.
     */
    readonly settle: (
      input: PlacedOn & { readonly placedIds: ReadonlySet<CadPlacedId> },
    ) => Effect.Effect<void, CadLocalError>;
    /** The current state first, null without an assembly, then the newest one after changes. */
    readonly status: (input: CadThreadInput) => Stream.Stream<CadPlacing | null, CadLocalError>;
  }
>()("t3/cad/assembly/CadPlacedParts") {}

const Parts = Schema.Array(CadPlacedPart);
const Saved = Schema.fromJsonString(
  Schema.Struct({
    formatVersion: Schema.Literal(1),
    revision: NonNegativeInt,
    parts: Parts,
    /** What undo and redo lead to, the next step last. */
    before: Schema.Array(Parts),
    after: Schema.Array(Parts),
    /** See `hold`. */
    held: Schema.optionalKey(Schema.Array(CadPlacedId)),
  }),
);
type Saved = typeof Saved.Type;
const decodeSaved = Schema.decodeUnknownEffect(Saved);
const encodeSaved = Schema.encodeEffect(Saved);
const NOTHING: Saved = { formatVersion: 1, revision: 0, parts: [], before: [], after: [] };

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

const shown = (assembly: CadAssembly, { revision, parts, before, after }: Saved): CadPlacing => ({
  on: placeOf(assembly),
  revision,
  parts,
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
  /** Nobody else has them, so a file that cannot be read is an error, never an empty list. */
  const loadOn = Effect.fnUntraced(function* ({ threadId, on }: PlacedOn) {
    const file = yield* fileOf(threadId, on);
    const saved = (yield* fs.exists(file))
      ? yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSaved))
      : NOTHING;
    if (!isSound(on, saved)) return yield* Effect.fail(`${file} holds unknown changes.`);
    return { file, saved };
  }, Effect.catch(storageFailed));
  const load = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { assembly } = yield* assemblies.read({ threadId });
    return { assembly, ...(yield* loadOn({ threadId, on: placeOf(assembly) })) };
  });
  const save = (threadId: ThreadId, file: string, changed: Saved) =>
    encodeSaved(changed).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(storageFailed),
      Effect.andThen(PubSub.publish(changes, threadId)),
    );

  /** One change, seen by nobody before it is saved. `next` gives null when it changes nothing. */
  const change = Effect.fn("CadPlacedParts.change")(
    function* (
      { threadId, on, revision }: SeenPlacing,
      next: (
        saved: Saved,
        assembly: CadAssembly,
      ) => Effect.Effect<Pick<Saved, "parts" | "before" | "after"> | null, CadLocalError>,
    ) {
      const { assembly, file, saved } = yield* load(threadId);
      if (saved.revision !== revision || !sameJson(placeOf(assembly), on))
        return yield* refuse("places-changed");
      const wanted = yield* next(saved, assembly);
      if (wanted === null) return shown(assembly, saved);
      const now = new Map(wanted.parts.map((part) => [part.placedId, part]));
      const isHeld = new Set(saved.held);
      if (
        saved.parts.some(
          (part) => isHeld.has(part.placedId) && !sameJson(now.get(part.placedId) ?? null, part),
        )
      )
        return yield* refuse("part-is-merging");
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
        for (const one of edits) {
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
        if (sameJson(parts, saved.parts)) return null;
        const before = [...saved.before, saved.parts].slice(-MAX_STEPS);
        return { parts, before, after: [] };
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

  const hold: CadPlacedParts["Service"]["hold"] = Effect.fn("CadPlacedParts.hold")(
    function* ({ threadId, on, parts }) {
      const { file, saved } = yield* loadOn({ threadId, on });
      const now = new Map(saved.parts.map((part) => [part.placedId, part]));
      if (!parts.every((part) => sameJson(now.get(part.placedId) ?? null, part))) return false;
      yield* save(threadId, file, { ...saved, held: parts.map(({ placedId }) => placedId) });
      return true;
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const release: CadPlacedParts["Service"]["release"] = Effect.fn("CadPlacedParts.release")(
    function* ({ threadId, on }) {
      const { file, saved } = yield* loadOn({ threadId, on });
      if (saved.held === undefined) return;
      const { held: _, ...free } = saved;
      yield* save(threadId, file, free);
    },
    Effect.uninterruptible,
    (effect, { threadId }) => lock.withLock(threadId, effect),
  );

  const settle: CadPlacedParts["Service"]["settle"] = Effect.fn("CadPlacedParts.settle")(
    function* ({ threadId, on, placedIds }) {
      const { file, saved } = yield* loadOn({ threadId, on });
      const without = (list: Saved["parts"]) =>
        list.filter(({ placedId }) => !placedIds.has(placedId));
      const parts = without(saved.parts);
      /** A step that only differed in those parts is none any more. The last one leads to `parts`. */
      const steps = (lists: Saved["before"]) =>
        lists.map(without).filter((list, at, all) => !sameJson(list, all[at + 1] ?? parts));
      const { held: _, ...free } = saved;
      const left = { ...free, parts, before: steps(saved.before), after: steps(saved.after) };
      if (sameJson(left, saved)) return;
      // The merge is over, so nothing is held any more.
      yield* save(threadId, file, { ...left, revision: saved.revision + 1 });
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

  return CadPlacedParts.of({ read, edit, step, hold, release, settle, status });
});

export const layer = Layer.effect(CadPlacedParts, make);
