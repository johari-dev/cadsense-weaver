// oxlint-disable-next-line effecttsgo/node-builtin-import -- model files are addressed by their bytes
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CadModelHeader, OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import * as LocalBuilder from "./LocalBuilder.ts";
import { checkBodies } from "./bodyWorker.ts";
import type { BuildRequest } from "./workerMessages.ts";

// Failures these guard against, by their names in the lane's list: P1 a feature never ends, P2 memory
// is never given back, P3 the worker dies, P5 it stays when nobody needs it, S2 the wrong feature is
// named, U1 nothing is built after a crash, W5 an older draft's answer is taken for the newer one's.

const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(CadModelHeader));
const bracket = {
  features: Schema.decodeSync(Schema.Array(OnshapeFeature))(recorded.features),
};
const id = (text: string) => OnshapeFeatureId.make(text);

/** A worker that does what the draft's name says, for what the engine cannot be made to do. */
const PUPPET = `
import * as readline from "node:readline";
import * as fs from "node:fs";
const send = (answer) => process.stdout.write(JSON.stringify(answer) + "\\n");
send({ type: "ready" });
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, draft, prepareOnly, modelPath } = JSON.parse(line);
  if (draft === "resume") {
    const steps = modelPath + ".steps";
    fs.appendFileSync(steps, (prepareOnly ? "warm " : "edit ") + process.pid + "\\n");
    if (prepareOnly) {
      if (fs.readFileSync(steps,"utf8").split("\\n").length === 2) {
        send({ type: "feature", id, featureId: "warming" });
        while (fs.existsSync(prepareOnly.whileExists)) await new Promise(resolve => setTimeout(resolve, 5));
      } else if (!fs.existsSync(prepareOnly.whileExists)) process.exit(3);
      send({ type: "built", id, yielded: true, memoryBytes: 1 });
      continue;
    }
  }
  if (draft === "yield" && prepareOnly) {
    fs.writeFileSync(modelPath + ".pid", String(process.pid));
    send({ type: "feature", id, featureId: "warming" });
    while (!prepareOnly.whileExists || fs.existsSync(prepareOnly.whileExists))
      await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (draft === "assembly") {
    const path = modelPath + ".steps";
    fs.appendFileSync(path, prepareOnly ? "w" : "b");
    if (fs.readFileSync(path, "utf8") === "w") {
      send({ type: "feature", id, featureId: "warming" });
      while (true);
    }
  }
  if (draft === "finishing") fs.writeFileSync(modelPath + ".pid", String(process.pid));
  send({ type: "feature", id, featureId: "A" });
  send({ type: "feature", id, featureId: "B" });
  if (draft === "finishing") while (!fs.existsSync(modelPath + ".release")) await new Promise(resolve => setTimeout(resolve, 10));
  if (draft === "hangs") while (true);
  if (draft === "stuck comparison") { send({ type: "feature", id, featureId: "stuck" }); while (true); }
  if (draft === "hangs while drawing") { send({ type: "drawing", id }); while (true); }
  if (draft === "crashes") process.exit(3);
  if (draft === "fills up") { process.stderr.write("JavaScript heap out of memory"); process.exit(134); }
  send({ type: "built", id: id - 1, features: [], stop: null, reused: 99, modelId: null, memoryBytes: 1 });
  send({ type: "built", id, features: [], stop: null, reused: process.pid, modelId: null, memoryBytes: draft === "big" ? 1e9 : 1 });
  if (draft === "dies later") process.exit(0);
}
`;

const setUp = Effect.fn("setUp")(function* (
  options: Partial<LocalBuilder.LocalBuilderOptions> & { readonly puppet?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cad-local-" });
  const worker = path.join(folder, "worker.mjs");
  yield* fs.writeFileString(worker, PUPPET);
  const { puppet, ...rest } = options;
  const builder = yield* LocalBuilder.make({
    ...LocalBuilder.DEFAULT_OPTIONS,
    ...(puppet ? { worker, replaceAtBytes: 1e8 } : {}),
    ...rest,
  });
  const modelPath = path.join(folder, "model.cadm");
  const build = (
    draft: string,
    features: ReadonlyArray<OnshapeFeature> = [],
    variables: BuildRequest["variables"] = [],
  ) =>
    builder.build({
      draft,
      features,
      variables,
      sketchText: null,
      mayFail: [],
      looks: [],
      modelPath,
      onshape: null,
    });
  /** Waits until the worker is in such a state. */
  const until = (isSo: (state: LocalBuilder.WorkerState) => boolean) =>
    builder.state.pipe(Stream.filter(isSo), Stream.runHead, Effect.timeout("10 seconds"));
  const ended = until((state) => state === null);
  return { builder, build, until, ended, modelPath, fs };
});
const run = <A, E>(test: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  test.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.live("builds the recorded bracket into a model file, and only what changed after that", () =>
  run(
    Effect.gen(function* () {
      const { build, modelPath, fs } = yield* setUp();
      const first = yield* build("bracket", bracket.features);
      if (first.type !== "built") return assert.fail(first.reason);
      assert.isNull(first.stop, JSON.stringify(first.stop));
      const file = yield* fs.readFile(modelPath);
      const length = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
      const header = yield* decodeHeader(new TextDecoder().decode(file.subarray(8, 8 + length)));
      const known = new Set<OnshapeFeatureId>(bracket.features.map(({ featureId }) => featureId));
      const makers = header.parts.flatMap(({ faceFeatureIds }) => faceFeatureIds);
      assert.isTrue(makers.length > 0 && makers.every((ids) => ids.length > 0));
      assert.isTrue(makers.flat().every((maker) => known.has(maker)));
      assert.deepEqual(
        header.parts.map(({ isSolid }) => isSolid),
        [true],
      );

      // The boss was joined to the part that began with the base, and a later size can part them again.
      const madeBy = bracket.features.find(({ name }) => name === "Base")!.featureId;
      const cap = (end: string) =>
        `qCapEntity(makeId("${madeBy}"), CapType.${end}, EntityType.FACE)`;
      assert.sameDeepMembers(
        first.namedFaces.map(({ faceId: _faceId, ...named }) => named),
        ["START", "END"].map((end) => ({
          face: cap(end),
          part: `qCreatedBy(makeId("${madeBy}"), EntityType.BODY)`,
        })),
      );

      const second = yield* build("bracket", bracket.features.slice(0, -1));
      if (second.type !== "built") return assert.fail(second.reason);
      assert.strictEqual(second.reused, bracket.features.length - 1);
      // Values from a Variable Studio go first, and are no features to be counted.
      const table = [{ name: "unused", value: "0.01 meter" }];
      const withTable = yield* build("bracket", bracket.features, table);
      assert.strictEqual(withTable.type === "built" && withTable.reused, 0);
      const again = yield* build("bracket", bracket.features.slice(0, -1), table);
      assert.strictEqual(again.type === "built" && again.reused, bracket.features.length - 1);
      const other = yield* build("another draft", bracket.features);
      assert.strictEqual(other.type === "built" && other.reused, 0);
    }),
  ),
);

// Body order may change, ids can be missing or duplicated and equal aggregate
// geometry can conceal two swapped ids. Neither file may be rebuilt or overwritten.
it.live("checks saved replacements and untouched parts at their own positions", () =>
  run(
    Effect.gen(function* () {
      const { builder, build, modelPath, fs } = yield* setUp();
      yield* build("part", bracket.features);
      const from = readShapeFile(yield* fs.readFile(modelPath));
      const one = from.header.parts[0]!;
      const two = { ...one, transform: one.transform.map((v, i) => (i === 12 ? v + 1 : v)) };
      const save = Effect.fnUntraced(function* (suffix: string, parts: readonly (typeof one)[]) {
        const data = joinParts(parts.map((part) => ({ from, part })))!;
        const path = modelPath + suffix;
        yield* fs.writeFile(path, data);
        return { path, modelId: NodeCrypto.createHash("sha256").update(data).digest("hex") };
      });
      const kept = { ...two, partId: "kept" };
      const local = yield* save(".local", [one, kept]);
      const made = [{ partId: one.partId, syncedPartId: "replaced", name: one.name }];
      const compare = Effect.fnUntraced(function* (onshape: typeof local, parts = made) {
        const answer = yield* builder.build({
          draft: "part",
          comparePreview: { local, onshape, made: parts },
        });
        if (answer.type !== "built") return assert.fail(answer.reason);
        assert.isNull(answer.modelId);
        assert.deepEqual(answer.features, []);
        return answer.comparison.result;
      });
      const replaced = { ...one, partId: "replaced" };
      const exact = yield* save(".exact", [kept, replaced]);
      assert.strictEqual(yield* compare(exact), "same");
      assert.strictEqual(yield* compare(exact, [made[0]!, made[0]!]), "not-compared");
      assert.strictEqual(
        yield* compare(exact, [{ ...made[0]!, partId: "missing" }]),
        "not-compared",
      );
      assert.strictEqual(
        yield* compare(yield* save(".double", [replaced, replaced])),
        "not-compared",
      );
      assert.strictEqual(
        yield* compare(yield* save(".moved", [{ ...one, partId: "kept" }, replaced])),
        "differs",
      );
      assert.strictEqual(
        yield* compare(
          yield* save(".swapped", [
            { ...two, partId: "replaced" },
            { ...one, partId: "kept" },
          ]),
        ),
        "differs",
      );
      yield* fs.writeFileString(exact.path, "retired");
      assert.strictEqual(yield* compare(exact), "not-compared");
      yield* fs.remove(local.path);
      assert.strictEqual(yield* compare(yield* save(".exact", [kept, replaced])), "not-compared");
    }),
  ),
);

// A worker starting a cold comparison can already have an edit queued. No
// interrupted comparison may satisfy the next request, even in the same worker.
it.live("yields a cold comparison without caching an incomplete result", () =>
  run(
    Effect.gen(function* () {
      const { builder, build, modelPath, fs } = yield* setUp();
      const first = yield* build("base", bracket.features);
      if (first.type !== "built") return assert.fail(first.reason);
      const inputs = { features: bracket.features, variables: [], mayFail: [], sketchText: null };
      const cache = { path: modelPath + ".comparison", engineId: "one" };
      const request = {
        ...inputs,
        draft: "part",
        looks: [],
        onshape: null,
        original: { ...inputs, onshapePath: modelPath },
        cache,
        modelPath: modelPath + ".draft",
        features: bracket.features.slice(0, -1),
      };
      const stopped = yield* builder.build({
        ...request,
        prepareOnly: { whileExists: modelPath + ".gone" },
      });
      if (stopped.type !== "built") return assert.fail(stopped.reason);
      assert.isNull(stopped.modelId);
      assert.isFalse(yield* fs.exists(cache.path));
      const edited = yield* builder.build(request);
      if (edited.type !== "built") return assert.fail(edited.reason);
      assert.isFalse(edited.usedOriginal);
      assert.isNotNull(edited.modelId);
      const again = yield* builder.build(request);
      if (again.type !== "built") return assert.fail(again.reason);
      assert.isTrue(again.usedOriginal);
      assert.strictEqual(again.modelId, edited.modelId);
    }),
  ),
);

// A warm-up must not draw a draft, a new worker must skip the original but build the edit,
// and stale or damaged comparisons must never stand in for the matching original.
it.live("uses the prepared original after the worker exits, only for the same inputs", () =>
  run(
    Effect.gen(function* () {
      const { builder, build, modelPath, fs } = yield* setUp({ replaceAtBytes: 0 });
      yield* build("base", bracket.features);
      const cache = { path: modelPath + ".original", engineId: "one" };
      const original = {
        features: bracket.features,
        variables: [],
        mayFail: [],
        sketchText: null,
        onshapePath: modelPath,
      };
      const request = {
        ...original,
        draft: "part",
        looks: [],
        onshape: null,
        original,
        cache,
        modelPath: modelPath + ".draft",
        features: bracket.features.slice(0, -1),
        variables: [{ name: "added", value: "0.01 meter" }],
      };
      // The assembly has no face makers, and sketch text has a temporary path. Only
      // the selected part has the makers. Its comparison must survive both differences.
      const from = readShapeFile(yield* fs.readFile(modelPath));
      const assembly = modelPath + ".assembly";
      const file = (withMakers: boolean) =>
        joinParts(
          from.header.parts.map((part) => ({
            from,
            part: withMakers ? part : { ...part, faceFeatureIds: part.faceIds.map(() => []) },
          })),
        )!;
      yield* fs.writeFile(modelPath, file(true));
      yield* fs.writeFile(assembly, file(false));
      const path = modelPath + ".sketch";
      yield* fs.writeFileString(path, "[]");
      const warm = yield* builder.build({
        ...request,
        prepareOnly: true,
        original: { ...original, onshapePath: assembly, sketchText: { path, keys: [] } },
      });
      if (warm.type !== "built") return assert.fail(warm.reason);
      assert.isNull(warm.modelId);
      assert.isFalse(yield* fs.exists(request.modelPath));
      const kept = yield* fs.readFile(cache.path);
      const preview = yield* builder.build(request);
      if (preview.type !== "built") return assert.fail(preview.reason);
      assert.isTrue(preview.usedOriginal);
      assert.isNotNull(preview.modelId);
      assert.lengthOf(preview.partly!.features, request.features.length);
      yield* fs.writeFile(cache.path, kept.subarray(0, kept.length - 1));
      const cold = yield* builder.build(request);
      if (cold.type !== "built") return assert.fail(cold.reason);
      assert.isFalse(cold.usedOriginal);
      assert.deepEqual(cold.partly, preview.partly);
      assert.strictEqual(cold.modelId, preview.modelId);
      for (const changed of [
        { cache: { ...cache, engineId: "two" } },
        { original: { ...original, variables: request.variables } },
        { original: { ...original, okMoves: [id("Offset")] } },
        {
          original: {
            ...original,
            customFeatures: [
              {
                namespace: `e${"a".repeat(24)}::m${"b".repeat(24)}`,
                source: "FeatureScript 3000; export const depth = 1;",
              },
            ],
          },
        },
        // A center requested by another assembly must never come from the old query list.
        { original: { ...original, mateQueries: ['qCreatedBy(makeId("Base"), EntityType.EDGE)'] } },
        { original: { ...original, onshapePath: request.modelPath } },
      ]) {
        yield* fs.writeFile(cache.path, kept);
        const fresh = yield* builder.build({ ...request, ...changed, prepareOnly: true });
        assert.isTrue(fresh.type === "built" && !fresh.usedOriginal);
      }
    }),
  ),
);

it.live("P1 S2 U1 names the feature that never ends, and builds the next draft", () =>
  run(
    Effect.gen(function* () {
      const { build } = yield* setUp({ puppet: true, stepTimeout: "1 second" });
      const late = yield* build("hangs");
      assert.deepEqual(late, {
        type: "ended",
        reason: "out-of-time",
        featureId: id("B"),
      });
      assert.strictEqual((yield* build("fine")).type, "built");
    }),
  ),
);

it.live("P3 U1 a worker that dies or runs out of memory says so, and the next one works", () =>
  run(
    Effect.gen(function* () {
      const { build } = yield* setUp({ puppet: true });
      const ended = { type: "ended", featureId: id("B") } as const;
      assert.deepEqual(yield* build("crashes"), { ...ended, reason: "crashed" });
      assert.deepEqual(yield* build("fills up"), { ...ended, reason: "out-of-memory" });
      assert.strictEqual((yield* build("fine")).type, "built");
    }),
  ),
);

it.live("P2 W5 keeps one worker until it holds too much, and takes no other build's answer", () =>
  run(
    Effect.gen(function* () {
      const { build, ended } = yield* setUp({ puppet: true });
      // The puppet answers with its process id, and with 99 for a build nobody waits for.
      const processOf = (draft: string) =>
        Effect.map(build(draft), (built) => (built.type === "built" ? built.reused : null));
      const first = yield* processOf("fine");
      assert.notStrictEqual(first, 99);
      assert.strictEqual(yield* processOf("big"), first);
      yield* ended;
      assert.notStrictEqual(yield* processOf("fine"), first);
    }),
  ),
);

it.live("P5 ends the worker when nobody needs it", () =>
  run(
    Effect.gen(function* () {
      const { build, ended } = yield* setUp({ puppet: true, idleTimeout: "50 millis" });
      yield* build("fine");
      yield* ended;
    }),
  ),
);

it.live(
  "switching robots releases an idle speculative worker and leaves a foreground build alone",
  () =>
    run(
      Effect.gen(function* () {
        const { builder, build, until, ended, modelPath, fs } = yield* setUp({ puppet: true });
        yield* builder.prepareAssembly({
          draft: "fine",
          features: [],
          looks: [],
          variables: [],
          sketchText: null,
          mayFail: [],
          modelPath,
          onshape: null,
        });
        yield* builder.releaseAssembly;
        yield* ended;
        const foreground = yield* Effect.forkChild(build("finishing"));
        yield* until((state) => state?.buildingId === "B");
        const release = yield* Effect.forkChild(builder.releaseAssembly, {
          startImmediately: true,
        });
        yield* fs.writeFileString(modelPath + ".release", "");
        assert.strictEqual((yield* Fiber.join(foreground)).type, "built");
        yield* Fiber.join(release);
        yield* ended;
      }),
    ),
);

// A change must stop optional replay even on the same tab. Killing the
// worker instead loses the geometry it just built.
it.live("an edit can use the same worker while preparing a link or a saved comparison", () =>
  run(
    Effect.gen(function* () {
      const { builder, build, until, modelPath, fs } = yield* setUp({ puppet: true });
      const inputs = { features: [], variables: [], mayFail: [], sketchText: null };
      for (const original of [undefined, { ...inputs, onshapePath: modelPath }]) {
        const warming = yield* Effect.forkChild(
          builder.prepare({
            ...inputs,
            draft: "yield",
            looks: [],
            modelPath,
            onshape: null,
            ...(original && { original }),
          }),
        );
        yield* until((state) => state?.buildingId === "warming");
        const next = yield* build("yield").pipe(Effect.timeout("3 seconds"));
        if (next.type !== "built") return assert.fail(next.reason);
        assert.strictEqual(next.reused, Number(yield* fs.readFileString(modelPath + ".pid")));
        yield* Fiber.join(warming);
      }
    }),
  ),
);

// Resume once after a strict check in the same worker. If a partial
// edit took over the studio, another warm-up would evict that edit.
it.live("resumes a paused comparison only behind a strict edit", () =>
  run(
    Effect.gen(function* () {
      for (const partial of [false, true]) {
        const { builder, build, until, modelPath, fs } = yield* setUp({ puppet: true });
        const inputs = { features: [], variables: [], mayFail: [], sketchText: null };
        const request = {
          ...inputs,
          draft: "resume",
          modelPath,
          looks: [],
          onshape: null,
          original: { ...inputs, onshapePath: modelPath },
        };
        const warming = yield* Effect.forkChild(builder.prepare(request));
        yield* until((state) => state?.buildingId === "warming");
        const next = yield* partial ? builder.build(request) : build("resume");
        if (next.type !== "built") return assert.fail(next.reason);
        yield* Fiber.join(warming);
        const pid = next.reused;
        const steps = yield* fs.readFileString(modelPath + ".steps");
        assert.strictEqual(steps, `warm ${pid}\nedit ${pid}\n` + (partial ? "" : `warm ${pid}\n`));
      }
    }),
  ),
);

it.live("a background comparison yields the worker to another draft", () =>
  run(
    Effect.gen(function* () {
      const { builder, build, until, modelPath } = yield* setUp({ puppet: true });
      const preparing = yield* Effect.forkChild(
        builder.prepare({
          draft: "hangs",
          features: [],
          looks: [],
          variables: [],
          sketchText: null,
          mayFail: [],
          modelPath,
          onshape: null,
        }),
      );
      yield* until((state) => state?.buildingId === "B");
      assert.strictEqual((yield* build("fine").pipe(Effect.timeout("5 seconds"))).type, "built");
      yield* Fiber.join(preparing);
    }),
  ),
);

it.live(
  "a check of the same synced shape keeps a finishing comparison but preempts a stuck one",
  () =>
    run(
      Effect.gen(function* () {
        const { builder, until, modelPath, fs } = yield* setUp({ puppet: true });
        const inputs = { features: [], variables: [], mayFail: [], sketchText: null };
        const request = {
          ...inputs,
          looks: [],
          modelPath,
          onshape: null,
          original: { ...inputs, onshapePath: modelPath + ".synced" },
        };
        const base = {
          ...inputs,
          draft: "fresh",
          looks: [],
          modelPath,
          onshape: { path: request.original.onshapePath },
        };
        const check = builder
          .finishComparison(base.onshape.path)
          .pipe(Effect.andThen(builder.build(base)));
        const warming = yield* Effect.forkChild(
          builder.prepareAssembly({ ...request, draft: "finishing" }),
        );
        yield* until((state) => state?.buildingId === "B");
        const pid = Number(yield* fs.readFileString(modelPath + ".pid"));
        const foreground = yield* Effect.forkChild(check, { startImmediately: true });
        yield* fs.writeFileString(modelPath + ".release", "");
        const done = yield* Fiber.join(foreground);
        assert.strictEqual(done.type === "built" && done.reused, pid);
        yield* Fiber.join(warming);
        const stuck = yield* Effect.forkChild(
          builder.prepareAssembly({ ...request, draft: "stuck comparison" }),
        );
        yield* until((state) => state?.buildingId === "stuck");
        const next = yield* check.pipe(Effect.timeout("5 seconds"));
        assert.isTrue(next.type === "built" && next.reused !== pid);
        yield* Fiber.interrupt(stuck);
      }),
    ),
);

// A strict check does not use the partial comparison, even for the very same
// tab. It must preempt that preparation, which can resume once the worker is idle.
it.live("an assembly yields to a strict check on its own thread and resumes afterwards", () =>
  run(
    Effect.gen(function* () {
      const { builder, build, until, modelPath, fs } = yield* setUp({ puppet: true });
      const warm = yield* Effect.forkChild(
        builder.prepareAssembly({
          draft: "assembly",
          features: [],
          variables: [],
          looks: [],
          mayFail: [],
          sketchText: null,
          modelPath,
          onshape: null,
        }),
      );
      yield* until((state) => state?.buildingId === "warming");
      assert.strictEqual(
        (yield* build("assembly").pipe(Effect.timeout("5 seconds"))).type,
        "built",
      );
      // A second edit in the same burst must get the worker before the retry.
      yield* build("assembly");
      yield* Fiber.join(warm).pipe(Effect.timeout("10 seconds"));
      assert.strictEqual(yield* fs.readFileString(modelPath + ".steps"), "wbbw");
    }),
  ),
);

it.live("W5 an interrupted build ends at once, and the next draft is built", () =>
  run(
    Effect.gen(function* () {
      const { build, until, ended } = yield* setUp({ puppet: true });
      const hanging = yield* Effect.forkChild(build("hangs"));
      yield* until((state) => state?.buildingId === "B");
      yield* Fiber.interrupt(hanging).pipe(Effect.timeout("5 seconds"));
      yield* ended;
      assert.strictEqual((yield* build("fine")).type, "built");
    }),
  ),
);

it.live("P3 a worker that died since the last draft says nothing about the next one", () =>
  run(
    Effect.gen(function* () {
      const { build } = yield* setUp({ puppet: true });
      assert.strictEqual((yield* build("dies later")).type, "built");
      assert.strictEqual((yield* build("fine")).type, "built");
      // Unless that one kills it.
      assert.strictEqual((yield* build("dies later")).type, "built");
      assert.deepInclude(yield* build("crashes"), { type: "ended", reason: "crashed" });
    }),
  ),
);

it.live("S2 trouble with the model file is not blamed on the last feature", () =>
  run(
    Effect.gen(function* () {
      const { build } = yield* setUp({ puppet: true, stepTimeout: "1 second" });
      const late = yield* build("hangs while drawing");
      assert.deepEqual(late, {
        type: "ended",
        reason: "out-of-time",
        featureId: null,
      });
    }),
  ),
);

it.live("U1 a name with a line separator in it does not break the draft", () =>
  run(
    Effect.gen(function* () {
      const { build } = yield* setUp();
      const features = bracket.features.map((feature) => ({
        ...feature,
        name: `${feature.name}\u2028and\u2029more`,
      }));
      const built = yield* build("bracket", features);
      assert.deepInclude(built, { type: "built", stop: null });
    }),
  ),
);
it.live("keeps advisory workers behind active and queued rebuilds", () =>
  run(
    Effect.gen(function* () {
      const { build, until, fs, modelPath } = yield* setUp({ puppet: true });
      const active = yield* Effect.forkChild(build("finishing"));
      yield* until((state) => state?.buildingId === "B");
      const queued = yield* Effect.forkChild(build("fine"), { startImmediately: true });
      const file = { modelId: "absent", path: modelPath };
      const first = yield* Effect.forkChild(checkBodies({ before: file, after: file }), {
        startImmediately: true,
      });
      const other = yield* Effect.forkChild(checkBodies({ before: file, after: file }), {
        startImmediately: true,
      });
      // The service interrupts only the old check on this draft.
      yield* Fiber.interrupt(first);
      const latest = yield* Effect.forkChild(checkBodies({ before: file, after: file }), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      assert.isUndefined(other.pollUnsafe());
      assert.isTrue(LocalBuilder.hasBuildWork());
      assert.isUndefined(latest.pollUnsafe());
      yield* fs.writeFileString(modelPath + ".release", "");
      assert.strictEqual((yield* Fiber.join(active)).type, "built");
      assert.strictEqual((yield* Fiber.join(queued)).type, "built");
      assert.isFalse(LocalBuilder.hasBuildWork());
      assert.isTrue((yield* Fiber.join(other)).aborted);
      assert.isTrue((yield* Fiber.join(latest)).aborted);
    }),
  ),
);
