import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CadBoughtPart,
  CadRequestError,
  OnshapeTooLargeError,
  type OnshapeUserId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadBoughtParts from "./CadBoughtParts.ts";

// The failures (L1 to L15) are in the lane's list for bought parts.

const id = (digit: string) => digit.repeat(24);
const mine = ThreadId.make("mine");
const other = ThreadId.make("other");
const link = (at: string, rest = "") =>
  `https://cad.onshape.com/documents/${id("d")}/${at}/e/${id("e")}${rest}`;
const LINK = link(`v/${id("5")}`);
/** As in lane I's recording, lines 746, 1125 and 1126. The first one comes with every document. */
const version = (digit: string, name: string, createdAt: string, parent: string = id("0")) => ({
  id: id(digit),
  name,
  microversion: id("1"),
  createdAt: `2026-12-${createdAt}T03:20:17.243+00:00`,
  parent,
  type: "version",
});
const START = version("0", "Start", "01", "");
const [V4, V5] = [version("5", "V4", "12"), version("6", "V5", "20", id("5"))];
const SPRINGS = { id: id("e"), name: "Springs", elementType: "PARTSTUDIO" };
/** Line 996. */
const part = (partId: string, name: string, more: object = {}) => ({
  name,
  partId,
  bodyType: "solid",
  elementId: id("e"),
  microversionId: id("1"),
  isHidden: false,
  configurationId: null,
  ...more,
});

const makeWorld = Effect.gen(function* () {
  const onshape = {
    parts: [part("JHD", "Gas spring")] as ReadonlyArray<unknown>,
    versions: [START, V4] as ReadonlyArray<unknown>,
    tabs: [SPRINGS] as ReadonlyArray<object>,
    robot: null as string | null,
    status: 200,
    /** Whether there is something to draw, or what went wrong. */
    shape: true as boolean | OnshapeTooLargeError,
    session: { _tag: "signed-in", accountId: id("c"), name: "Someone" } as object,
    calls: [] as Array<string>,
    shapes: [] as Array<string>,
  };
  const bridge = OnshapeBridge.OnshapeBridge.of({
    call: ({ method, path }) =>
      Effect.sync(() => {
        onshape.calls.push(`${method} ${path}`);
        const body = path.startsWith("/parts/")
          ? onshape.parts
          : path.endsWith("/versions")
            ? onshape.versions
            : onshape.tabs;
        return { status: onshape.status, headers: {}, body };
      }),
    session: Stream.suspend(() => Stream.make(onshape.session as never)),
  });
  const context = yield* Effect.context<Layer.Services<typeof CadBoughtParts.layer>>().pipe(
    Effect.provideService(OnshapeBridge.OnshapeBridge, bridge),
    Effect.provideService(CadAssemblies.CadAssemblies, {
      read: () =>
        Effect.suspend(() =>
          onshape.robot === null
            ? Effect.fail(new CadRequestError({ reason: "no-assembly" }))
            : Effect.succeed({ assembly: { ref: { documentId: onshape.robot } } }),
        ),
      loadShape: ({ source, accountId }: { source: object; accountId: OnshapeUserId }) =>
        Effect.suspend(() => {
          onshape.shapes.push(JSON.stringify({ source, accountId }));
          const { shape } = onshape;
          return typeof shape === "boolean" ? Effect.succeed(shape) : Effect.fail(shape);
        }),
    } as never),
  );
  /** A second time is as after a restart. */
  const start = Layer.build(Layer.fresh(CadBoughtParts.layer)).pipe(
    Effect.map(Context.get(CadBoughtParts.CadBoughtParts)),
    Effect.provide(context),
  );
  return { onshape, start, bought: yield* start };
});
const scenario = <E>(
  title: string,
  run: (
    world: Effect.Success<typeof makeWorld>,
  ) => Effect.Effect<void, E, Scope.Scope | FileSystem.FileSystem | ServerConfig.ServerConfig>,
) =>
  it.effect(title, () =>
    Effect.flatMap(makeWorld, run).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "cad-bought-parts-test-" }).pipe(
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
const reasonOf = <A, R>(load: Effect.Effect<A, { readonly _tag: string }, R>) =>
  load.pipe(
    Effect.flip,
    Effect.map((error) => ("reason" in error ? error.reason : error._tag)),
  );
const names = (parts: ReadonlyArray<CadBoughtPart>) => parts.map(({ name }) => name);

scenario(
  "L1 L13 keeps a part at the link's version, for this chat, also after a restart",
  (world) =>
    Effect.gen(function* () {
      const { bought, onshape } = world;
      const answer = yield* bought.load({ threadId: mine, url: LINK });
      const source = {
        documentId: id("d"),
        elementId: id("e"),
        microversionId: id("1"),
        versionId: id("5"),
        configuration: "default",
      };
      const loaded = {
        source,
        partId: "JHD",
        name: "Gas spring",
        tab: "Springs",
        version: "V4",
      };
      assert.deepEqual(answer, { _tag: "loaded", part: loaded } as never);
      assert.deepEqual(onshape.calls, [
        `GET /documents/d/${id("d")}/versions`,
        `GET /documents/d/${id("d")}/v/${id("5")}/elements`,
        `GET /parts/d/${id("d")}/v/${id("5")}/e/${id("e")}`,
      ]);
      assert.deepEqual(onshape.shapes, [JSON.stringify({ source, accountId: id("c") })]);
      const again = yield* world.start;
      assert.deepEqual(yield* again.read({ threadId: mine }), [loaded] as never);
      assert.deepEqual(yield* again.read({ threadId: other }), []);
    }),
);

scenario(
  "L1 L2 L3 L14 takes the newest version of a workspace, and says when there is none",
  (world) =>
    Effect.gen(function* () {
      const { bought, onshape } = world;
      const inWorkspace = link(`w/${id("9")}`);
      const load = (url: string) => bought.load({ threadId: mine, url });
      // In whatever order they come.
      for (const versions of [
        [V5, V4, START],
        [START, V4, V5],
      ]) {
        onshape.versions = versions;
        for (const url of [inWorkspace, link(`m/${id("1")}`)]) {
          const answer = yield* load(url);
          assert.strictEqual(answer._tag === "loaded" ? answer.part.version : null, "V5");
        }
      }
      // The newest is of a branch, and the link does not tell of which.
      onshape.versions = [START, V4, { ...V5, parent: START.id }];
      assert.strictEqual(yield* reasonOf(load(inWorkspace)), "versions-on-branches");
      assert.strictEqual((yield* load(LINK))._tag, "loaded");
      onshape.versions = [START];
      assert.strictEqual(yield* reasonOf(load(inWorkspace)), "no-version");
      onshape.versions = [START, V4];
      onshape.tabs = [{ ...SPRINGS, id: id("7") }];
      assert.strictEqual(yield* reasonOf(load(inWorkspace)), "tab-not-in-version");
      onshape.tabs = [{ ...SPRINGS, elementType: "ASSEMBLY" }];
      assert.strictEqual(yield* reasonOf(load(inWorkspace)), "not-a-part-studio");
      // One that is not of this document.
      assert.strictEqual(yield* reasonOf(load(link(`v/${id("8")}`))), "not-a-part-studio");
      onshape.tabs = [SPRINGS];
      onshape.robot = id("d");
      const before = onshape.calls.length;
      assert.strictEqual(yield* reasonOf(load(LINK)), "of-this-document");
      assert.strictEqual(onshape.calls.length, before);
    }),
);

scenario("L5 L8 a link that leads to no part is refused before anything is read", (world) =>
  Effect.gen(function* () {
    const { bought, onshape } = world;
    const load = (url: string) => reasonOf(bought.load({ threadId: mine, url }));

    assert.strictEqual(yield* load(`${LINK}?configuration=Size%3D20`), "has-configurations");
    for (const url of [
      "motor",
      LINK.replace("cad.onshape.com", "cad.onshape.com.example"),
      LINK.replace("https:", "http:"),
      LINK.replace(id("e"), "../../x"),
      `https://cad.onshape.com/documents/${id("d")}`,
    ])
      assert.strictEqual(yield* load(url), "not-a-part-studio");
    onshape.session = { _tag: "signed-out" };
    assert.strictEqual(yield* load(LINK), "OnshapeSignedOutError");
    assert.deepEqual(onshape.calls, []);
    // What the browser adds by itself is no reason.
    onshape.session = { _tag: "signed-in", accountId: id("c"), name: "Someone" };
    yield* bought.load({ threadId: mine, url: `${LINK}?configuration=default&renderMode=0` });
  }),
);

scenario("L4 L6 asks which one when there are several, and offers solid parts only", (world) =>
  Effect.gen(function* () {
    const { bought, onshape } = world;
    onshape.parts = [
      part("JHD", "Gear 20T"),
      part("JHH", "Gear 40T"),
      part("JHL", "Outline", { bodyType: "sheet" }),
      part("JHP", "Helper", { isHidden: true }),
    ];
    const answer = yield* bought.load({ threadId: mine, url: link(`w/${id("9")}`) });
    assert.deepEqual(answer, {
      _tag: "choose",
      // Pinned, or a version made meanwhile could mean other parts by these ids.
      url: LINK,
      tab: "Springs",
      version: "V4",
      parts: [
        { partId: "JHD", name: "Gear 20T" },
        { partId: "JHH", name: "Gear 40T" },
      ],
    });
    assert.deepEqual(yield* bought.read({ threadId: mine }), []);
    assert.deepEqual(onshape.shapes, []);
    const load = (partId: string) => bought.load({ threadId: mine, url: LINK, partId });
    assert.strictEqual(yield* reasonOf(load("JHL")), "no-such-part");
    yield* load("JHH");
    assert.deepEqual(names(yield* bought.read({ threadId: mine })), ["Gear 40T"]);
    onshape.parts = [part("JHL", "Outline", { bodyType: "sheet" })];
    assert.strictEqual(yield* reasonOf(bought.load({ threadId: mine, url: LINK })), "no-such-part");
  }),
);

scenario("L10 L12 has a part once however often it is loaded, and each version apart", (world) =>
  Effect.gen(function* () {
    const { bought } = world;
    const load = (url: string) => bought.load({ threadId: mine, url });
    yield* Effect.all([load(LINK), load(LINK)], { concurrency: 2 });
    world.onshape.versions = [START, V4, V5];
    yield* load(link(`v/${id("6")}`));
    yield* load(LINK);
    const parts = yield* bought.read({ threadId: mine });
    assert.deepEqual(
      parts.map(({ source }) => source.versionId as string),
      [id("6"), id("5")],
    );
    const [first] = parts;
    yield* bought.forget({ threadId: mine, source: first!.source, partId: first!.partId });
    assert.lengthOf(yield* bought.read({ threadId: mine }), 1);
  }),
);

scenario("L7 L8 a part that cannot be read or has no shape is not in the list", (world) =>
  Effect.gen(function* () {
    const { bought, onshape } = world;
    const load = reasonOf(bought.load({ threadId: mine, url: LINK }));
    onshape.shape = new OnshapeTooLargeError({ limitBytes: 1 });
    assert.strictEqual(yield* load, "OnshapeTooLargeError");
    onshape.shape = false;
    assert.strictEqual(yield* load, "no-such-part");
    onshape.shape = true;
    for (const [status, reason] of [
      [403, "not-a-part-studio"],
      [404, "not-a-part-studio"],
      [503, "OnshapeUnavailableError"],
    ] as const) {
      onshape.status = status;
      assert.strictEqual(yield* load, reason);
    }
    onshape.status = 200;
    onshape.parts = [{ name: 5 }];
    assert.strictEqual(yield* load, "OnshapeUnavailableError");
    assert.deepEqual(yield* bought.read({ threadId: mine }), []);
  }),
);

scenario(
  "L13 L15 tells its readers, cuts long names, and never takes a broken file for none",
  (world) =>
    Effect.gen(function* () {
      const { bought, onshape } = world;
      const heard = yield* Queue.unbounded<ReadonlyArray<CadBoughtPart>>();
      yield* bought.status({ threadId: mine }).pipe(
        Stream.runForEach((parts) => Queue.offer(heard, parts)),
        Effect.forkScoped,
      );
      assert.deepEqual(yield* Queue.take(heard), []);
      onshape.parts = [part("JHD", ` ${"x".repeat(500)}`)];
      yield* bought.load({ threadId: other, url: LINK });
      yield* bought.load({ threadId: mine, url: LINK });
      assert.deepEqual(names(yield* Queue.take(heard)), ["x".repeat(200)]);

      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const folder = `${stateDir}/cad-assemblies/bought`;
      for (const file of yield* fs.readDirectory(folder))
        yield* fs.writeFileString(`${folder}/${file}`, "{");
      assert.strictEqual(yield* reasonOf(bought.read({ threadId: mine })), "storage-failed");
      assert.strictEqual(
        yield* reasonOf(bought.load({ threadId: mine, url: LINK })),
        "storage-failed",
      );
    }),
);
