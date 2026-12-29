import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  type CadLocalError,
  type CadPlace,
  type CadPlaceablePart,
  type CadPlacing,
  type CadPlacingEdit,
  CadPlacedId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import { isHeldLate } from "@t3tools/shared/cadAssembly";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CanHold, CanMate } from "../enabled.ts";
import * as CadModels from "../models/CadModels.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadPlacedParts from "./CadPlacedParts.ts";

// The failures (K1 to K10) are in the lane's list for keeping placed parts. Everything is real but Onshape,
// which has two assemblies without a piece.

const id = (digit: string) => digit.repeat(24);
const threadId = ThreadId.make("mine");
const other = ThreadId.make("other");
const DOCUMENT = OnshapeDocumentId.make(id("d"));
const linkTo = (tab: string) =>
  `https://cad.onshape.com/documents/${DOCUMENT}/w/${id("9")}/e/${id(tab)}`;
const [ROBOT, SECOND] = [linkTo("a"), linkTo("b")];
const onTab = (tab: string) => ({
  documentId: DOCUMENT,
  workspaceId: OnshapeWorkspaceId.make(id("9")),
  elementId: OnshapeElementId.make(id(tab)),
});

const plate = (documentId = DOCUMENT, versionId: OnshapeVersionId | null = null) =>
  ({
    _tag: "known",
    source: {
      documentId,
      elementId: OnshapeElementId.make(id("4")),
      microversionId: OnshapeMicroversionId.make(id("1")),
      versionId,
      configuration: "default",
    },
    partId: "JHD",
  }) satisfies CadPlaceablePart;
const brace = {
  _tag: "draft",
  madeBy: OnshapeFeatureId.make("own-1"),
  nth: 0,
  since: 1,
} satisfies CadPlaceablePart;
const at = (x: number, y = 0, z = 0): CadPlace => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const place = (x: number, name = "Plate", part: CadPlaceablePart = plate()) =>
  ({ _tag: "place", name, part, place: at(x) }) satisfies CadPlacingEdit;

const makeWorld = Effect.gen(function* () {
  const onshape = {
    now: id("1"),
    /** What is on each robot, by its id. */
    pieces: [] as ReadonlyArray<{ readonly id: string; readonly partId: string }>,
  };
  const bridge = OnshapeBridge.OnshapeBridge.of({
    call: ({ path }) =>
      Effect.sync(() => {
        const elementId = /\/e\/([0-9a-f]{24})/.exec(path)?.[1];
        const ref = { documentId: DOCUMENT, documentMicroversion: onshape.now, elementId };
        const body = path.startsWith("/assemblies/")
          ? {
              rootAssembly: {
                ...ref,
                features: [],
                patterns: [],
                instances: onshape.pieces.map((one) => ({
                  ...ref,
                  ...one,
                  elementId: id("4"),
                  name: `${one.id} <1>`,
                  type: "Part",
                  suppressed: false,
                })),
                occurrences: onshape.pieces.map((one) => ({
                  path: [one.id],
                  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                  fixed: false,
                })),
              },
              subAssemblies: [],
            }
          : ["a", "b"].map((tab) => ({ id: id(tab), name: `Robot ${tab}` }));
        return { status: 200, headers: {}, body };
      }),
    session: Stream.make({ _tag: "signed-in", accountId: id("c"), name: "Someone" } as never),
  });
  const assemblies = Context.get(
    yield* Layer.build(
      CadAssemblies.layer.pipe(Layer.provide(Layer.succeed(OnshapeBridge.OnshapeBridge, bridge))),
    ),
    CadAssemblies.CadAssemblies,
  );
  const context = yield* Effect.context<Layer.Services<typeof CadPlacedParts.layer>>().pipe(
    Effect.provideService(CadAssemblies.CadAssemblies, assemblies),
  );
  const startWith = ({
    canHold,
    canMate = false,
  }: {
    readonly canHold: boolean;
    readonly canMate?: boolean;
  }) =>
    Layer.build(Layer.fresh(CadPlacedParts.layer)).pipe(
      Effect.map(Context.get(CadPlacedParts.CadPlacedParts)),
      Effect.provideService(CanHold, canHold),
      Effect.provideService(CanMate, canMate),
      Effect.provide(context),
    );
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const folder = `${stateDir}/cad-assemblies/placed`;
  return {
    fs,
    onshape,
    assemblies,
    /** Starts the service. A second time is as after a restart. */
    start: startWith({ canHold: true }),
    withMates: startWith({ canHold: true, canMate: true }),
    startWithoutHolds: startWith({ canHold: false }),
    open: (url: string, thread = threadId) => assemblies.open({ threadId: thread, url }),
    files: fs
      .readDirectory(folder)
      .pipe(Effect.map((names) => names.map((name) => `${folder}/${name}`))),
  };
});
type World = Effect.Success<typeof makeWorld>;
type Service = CadPlacedParts.CadPlacedParts["Service"];

const layer = CadModels.layer.pipe(
  Layer.provideMerge(AssetSigner.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "cad-placed-parts-test-" }),
  ),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);
/** Starts with the first robot open. */
const live = <A, E>(
  name: string,
  test: (
    service: Service,
    world: World,
  ) => Effect.Effect<A, E, Scope.Scope | Effect.Services<typeof makeWorld>>,
) =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.open(ROBOT);
      return yield* test(yield* world.start, world);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
const reasonOf = <A>(effect: Effect.Effect<A, CadLocalError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => ("reason" in error ? error.reason : error._tag)),
  );
const edit = (
  service: Service,
  revision: number,
  edits: ReadonlyArray<CadPlacingEdit>,
  author: "user" | "agent" = "agent",
  robotAt = id("1"),
) =>
  service.edit(
    {
      threadId,
      on: onTab("a"),
      revision,
      robotAt: OnshapeMicroversionId.make(robotAt),
      edits,
    },
    author,
  );
const namesIn = ({ parts }: { readonly parts: ReadonlyArray<{ readonly name: string }> }) =>
  parts.map(({ name }) => name);

live("K1 K3 refuses an edit of an old list, and one of a part that is gone", (service) =>
  Effect.gen(function* () {
    const empty = yield* service.read({ threadId });
    expect(empty).toEqual({
      on: onTab("a"),
      revision: 0,
      parts: [],
      movedTooLate: [],
      canUndo: false,
      canRedo: false,
      canHold: true,
    });
    const one = yield* edit(service, 0, [place(0.1, "Left"), place(0.2, "Right")]);
    expect(yield* reasonOf(edit(service, 0, [place(0.3)]))).toBe("places-changed");
    const [left, right] = one.parts;
    const { placedId } = left!;
    const gone = CadPlacedId.make("placed-nothing");
    // All or nothing: the first of the two would fit.
    const wrong = edit(service, one.revision, [
      { _tag: "take-back", placedId },
      { _tag: "move", placedId: gone, place: at(1) },
    ]);
    expect(yield* reasonOf(wrong)).toBe("unknown-placed-part");
    expect(yield* service.read({ threadId })).toEqual(one);
    const two = yield* edit(
      service,
      one.revision,
      [
        { _tag: "take-back", placedId },
        { _tag: "move", placedId: right!.placedId, place: at(0.5) },
      ],
      "user",
    );
    // Moved by the user, and still the agent's part.
    expect(two.parts).toEqual([{ ...right!, place: at(0.5), placedBy: "agent" }]);
  }),
);

live("K2 only takes places that turn and move, and keeps them exact", (service) =>
  Effect.gen(function* () {
    const refused: Record<string, CadPlace> = {
      mirrored: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      stretched: [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      sheared: [1, 0, 0, 0, 0.5, 0.866, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      // Row by row, as Onshape has it.
      "the other way round": [1, 0, 0, 0.1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      "a kilometer away": at(1_000),
    };
    for (const [name, wrong] of Object.entries(refused)) {
      const reason = yield* reasonOf(edit(service, 0, [{ ...place(0), place: wrong }]));
      assert.strictEqual(reason, "not-placeable", name);
    }
    // 46 degrees with few digits, as a model writes it.
    const [c, s] = [0.694658, 0.71934];
    const turned: CadPlace = [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0.1, 0.2, 0.3, 1];
    const { parts } = yield* edit(service, 0, [{ ...place(0), place: turned }]);
    const kept = parts[0]!.place;
    kept.forEach((value, at) => expect(value).toBeCloseTo(turned[at]!, 5));
    expect(Math.hypot(kept[4]!, kept[5]!, kept[6]!)).toBeCloseTo(1, 14);
    expect(kept.slice(12)).toEqual([0.1, 0.2, 0.3, 1]);
  }),
);

live("K2 takes a part of the robot's document, one at a version, and one of the draft", (service) =>
  Effect.gen(function* () {
    const elsewhere = OnshapeDocumentId.make(id("e"));
    const loose = edit(service, 0, [place(0, "Loose", plate(elsewhere))]);
    expect(yield* reasonOf(loose)).toBe("not-placeable");
    // Nobody knows how to ask Onshape for one of several configurations.
    const long = plate();
    const source = { ...long.source, configuration: "Length=300 mm" };
    const configured = edit(service, 0, [place(0, "Long", { ...long, source })]);
    expect(yield* reasonOf(configured)).toBe("not-placeable");
    const placing = yield* edit(service, 0, [
      place(0, "Plate"),
      place(0, "Motor", plate(elsewhere, OnshapeVersionId.make(id("3")))),
      place(0, "Brace", brace),
    ]);
    expect(namesIn(placing)).toEqual(["Plate", "Motor", "Brace"]);
    expect(new Set(placing.parts.map(({ placedId }) => placedId)).size).toBe(3);
  }),
);

live("K4 undo and redo go one step at a time, whoever made it", (service) =>
  Effect.gen(function* () {
    const step = (revision: number, step: "undo" | "redo") =>
      service.step({ threadId, on: onTab("a"), revision, step });
    const one = yield* edit(service, 0, [place(0, "One")]);
    const two = yield* edit(service, one.revision, [place(0, "Two")], "user");
    const undone = yield* step(two.revision, "undo");
    expect(namesIn(undone)).toEqual(["One"]);
    expect([undone.canUndo, undone.canRedo]).toEqual([true, true]);
    expect(undone.revision).toBeGreaterThan(two.revision);
    const redone = yield* step(undone.revision, "redo");
    expect(redone.parts).toEqual(two.parts);
    expect(yield* reasonOf(step(undone.revision, "undo"))).toBe("places-changed");
    // Nothing leads forward any more after another edit.
    const again = yield* step(redone.revision, "undo");
    const three = yield* edit(service, again.revision, [place(0, "Three")]);
    expect([namesIn(three), three.canRedo]).toEqual([["One", "Three"], false]);
    // Where there is nothing to go to, nothing changes.
    expect(yield* step(three.revision, "redo")).toEqual(three);
    // Nor is an edit that changes nothing a step of its own.
    const same = { _tag: "move", placedId: three.parts[0]!.placedId, place: at(0) } as const;
    expect(yield* edit(service, three.revision, [same])).toEqual(three);
  }),
);

// W6 of the send from the robot, which closes a part for them.
live("nobody changes them while something is done for them as they were seen", (service) =>
  Effect.gen(function* () {
    const one = yield* edit(service, 0, [place(0, "One")]);
    const seen = { threadId, on: one.on, revision: one.revision };
    const started = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const work = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(done)),
      Effect.as("closed"),
    );
    const working = yield* Effect.forkChild(service.whileAsSeen(seen, work));
    yield* Deferred.await(started);
    const undoing = yield* Effect.forkChild(service.step({ ...seen, step: "undo" }));
    yield* Effect.yieldNow;
    expect(undoing.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(done, undefined);
    expect(yield* Fiber.join(working)).toBe("closed");
    expect(namesIn(yield* Fiber.join(undoing))).toEqual([]);
    const late = service.whileAsSeen(seen, Effect.die("They have changed since."));
    expect(yield* reasonOf(late)).toBe("places-changed");
  }),
);

// S1 of the one-click send, which merges what the user placed.
live("nobody moves them between the last look and the work that rests on it", (service) =>
  Effect.gen(function* () {
    const { on, revision, parts } = yield* edit(service, 0, [place(0, "One")]);
    const seen = { threadId, on };
    const isRight = (now: Pick<CadPlacing, "parts">) => now.parts.length === parts.length;
    const started = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const work = Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(done));
    const working = yield* Effect.forkChild(service.whileRight({ ...seen, isRight }, work));
    yield* Deferred.await(started);
    const undoing = yield* Effect.forkChild(service.step({ ...seen, revision, step: "undo" }));
    yield* Effect.yieldNow;
    expect(undoing.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(done, undefined);
    yield* Fiber.join(working);
    yield* Fiber.join(undoing);
    const late = service.whileRight({ ...seen, isRight }, Effect.die("It is gone."));
    expect(yield* reasonOf(late)).toBe("places-changed");
  }),
);

live(
  "K5 is all there after a restart, and does not start over from a damaged file",
  (service, world) =>
    Effect.gen(function* () {
      const one = yield* edit(service, 0, [place(0.1, "Left")]);
      const two = yield* edit(service, one.revision, [place(0.2, "Right")]);
      const restarted = yield* world.start;
      expect(yield* restarted.read({ threadId })).toEqual(two);
      const undone = yield* restarted.step({ ...two, threadId, step: "undo" });
      expect(undone.parts).toEqual(one.parts);
      const [file] = yield* world.files;
      const text = yield* world.fs.readFileString(file!);
      /** The part that only redo brings back, which is the last one in the file, changed by hand. */
      const withRedo = (from: string, to: string) => {
        const at = text.lastIndexOf(from);
        const changed = text.slice(0, at) + text.slice(at).replace(from, to);
        expect(changed).not.toBe(text);
        return changed;
      };
      const step = "[0,1]";
      for (const broken of [
        "{",
        withRedo('"place":[1,', '"place":[-1,'),
        withRedo('"place":[1,', '"place":[1.0005,'),
        withRedo(`"documentId":"${DOCUMENT}"`, `"documentId":"${id("e")}"`),
        withRedo(step, Array.from({ length: 50 }, () => step).join()),
        // Of a part that is not there.
        withRedo(step, "[0,2]"),
        // The same one twice, which would take the place of another.
        withRedo(step, "[0,1,0]"),
        // One that no list has any more.
        withRedo(step, "[0]"),
      ]) {
        yield* world.fs.writeFileString(file!, broken);
        const damaged = yield* world.start;
        expect(yield* reasonOf(damaged.read({ threadId }))).toBe("storage-failed");
        expect(yield* reasonOf(edit(damaged, 0, [place(0)]))).toBe("storage-failed");
        expect(yield* world.fs.readFileString(file!)).toBe(broken);
      }
    }),
);

live("G8 a file of an older version opens with its undo and redo", (service, world) =>
  Effect.gen(function* () {
    const one = yield* edit(service, 0, [place(0.1, "Left")]);
    const two = yield* edit(service, one.revision, [place(0.2, "Right")]);
    const [file] = yield* world.files;
    const older = {
      formatVersion: 1,
      revision: 7,
      parts: one.parts,
      before: [[]],
      after: [two.parts],
    };
    yield* world.fs.writeFileString(file!, JSON.stringify(older));
    const restarted = yield* world.start;
    const seen = yield* restarted.read({ threadId });
    expect(seen).toMatchObject({ revision: 7, parts: one.parts, canUndo: true, canRedo: true });
    const redone = yield* restarted.step({ ...seen, threadId, step: "redo" });
    expect(redone.parts).toEqual(two.parts);
    const again = yield* world.start;
    expect(yield* again.read({ threadId })).toEqual(redone);
    // "Left" is in two of its lists and only once in the new file.
    expect(JSON.parse(yield* world.fs.readFileString(file!)).known).toHaveLength(2);
  }),
);

live("G8 G9 hundreds of parts are kept once, and one undo is one placing", (service, world) =>
  Effect.gen(function* () {
    let now = yield* service.read({ threadId });
    const batch = Array.from({ length: 50 }, (_, at) => place(at / 100, `Screw ${at}`));
    for (let nth = 0; nth < 20; nth += 1) now = yield* edit(service, now.revision, batch);
    const [file] = yield* world.files;
    const size = Effect.map(world.fs.stat(file!), (stat) => Number(stat.size));
    const placed = yield* size;
    for (let nth = 0; nth < 40; nth += 1)
      now = yield* edit(service, now.revision, [
        { _tag: "move", placedId: now.parts[nth]!.placedId, place: at(nth, 1) },
      ]);
    // Each move adds one part and a list of numbers.
    expect(yield* size).toBeLessThan(placed * 2);
    for (let nth = 0; nth < 40; nth += 1)
      now = yield* service.step({ ...now, threadId, step: "undo" });
    expect(now.parts).toHaveLength(1_000);
    now = yield* service.step({ ...now, threadId, step: "undo" });
    expect(now.parts).toHaveLength(950);
  }),
);

live("G5 says when an agent changed the list, not when the user did", (service) =>
  Effect.gen(function* () {
    const by = (author: "user" | "agent", revision: number) =>
      service.edit({ threadId, on: onTab("a"), revision, edits: [place(revision)] }, author);
    const mine = yield* by("user", 0);
    expect(mine).not.toHaveProperty("agentEditedAt");
    const theirs = yield* by("agent", mine.revision);
    expect(theirs.agentEditedAt).toBeDefined();
    const again = yield* by("user", theirs.revision);
    expect(again.agentEditedAt).toBe(theirs.agentEditedAt);
    const undone = yield* service.step({ ...again, threadId, step: "undo" });
    expect(undone.agentEditedAt).toBe(theirs.agentEditedAt);
  }),
);

live("K6 K7 K8 every robot of every chat has its own", (service, world) =>
  Effect.gen(function* () {
    const mine = yield* edit(service, 0, [place(0)]);
    expect(yield* reasonOf(service.read({ threadId: other }))).toBe("no-assembly");
    const theirs = { threadId: other, on: onTab("a"), revision: 0, edits: [place(0)] };
    expect(yield* reasonOf(service.edit(theirs, "agent"))).toBe("no-assembly");
    yield* world.open(ROBOT, other);
    expect((yield* service.read({ threadId: other })).parts).toEqual([]);
    yield* world.open(SECOND);
    expect((yield* service.read({ threadId })).parts).toEqual([]);
    // Both lists are at the same revision then, and undo on the first must not reach the second.
    const { revision } = mine;
    const edits = [place(0, "On the second")];
    yield* service.edit({ threadId, on: onTab("b"), revision: 0, edits }, "user");
    expect((yield* service.read({ threadId })).revision).toBe(revision);
    expect(yield* reasonOf(edit(service, revision, [place(0)]))).toBe("places-changed");
    const undo = service.step({ threadId, on: mine.on, revision, step: "undo" });
    expect(yield* reasonOf(undo)).toBe("places-changed");
    expect(namesIn(yield* service.read({ threadId }))).toEqual(["On the second"]);
    yield* world.open(ROBOT);
    expect(yield* service.read({ threadId })).toEqual(mine);
    world.onshape.now = id("2");
    yield* world.assemblies.sync({ threadId });
    expect(yield* service.read({ threadId })).toEqual(mine);
  }),
);

live("K9 has a limit for parts, and keeps only the last steps", (service, world) =>
  Effect.gen(function* () {
    const many = Array.from({ length: 1_001 }, () => place(0));
    expect(yield* reasonOf(edit(service, 0, many))).toBe("not-placeable");
    let { revision } = yield* service.read({ threadId });
    for (let step = 0; step < 52; step += 1)
      ({ revision } = yield* edit(service, revision, [place(0, `Part ${step}`)]));
    const [file] = yield* world.files;
    const { before } = JSON.parse(yield* world.fs.readFileString(file!));
    // The oldest steps are gone, not the newest.
    expect([before.length, before.at(-1).length]).toEqual([50, 51]);
    expect(yield* world.files).toHaveLength(1);
  }),
);

live(
  "B8 notes each new id of a feature once, for the whole thread, and tells who draws",
  (service, world) =>
    Effect.gen(function* () {
      yield* edit(service, 0, [place(0, "Brace", brace)]);
      const heard = yield* Queue.unbounded<CadPlacing | null>();
      yield* service.status({ threadId }).pipe(
        Stream.runForEach((placing) => Queue.offer(heard, placing)),
        Effect.forkScoped,
      );
      const first = yield* Queue.take(heard);
      const one = { since: 1, from: brace.madeBy, to: OnshapeFeatureId.make("in-onshape") };
      yield* service.rename({ threadId, newIds: [one] });
      // The list is the same. Only what its part is can be another thing by now.
      expect(yield* Queue.take(heard)).toEqual(first);
      yield* service.rename({ threadId, newIds: [one] });
      yield* world.open(SECOND);
      yield* Queue.take(heard);
      const again = yield* world.start;
      expect(yield* again.newIds({ threadId })).toEqual([one]);
      expect(yield* again.newIds({ threadId: other })).toEqual([]);
    }),
);

live("K5 a configured part from an older list can still be read and taken back", (service, world) =>
  Effect.gen(function* () {
    const { parts } = yield* edit(service, 0, [place(0, "Long")]);
    const [file] = yield* world.files;
    const text = yield* world.fs.readFileString(file!);
    yield* world.fs.writeFileString(
      file!,
      text.replaceAll('"configuration":"default"', '"configuration":"Length=300 mm"'),
    );
    const again = yield* world.start;
    expect(namesIn(yield* again.read({ threadId }))).toEqual(["Long"]);
    const takeBack = [{ _tag: "take-back", placedId: parts[0]!.placedId }] as const;
    expect((yield* edit(again, 1, takeBack)).parts).toEqual([]);
  }),
);

live(
  "B8 what is in Onshape leaves the list and all of its steps, also with another robot open",
  (service, world) =>
    Effect.gen(function* () {
      const on = onTab("a");
      const edit = (edits: ReadonlyArray<CadPlacingEdit>) =>
        Effect.flatMap(service.read({ threadId }), ({ revision }) =>
          service.edit({ threadId, on, revision, edits }, "agent"),
        );
      const step = (which: "undo" | "redo") =>
        Effect.flatMap(service.read({ threadId }), ({ revision }) =>
          service.step({ threadId, on, revision, step: which }),
        );
      const { parts } = yield* edit([place(0, "Sent"), place(1, "Stays")]);
      const [sent, stays] = parts;
      yield* edit([{ _tag: "move", placedId: sent!.placedId, place: at(5) }]);
      yield* edit([{ _tag: "move", placedId: stays!.placedId, place: at(6) }]);
      yield* edit([place(2, "Undone")]);
      yield* step("undo");

      yield* world.open(SECOND);

      // As it was when it was sent, before the move.
      yield* service.settle({ threadId, on, sent: [sent!] });
      expect((yield* service.read({ threadId })).parts).toEqual([]);

      // After a restart as well.
      yield* world.open(ROBOT);
      const again = yield* world.start;
      const now = yield* again.read({ threadId });
      expect(now.parts).toEqual([{ ...stays, place: at(6) }]);
      // Its move came too late, and somebody has to hear of it.
      expect(now.movedTooLate).toEqual([
        { ...sent, place: at(5), sent: { place: sent!.place, hold: null } },
      ]);
      // A second look at the same merge changes nothing, so nobody's edit is refused for it.
      yield* again.settle({ threadId, on, sent: [sent!] });
      expect((yield* again.read({ threadId })).revision).toBe(now.revision);
      const redone = yield* step("redo");
      expect(namesIn(redone)).toEqual(["Stays", "Undone"]);
      yield* step("undo");
      // The move of the sent part is no step any more: one back is the place of the other.
      const moved = yield* step("undo");
      expect(moved.parts).toEqual([stays]);
      const first = yield* step("undo");
      expect(first.parts).toEqual([]);
      expect(first.canUndo).toBe(false);
      // Read, and gone. That is no step.
      const read = yield* edit([{ _tag: "take-back", placedId: sent!.placedId }]);
      expect(read.movedTooLate).toEqual([]);
      expect([read.canUndo, read.canRedo]).toEqual([false, true]);
    }),
);

live("K10 tells of a change once it is saved, and of another robot", (service, world) =>
  Effect.gen(function* () {
    const seen = yield* Queue.unbounded<ReadonlyArray<string> | null>();
    yield* service.status({ threadId: other }).pipe(
      Stream.tap((placing) =>
        Effect.gen(function* () {
          if (placing?.parts.length === 1)
            // What a client hears of is what it finds after a restart.
            expect((yield* (yield* world.start).read({ threadId: other })).parts).toEqual(
              placing.parts,
            );
          yield* Queue.offer(seen, placing && namesIn(placing));
        }),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
    expect(yield* Queue.take(seen)).toBeNull();
    yield* world.open(ROBOT, other);
    expect(yield* Queue.take(seen)).toEqual([]);
    yield* service.edit(
      { threadId: other, on: onTab("a"), revision: 0, edits: [place(0, "One")] },
      "agent",
    );
    expect(yield* Queue.take(seen)).toEqual(["One"]);
    yield* world.open(SECOND, other);
    expect(yield* Queue.take(seen)).toEqual([]);
    yield* world.open(ROBOT, other);
    expect(yield* Queue.take(seen)).toEqual(["One"]);
  }),
);

live(
  "placing a part and holding it is one step, and a hold outlives a sync and a restart",
  (_, world) =>
    Effect.gen(function* () {
      const { onshape, assemblies } = world;
      onshape.pieces = [
        { id: "Frame", partId: "JHD" },
        { id: "Tower", partId: "JHH" },
      ];
      yield* assemblies.sync({ threadId });
      const service = yield* world.start;
      const step = (revision: number, step: "undo" | "redo") =>
        service.step({ threadId, on: onTab("a"), revision, step });
      const one = yield* edit(service, 0, [{ ...place(0), holdTo: "Frame" }]);
      const [{ placedId, hold }] = one.parts as [CadPlacing["parts"][number]];
      expect(hold).toEqual({
        to: "Frame",
        what: {
          documentId: DOCUMENT,
          elementId: id("4"),
          versionId: null,
          configuration: "default",
          partId: "JHD",
        },
      });
      const undone = yield* step(one.revision, "undo");
      expect(undone.parts).toEqual([]);
      const redone = yield* step(undone.revision, "redo");
      expect(redone.parts).toEqual(one.parts);

      const moved = yield* edit(service, redone.revision, [
        { _tag: "move", placedId, place: at(2) },
      ]);
      expect(moved.parts[0]?.hold).toEqual(hold);
      const other = yield* edit(service, moved.revision, [{ _tag: "hold", placedId, to: "Tower" }]);
      expect(other.parts[0]?.hold?.to).toBe("Tower");
      const back = yield* step(other.revision, "undo");
      expect(back.parts[0]?.hold).toEqual(hold);

      // A Weaver that holds nothing takes no new hold.
      const without = yield* world.startWithoutHolds;
      expect(yield* without.read({ threadId })).not.toHaveProperty("canHold");
      const tried = edit(without, back.revision, [{ _tag: "hold", placedId, to: "Tower" }]);
      expect(yield* reasonOf(tried)).toBe("not-holdable");

      // Another part has its place now, and the hold still says which one was meant.
      onshape.now = id("2");
      onshape.pieces = [{ id: "Frame", partId: "OTHER" }];
      yield* assemblies.sync({ threadId });
      const restarted = yield* world.start;
      const kept = yield* restarted.read({ threadId });
      expect(kept.parts[0]?.hold).toEqual(hold);
      // Whoever saw the robot before that sync meant the part that was there then.
      const late = edit(restarted, kept.revision, [{ _tag: "hold", placedId, to: "Frame" }]);
      expect(yield* reasonOf(late)).toBe("places-changed");
      const loose = yield* edit(restarted, kept.revision, [{ _tag: "hold", placedId, to: null }]);
      expect(loose.parts[0]).not.toHaveProperty("hold");
      const gone = [{ _tag: "hold", placedId, to: "Tower" }] as const;
      expect(yield* reasonOf(edit(restarted, loose.revision, gone, "agent", onshape.now))).toBe(
        "not-holdable",
      );
      const none = edit(
        restarted,
        loose.revision,
        [{ ...place(0), holdTo: "Tower" }],
        "agent",
        onshape.now,
      );
      expect(yield* reasonOf(none)).toBe("not-holdable");
      expect((yield* restarted.read({ threadId })).parts).toEqual(loose.parts);
    }),
);

live(
  "a hold that was changed after the part was sent is not lost without a word",
  (service, world) =>
    Effect.gen(function* () {
      const { onshape, assemblies } = world;
      onshape.pieces = [
        { id: "Frame", partId: "JHD" },
        { id: "Tower", partId: "JHD" },
      ];
      yield* assemblies.sync({ threadId });
      const on = onTab("a");
      const { parts, revision } = yield* edit(service, 0, [{ ...place(0), holdTo: "Frame" }]);
      const [sent] = parts;
      const { placedId } = sent!;
      const now = yield* edit(service, revision, [{ _tag: "hold", placedId, to: "Tower" }]);
      yield* service.settle({ threadId, on, sent: [sent!] });
      const left = yield* service.read({ threadId });
      expect(left.parts).toEqual([]);
      expect(left.movedTooLate).toEqual([
        { ...now.parts[0], sent: { place: sent!.place, hold: sent!.hold } },
      ]);
    }),
);

// A mate may be the only change. Never save an old preview, let either end move under it,
// lose a later mate on settlement, or bring a landed mate back with undo or redo.
const endAt = (id: string, x: number, direction: number) => ({
  id,
  name: id,
  place: at(x),
  target: { kind: "flat" as const, at: [x, 0, 0], z: [0, 0, direction], area: 0.01 },
});
const proposed = (move: string, x = 0) => ({
  kind: "fastened" as const,
  move: endAt(move, x, -1),
  onto: endAt("Frame", 0, 1),
  flip: false,
  offsetMm: 0,
  place: at(0),
  robotAt: OnshapeMicroversionId.make(id("1")),
});
live(
  "an existing pair has one undo step, survives restart and settles only the verified mate",
  (off, world) =>
    Effect.gen(function* () {
      world.onshape.pieces = ["Frame", "Left", "Right"].map((id) => ({ id, partId: id }));
      yield* world.assemblies.sync({ threadId });
      const on = onTab("a");
      const add = (service: Service, revision: number, move: string) =>
        service.edit(
          { threadId, on, revision, edits: [{ _tag: "mate", mate: proposed(move) }] },
          "agent",
        );
      expect(yield* reasonOf(add(off, 0, "Left"))).toBe("not-holdable");
      const service = yield* world.withMates;
      const first = yield* add(service, 0, "Left");
      expect(first.parts).toEqual([]);
      expect(first.mates).toMatchObject([proposed("Left")]);
      expect(yield* reasonOf(add(service, 0, "Right"))).toBe("places-changed");
      expect(yield* reasonOf(add(service, 1, "Left"))).toBe("not-holdable");
      const restart = yield* world.withMates;
      expect(yield* restart.read({ threadId })).toEqual(first);
      const step = (revision: number, step: "undo" | "redo") =>
        restart.step({ threadId, on, revision, step });
      expect((yield* step(1, "undo")).mates).toBeUndefined();
      expect((yield* step(2, "redo")).mates).toEqual(first.mates);
      const both = yield* add(restart, 3, "Right");
      yield* restart.settle({ threadId, on, sent: [], mates: first.mates! });
      const remaining = yield* restart.read({ threadId });
      expect(remaining.mates).toEqual(both.mates!.slice(1));
      expect((yield* step(remaining.revision, "undo")).canUndo).toBe(false);
      expect((yield* step(remaining.revision + 1, "redo")).mates).toEqual(remaining.mates);
    }),
);

live(
  "a new mated part keeps its original place until removal and refuses a stale preview",
  (_, world) =>
    Effect.gen(function* () {
      world.onshape.pieces = [{ id: "Frame", partId: "JHD" }];
      yield* world.assemblies.sync({ threadId });
      const service = yield* world.withMates;
      const { parts, on, revision } = yield* edit(service, 0, [place(0.2)]);
      const placedId = parts[0]!.placedId;
      const add = (x: number) =>
        service.edit(
          { threadId, on, revision, edits: [{ _tag: "mate", mate: proposed(placedId, x) }] },
          "user",
        );
      expect(yield* reasonOf(add(0.1))).toBe("places-changed");
      const attached = yield* add(0.2);
      expect(attached.parts).toEqual(parts);
      for (const one of [
        { _tag: "hold", placedId, to: "Frame" },
        { _tag: "move", placedId, place: at(1) },
        { _tag: "take-back", placedId },
      ] as const)
        expect(yield* reasonOf(edit(service, attached.revision, [one]))).toBe("not-holdable");
      const loose = yield* service.edit(
        {
          threadId,
          on,
          revision: attached.revision,
          edits: [{ _tag: "unmate", mateId: attached.mates![0]!.mateId }],
        },
        "user",
      );
      expect(loose.mates).toBeUndefined();
      expect(loose.parts).toEqual(parts);
      world.onshape.now = id("2");
      yield* world.assemblies.sync({ threadId });
      expect(
        yield* reasonOf(
          service.edit(
            {
              threadId,
              on,
              revision: loose.revision,
              edits: [{ _tag: "mate", mate: proposed(placedId, 0.2) }],
            },
            "user",
          ),
        ),
      ).toBe("places-changed");
    }),
);

// The merge can finish while the user adds, undoes or removes a mate. Nothing in
// history may bring back a local id that is now a real occurrence in Onshape.
for (const when of ["added", "undone", "removed", "unchanged"] as const) {
  live(`a mate ${when} while the part is landing never outlives its temporary id`, (_, world) =>
    Effect.gen(function* () {
      world.onshape.pieces = [{ id: "Frame", partId: "JHD" }];
      yield* world.assemblies.sync({ threadId });
      const service = yield* world.withMates;
      const { parts, on, revision } = yield* edit(service, 0, [place(0.2)]);
      const placedId = parts[0]!.placedId;
      const wanted = yield* service.edit(
        { threadId, on, revision, edits: [{ _tag: "mate", mate: proposed(placedId, 0.2) }] },
        "user",
      );
      if (when === "undone" || when === "removed")
        yield* service.step({ threadId, on, revision: wanted.revision, step: "undo" });
      const mates = when === "removed" || when === "unchanged" ? wanted.mates! : [];
      const input = { threadId, on, sent: parts, mates };
      yield* service.settle(input);
      const again = yield* world.withMates;
      const now = yield* again.read({ threadId });
      expect(now.parts).toEqual([]);
      expect(now.mates).toBeUndefined();
      expect([now.canUndo, now.canRedo]).toEqual([false, false]);
      if (when === "added" || when === "removed") {
        expect(now.movedTooLate).toMatchObject([
          {
            placedId,
            mateChange: { wanted: when === "added" ? wanted.mates : [], sent: mates },
          },
        ]);
        expect(isHeldLate(now.movedTooLate[0]!)).toBe(true);
      } else expect(now.movedTooLate).toEqual([]);
      yield* again.settle(input);
      expect(yield* again.read({ threadId })).toEqual(now);
    }),
  );
}
