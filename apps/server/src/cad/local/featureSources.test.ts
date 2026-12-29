import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CadPartStudioRef,
  OnshapeFeature,
  type OnshapeSession,
  OnshapeUserId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { readShapeFile } from "../models/joinParts.ts";
import * as LocalBuilder from "./LocalBuilder.ts";
import { featureSources } from "./featureSources.ts";

const id = (digit: string) => digit.repeat(24);
const accountId = OnshapeUserId.make(id("a"));
const source = Schema.decodeSync(CadPartStudioRef)({
  documentId: id("d"),
  workspaceId: id("c"),
  elementId: id("e"),
  microversionId: id("1"),
});
const own = `e${id("2")}::m${id("3")}`;
const linked = `d${id("4")}::v${id("5")}::e${id("6")}::m${id("7")}`;
const feature = Schema.decodeSync(OnshapeFeature);
const features = [own, linked, own, "", own + "/extra"].map((namespace, i) =>
  feature({
    namespace,
    name: "Wheel " + i,
    featureType: "wheel",
    featureId: String(i),
  }),
);
const input = { accountId, source, features };
const localUrl = `/featurestudios/d/${id("d")}/m/${id("1")}/e/${id("2")}`;
const otherUrl = `/featurestudios/d/${id("4")}/v/${id("5")}/e/${id("6")}`;
const lib = id("8");
const leaf = id("9");
const importOf = (path: string) => `import(path : "${path}", version : "${id("b")}");`;
const script = (value: string) => "FeatureScript 3000;\n" + value;
const root = script(`import(path : "onshape/std/geometry.fs", version : "3000.0");
  // ${importOf(id("0"))}
  icon::${importOf(id("f"))}
  const iconData = icon::BLOB_DATA;
  studio::${importOf(id("a"))}
  const part = { "buildFunction" : studio::build };
  export ${importOf(lib)}`);
const middle = script(`lib::${importOf(leaf)}`);
const end = script(importOf(lib));
const signedIn = { _tag: "signed-in", name: "Someone", accountId } as const;
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();
  const session = yield* SubscriptionRef.make<OnshapeSession>(signedIn);
  const paths: string[] = [];
  const replies = new Map<string, string | number>([
    [localUrl, root],
    [otherUrl, 403],
    [localUrl.slice(0, -24) + lib, middle],
    [localUrl.slice(0, -24) + leaf, end],
  ]);
  const open = (before: Effect.Effect<void> = Effect.void) =>
    featureSources(
      folder,
      OnshapeBridge.withReadBudget({
        session: SubscriptionRef.changes(session),
        call: (request) =>
          Effect.gen(function* () {
            assert.strictEqual(request.method, "GET");
            paths.push(request.path);
            yield* before;
            const reply = replies.get(request.path);
            return typeof reply === "string"
              ? {
                  status: 200,
                  headers: {},
                  body: { contents: reply, sourceMicroversion: id("1"), microversionSkew: false },
                }
              : { status: reply ?? 404, headers: {} };
          }),
      }),
    );
  return { open, session, paths, replies };
});

it.live(
  "only downloads on demand, shares nested imports, and remembers private refusals after restart",
  () =>
    Effect.gen(function* () {
      const { open, session, paths } = yield* setup;
      const hit = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const read = yield* open(
        Deferred.succeed(hit, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const downloading = yield* Effect.forkChild(read(input, true));
      yield* Deferred.await(hit);
      assert.deepEqual(yield* read(input, false), []);
      const next = yield* Effect.forkChild(read(input, true));
      yield* Deferred.succeed(release, undefined);
      const actual = yield* Fiber.join(downloading);
      assert.deepEqual(actual, [
        {
          namespace: own,
          source: root,
          imports: [
            { path: lib, version: id("b"), source: middle },
            { path: leaf, version: id("b"), source: end },
          ],
        },
      ]);
      assert.deepEqual(yield* Fiber.join(next), actual);
      const restart = yield* open();
      assert.deepEqual(yield* restart(input, false), actual);
      assert.deepEqual(yield* restart(input, true), actual);
      assert.sameMembers(paths, [
        localUrl,
        otherUrl,
        localUrl.slice(0, -24) + lib,
        localUrl.slice(0, -24) + leaf,
      ]);
      const other = OnshapeUserId.make(id("b"));
      yield* SubscriptionRef.set(session, { ...signedIn, accountId: other });
      assert.deepEqual(yield* restart(input, false), []);
      assert.deepEqual(yield* restart({ ...input, accountId: other }, false), []);
      assert.lengthOf(paths, 4);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("stops at the first limit and never stores a reply crossing sign-out", () =>
  Effect.gen(function* () {
    const { open, session, paths, replies } = yield* setup;
    replies.set(localUrl, 429);
    const read = yield* open();
    assert.deepEqual(yield* read(input, true), []);
    assert.deepEqual(paths, [localUrl]);
    replies.set(localUrl, script("export const size = 1;"));
    const later = yield* open(SubscriptionRef.set(session, { _tag: "signed-out" }));
    assert.deepEqual(yield* later(input, true), []);
    yield* SubscriptionRef.set(session, signedIn);
    assert.deepEqual(yield* later(input, false), []);
    assert.deepEqual(paths, [localUrl, localUrl]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("resolves a library shared by a local and a linked studio only once", () =>
  Effect.gen(function* () {
    const { open, paths, replies } = yield* setup;
    const external = [id("4"), id("5"), lib].join("/");
    const address = otherUrl.slice(0, -24) + lib;
    const utility = script("export const depth = 3;");
    replies.set(localUrl, script(importOf(external)));
    replies.set(otherUrl, script(`tools::${importOf(lib)} const size = tools::build();`));
    replies.set(address, utility);
    const read = yield* open();
    const modules = yield* read(input, true);
    assert.deepEqual(
      modules.map((one) => one.imports),
      [external, lib].map((path) => [{ path, version: id("b"), source: utility }]),
    );
    assert.sameMembers(paths, [localUrl, otherUrl, address]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("retains both import spellings for the same library in one dependency tree", () =>
  Effect.gen(function* () {
    const { open, paths, replies } = yield* setup;
    const external = [id("4"), id("5"), lib].join("/");
    const helper = [id("4"), id("5"), leaf].join("/");
    const address = otherUrl.slice(0, -24) + lib;
    const utility = script("export const depth = 3;");
    replies.set(localUrl, script(importOf(external) + importOf(helper)));
    replies.set(otherUrl.slice(0, -24) + leaf, script(importOf(lib)));
    replies.set(address, utility);
    const read = yield* open();
    const [module] = yield* read(input, true);
    assert.deepEqual(
      module?.imports?.map((one) => one.path),
      [external, helper, lib],
    );
    assert.lengthOf(
      paths.filter((path) => path === address),
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("runs a pinned library in the real worker and drops its solid across sign-out", () =>
  Effect.gen(function* () {
    const { open, paths, replies, session } = yield* setup;
    const fs = yield* FileSystem.FileSystem;
    const modelPath = yield* fs.makeTempFileScoped();
    const worker = yield* LocalBuilder.make(LocalBuilder.DEFAULT_OPTIONS);
    const library = otherUrl.slice(0, -24) + lib;
    replies.set(library, script("export const width = 7;"));
    replies.set(
      otherUrl,
      script(`import(path : "onshape/std/geometry.fs", version : "3000.0");
      export ${importOf(lib)}
      export const spacer = defineFeature(function(context is Context, id is Id, definition is map)
        precondition { isLength(definition.height, LENGTH_BOUNDS); }
        {
          fCuboid(context, id + "solid", {
            "corner1" : vector(0, 0, 0) * millimeter,
            "corner2" : vector(width * millimeter, 2 * millimeter, definition.height)
          });
        });`),
    );
    const read = yield* open();
    const run = Effect.fnUntraced(function* (
      height: number,
      mode: "missing" | "download" | "cached",
    ) {
      const part = feature({
        btType: "BTMFeature-134",
        featureId: "spacer1",
        name: "Spacer",
        namespace: linked,
        featureType: "spacer",
        parameters: [
          { btType: "BTMParameterQuantity-147", parameterId: "height", expression: height + " mm" },
        ],
      });
      const customFeatures = yield* read(
        { accountId, source, features: [part] },
        mode === "download",
      );
      assert.lengthOf(customFeatures, mode === "missing" ? 0 : 1);
      const answer = yield* worker.build({
        draft: "spacer",
        modelPath,
        features: [part],
        variables: [],
        mayFail: [],
        looks: [],
        sketchText: null,
        onshape: null,
        ...(customFeatures.length && { customFeatures }),
      });
      if (answer.type !== "built") return assert.fail(answer.reason);
      if (!customFeatures.length) {
        assert.strictEqual(answer.stop?.featureId, part.featureId);
        assert.isNull(answer.modelId);
        return;
      }
      assert.isNull(answer.stop, answer.stop?.message);
      assert.isNotNull(answer.modelId);
      const { header } = readShapeFile(yield* fs.readFile(modelPath));
      assert.deepEqual(
        header.parts.map((part) => part.isSolid),
        [true],
      );
      assert.deepEqual(
        header.bounds.max.map((value) => Math.round(value * 1000)),
        [7, 2, height],
      );
    });
    yield* run(3, "missing");
    yield* run(3, "download");
    yield* run(5, "cached");
    yield* SubscriptionRef.set(session, { _tag: "signed-out" });
    yield* run(5, "missing");
    yield* SubscriptionRef.set(session, signedIn);
    yield* run(5, "cached");
    assert.deepEqual(paths, [otherUrl, library]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("never treats a wrong pin as a denied or successful read", () =>
  Effect.gen(function* () {
    const { open, paths, replies } = yield* setup;
    const source2 = {
      ...source,
      microversionId: CadPartStudioRef.fields.microversionId.make(id("9")),
    };
    const changed = localUrl.replace("/m/" + id("1"), "/m/" + id("9"));
    replies.set(changed, script("export const angle = 1;"));
    const read = yield* open();
    for (let i = 0; i < 2; i++)
      assert.deepEqual(yield* read({ ...input, source: source2 }, true), []);
    assert.deepEqual(paths, [changed, otherUrl, changed]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
