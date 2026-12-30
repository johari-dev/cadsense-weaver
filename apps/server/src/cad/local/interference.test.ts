import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CadLocalRebuild, OnshapeFeatureId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import Module, { type Manifold } from "manifold-3d";
import { vi } from "vite-plus/test";
import { writeModelFile } from "../models/writeModelFile.ts";
import * as LocalBuilder from "./LocalBuilder.ts";
import { checkBodies } from "./bodyWorker.ts";
import { compareDrawing, warningLines, withDrawingWarnings } from "./drawingWarnings.ts";

const encodeRebuild = Schema.encodeEffect(CadLocalRebuild);

it.live("warns only for new interference and splits, and clears on Undo", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const kernel = yield* Effect.promise(() => Module());
    kernel.setup();
    const M = kernel.Manifold;
    const scene = Effect.fnUntraced(function* (edited: boolean, full = false, partial = false) {
      const box = (x: number, height = 10) => M.cube([10, 10, height]).translate(x, 0, 0);
      const bolt = M.cylinder(20, 2, 2, 32);
      const hole = M.cylinder(20, 2.1, 2.1, 32);
      const plate = M.cube([10, 10, 10]).translate(-5, -5, 0).subtract(hole);
      const bodies: [string, Manifold][] = [
        ["Motor mount", box(edited ? 8 : 11)],
        ["Frame tube", box(0)],
        ["Wall", box(40, edited ? 20 : 10)],
        ["Neighbor", box(50)],
        ["Existing", box(80)],
        ["Existing partner", box(edited ? 86 : 88)],
        ["Touching", box(100)],
        ["Upper plate", box(edited ? 110 : 111)],
        ["Thin contact", box(130)],
        ["Other plate", box(edited ? 139.9 : 141)],
        ["Bolt", bolt.translate(160, 0, edited ? -1 : 0)],
        ["Drilled plate", plate.translate(160, 0, 0)],
        ["Base", edited ? box(180).add(box(192)) : box(180)],
        ["Module", box(225)],
        ["Old standoff", box(217)],
        ["New standoff", box(edited ? 233 : 236)],
      ];
      if (full) bodies.push(["Added block", box(48)]);
      const key = (id: string) => (full ? "engine-" + id : partial ? "preview-" + id : id);
      const data = writeModelFile(
        bodies.map(([id, solid]) => {
          const mesh = solid.getMesh64();
          const positions = Array.from(mesh.vertProperties, (v) => v / 1000);
          const indices = [...mesh.triVerts];
          solid.delete();
          return {
            id: key(id),
            name: id,
            positions,
            indices,
            normals: positions.map((_, i) => (i % 3 === 2 ? 1 : 0)),
            faces: [{ id: key(id), color: [1, 2, 3, 255] as const }],
            faceEnds: [indices.length],
            faceVertexEnds: [positions.length / 3],
          };
        }),
        new Map(),
        {
          partColors: {},
          solidParts: Object.fromEntries(bodies.map(([name]) => [key(name), true])),
          ...(full && {
            bodyQueries: {
              solids: bodies.map(([name]) => key(name)),
              createdBy: { block: [key("Added block")] },
            },
          }),
          faceFeatureIds: {},
        },
      );
      const hash = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new Uint8Array(data)),
      );
      const modelId = Buffer.from(hash).toString("hex");
      const path = dir + "/" + modelId;
      yield* fs.writeFile(path, data);
      return {
        path,
        modelId,
        ...(partial && { origins: Object.fromEntries(bodies.map(([name]) => [key(name), name])) }),
        queries: bodies
          .filter(([name]) => name !== "Added block")
          .map(([name]) => ({ faceId: key(name), part: "query-" + name })),
      };
    });
    const before = yield* scene(false),
      after = yield* scene(true);
    // The slot was idle, then a rebuild arrived just as the worker was
    // about to start. The same check must still find the overlap on retry.
    using _arrival = vi
      .spyOn(LocalBuilder, "hasBuildWork")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const result = yield* checkBodies({ before, after });
    assert.deepEqual(result.overlaps.map((p) => [...p.parts].sort().join(" + ")).sort(), [
      "Frame tube + Motor mount",
      "Module + New standoff",
    ]);
    assert.isTrue(result.overlaps.find((p) => p.parts.includes("Module"))?.possible);
    assert.isFalse(result.overlaps.find((p) => p.parts.includes("Frame tube"))?.possible);
    assert.deepEqual(result.splits, [{ name: "Base", solids: 2 }]);
    assert.isFalse(result.incomplete);
    const undone = yield* checkBodies({ before: after, after: before });
    assert.deepEqual(undone.overlaps, []);
    assert.deepEqual(undone.splits, []);
    // Main had these overlaps and the disconnected base before the preceding edit.
    const returned = yield* checkBodies({ before, after, main: after });
    assert.deepEqual(returned.overlaps, []);
    assert.deepEqual(returned.splits, []);
    const stale = yield* checkBodies({ before, after: { ...after, modelId: before.modelId } });
    assert.isTrue(stale.incomplete);
    assert.deepEqual(stale.overlaps, []);
    const full = yield* scene(true, true);
    // A timed-out comparison can leave a moved body under its synced id.
    // A successful retry identifies that same body by its unique Main query.
    const partial = yield* scene(false, false, true);
    const prior = { path: partial.path, modelId: partial.modelId, origins: partial.origins };
    const retry = yield* checkBodies({
      before: prior,
      after: { ...full, added: ["block"] },
      main: before,
    });
    assert.isFalse(retry.incomplete);
    assert.isTrue(retry.overlaps.some((p) => p.parts.includes("Frame tube")));
    const noProof = yield* checkBodies({
      before: prior,
      after: full,
      main: { ...before, queries: [] },
    });
    assert.isTrue(noProof.incomplete);
    assert.deepEqual(noProof.overlaps, []);
    const checked = yield* checkBodies({
      before,
      after: { ...full, added: ["block"], uncertain: ["Frame tube"] },
    });
    assert.isTrue(checked.overlaps.some((p) => p.parts.includes("Frame tube") && p.possible));
    assert.isTrue(
      checked.overlaps.some((p) => p.parts.includes("Added block") && p.parts.includes("Wall")),
    );
    const a = {
      draftRevision: 2,
      features: [
        {
          featureId: OnshapeFeatureId.make("mount"),
          status: "OK" as const,
          message: null,
          parameterId: null,
        },
      ],
      stop: null,
      leftOut: [],
      modelId: after.modelId,
    };
    const b = { ...a, draftRevision: 3 };
    const scope = yield* Effect.scope;
    // Pause publication so the panel has to show the creator's split before the mesh reply.
    const published = yield* Deferred.make<void>();
    const seen = yield* Deferred.make<void>();
    const split = { name: "Plate", solids: 3 };
    const showing = { rebuilding: null, result: a };
    const check = yield* compareDrawing(
      scope,
      a,
      null,
      before,
      { ...after, splits: [split] },
      Deferred.succeed(published, undefined).pipe(Effect.andThen(Deferred.await(seen))),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(published);
    // An Undo on another panel must not wait for, or be overwritten by, this comparison.
    const undo = { rebuilding: null, result: { ...b, modelId: before.modelId } };
    const painted = yield* Deferred.make<void>();
    const replacement = yield* Stream.make(showing).pipe(
      Stream.concat(Stream.fromEffect(Effect.as(Deferred.await(painted), undo))),
      withDrawingWarnings,
      Stream.tap(() => Deferred.succeed(painted, undefined)),
      Stream.runCollect,
      Effect.timeout("2 seconds"),
    );
    assert.deepEqual(
      replacement.map((s) => s.warnings?.splits),
      [[split], undefined],
    );
    assert.deepEqual(replacement[1], undo);
    const notices = yield* Stream.make(showing).pipe(
      withDrawingWarnings,
      Stream.tap(() => Deferred.succeed(seen, undefined)),
      Stream.mapEffect((state) => encodeRebuild(state)),
      Stream.runCollect,
    );
    yield* Fiber.join(yield* Fiber.join(check));
    const identity = { modelId: after.modelId, draftRevision: a.draftRevision };
    assert.deepEqual(
      notices.map((state) => state.warnings),
      [
        { ...identity, overlaps: [], splits: [split] },
        {
          ...identity,
          overlaps: [["Motor mount", "Frame tube"]],
          splits: [split, { name: "Base", solids: 2 }],
        },
      ],
    );
    const reopened = yield* Stream.make(showing).pipe(withDrawingWarnings, Stream.runCollect);
    assert.deepEqual(
      reopened.map((state) => state.warnings),
      [notices[1]!.warnings],
    );
    const first = yield* compareDrawing(scope, a, null, before, after);
    yield* Fiber.interrupt(first);
    const second = yield* compareDrawing(scope, b, a, before, after);
    yield* Fiber.join(second);
    assert.match(warningLines(b, "check").join(" "), /since the last check.*Motor mount/i);
    assert.match(warningLines(b, "view").join(" "), /Possible new overlap/);
    const c = { ...b, draftRevision: 4 };
    yield* Fiber.join(yield* compareDrawing(scope, c, b, before, after));
    assert.deepEqual(warningLines(c, "check"), []);
    // The same overlap is still new if the preceding comparison had no proof.
    const unknown = { ...b, modelId: full.modelId };
    yield* Fiber.join(
      yield* compareDrawing(scope, unknown, null, before, { ...full, queries: [] }),
    );
    assert.match(warningLines(unknown, "check").join(" "), /could not be checked/);
    yield* Fiber.join(yield* compareDrawing(scope, c, unknown, before, after));
    assert.match(warningLines(c, "check").join(" "), /since the last check.*Motor mount/i);
    // The edit sees the split before the first view learns about the overlap.
    const draft = { ...b, draftRevision: 5 };
    const reported = new Set<string>();
    const edit = Effect.sync(() => {
      const reply = warningLines(draft, "edit", reported).join(" ");
      assert.match(reply, /Base.*split.*user in one sentence.*only make repairs if asked/);
      assert.notMatch(reply, /overlap/);
    });
    yield* Fiber.join(
      yield* compareDrawing(
        scope,
        draft,
        null,
        before,
        { ...after, splits: [{ name: "Base", solids: 2 }] },
        edit,
      ),
    );
    const view = warningLines(draft, "view", reported).join(" ");
    assert.match(view, /now overlaps.*Possible new overlap/);
    assert.match(view, /Keep possible overlaps private/);
    assert.match(view, /Tell the user.*confirmed/);
    assert.notMatch(view, /split/);
    assert.deepEqual(warningLines(draft, "view", reported), []);
    assert.deepEqual(warningLines(draft, "check", reported), []);
    // A different agent taking over the same draft still gets both findings.
    assert.match(warningLines(draft, "check", new Set()).join(" "), /overlaps.*split/);
    // Uncertain geometry on both changed parts leaves only possible overlaps.
    const uncertain = { ...draft, draftRevision: 6 };
    yield* Fiber.join(
      yield* compareDrawing(scope, uncertain, null, before, {
        ...after,
        uncertain: ["Motor mount", "Base"],
      }),
    );
    const privateReply = warningLines(uncertain, "check").join(" ");
    assert.match(privateReply, /Possible new overlap.*Keep possible overlaps private/);
    assert.notMatch(privateReply, /Tell the user/);
    // Another draft's pending comparison must survive a rapid replacement.
    const other = { ...a };
    const old = yield* compareDrawing(scope, a, null, before, after);
    const pending = yield* compareDrawing(scope, other, null, before, after);
    yield* Fiber.interrupt(old);
    const latest = yield* compareDrawing(scope, b, a, before, after);
    yield* Fiber.join(pending);
    yield* Fiber.join(latest);
    for (const result of [other, b])
      assert.match(warningLines(result, "check").join(" "), /Motor mount/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
