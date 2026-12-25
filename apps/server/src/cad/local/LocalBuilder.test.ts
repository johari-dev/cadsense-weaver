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
import * as LocalBuilder from "./LocalBuilder.ts";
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
const send = (answer) => process.stdout.write(JSON.stringify(answer) + "\\n");
send({ type: "ready" });
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, draft } = JSON.parse(line);
  send({ type: "feature", id, featureId: "A" });
  send({ type: "feature", id, featureId: "B" });
  if (draft === "hangs") while (true);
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
  return { build, until, ended, modelPath, fs };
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
          madeBy,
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
