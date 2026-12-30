import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CadBatchId,
  CadMilestoneId,
  type CadLocalError,
  CadModelHeader,
  CadRequestError,
  type CadModelBase,
  type CadModelSource,
  OnshapeFeatureId,
  CadPartStudioRef,
  OnshapeDocumentId,
  OnshapeWorkspaceId,
  OnshapeUserId,
  OnshapeElementId,
  OnshapeMicroversionId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter } from "effect/http";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { layerAssetRoute } from "../../http.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { edgesFromFaces } from "./readTessellation.ts";
import * as CadModels from "./CadModels.ts";
import { cadModelPath } from "./modelPath.ts";
import { readModelHeader } from "./readModelHeader.ts";
import recordedEdges from "./fixtures/repeated-part-edges.json" with { type: "json" };
import {
  syntheticGlb,
  type SyntheticPart,
  syntheticTessellation,
} from "./syntheticTessellation.ts";

// Failures these guard against: a face, normal, edge, id or color drawn on the wrong part or place;
// a mirrored or resized part sharing a mesh that does not fit; an unreadable response replacing a
// good model; a download without a signed URL; cleanup deleting a model that a thread still uses;
// a file without parts counting as unreadable, or a cut-off file counting as one without parts.

const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(CadModelHeader));

/** Reads a model file the way its format describes, sharing no code with the writer. */
function open(file: ArrayBuffer) {
  const text = new TextDecoder();
  expect(text.decode(file.slice(0, 4))).toBe("CADM");
  const headerLength = new DataView(file).getUint32(4, true);
  const start = 8 + headerLength;
  expect(start % 4).toBe(0);
  const header = decodeHeader(text.decode(file.slice(8, start)));
  const { positions, normals, indices, faceEnds, edgePoints, edgeEnds } = header.sections;
  const at = (section: { readonly byteOffset: number }) => start + section.byteOffset;
  return {
    header,
    positions: new Float32Array(file, at(positions), positions.length),
    normals: new Int16Array(file, at(normals), normals.length),
    indices: new Uint32Array(file, at(indices), indices.length),
    faceEnds: new Uint32Array(file, at(faceEnds), faceEnds.length),
    edgePoints: new Float32Array(file, at(edgePoints), edgePoints.length),
    edgeEnds: new Uint32Array(file, at(edgeEnds), edgeEnds.length),
  };
}

type Point = readonly [number, number, number];

/** Every part as drawn: world-space corners and normals per face, and points per edge, by id. */
function drawn(file: ArrayBuffer) {
  const model = open(file);
  return model.header.parts.map((part) => {
    const mesh = model.header.meshes[part.mesh]!;
    const m = part.transform;
    const turn = ([x, y, z]: Point): Point => [
      m[0]! * x + m[4]! * y + m[8]! * z,
      m[1]! * x + m[5]! * y + m[9]! * z,
      m[2]! * x + m[6]! * y + m[10]! * z,
    ];
    const place = (point: Point): Point => {
      const [x, y, z] = turn(point);
      return [x + m[12]!, y + m[13]!, z + m[14]!];
    };
    const triple = (from: ArrayLike<number>, index: number): Point => [
      from[index]!,
      from[index + 1]!,
      from[index + 2]!,
    ];
    const faces = part.faceIds.map((id, face) => {
      const from = face === 0 ? 0 : model.faceEnds[mesh.faces.start + face - 1]!;
      const to = model.faceEnds[mesh.faces.start + face]!;
      const corners = Array.from(
        model.indices.subarray(mesh.indices.start + from, mesh.indices.start + to),
      );
      return {
        id,
        corners: corners.map((vertex) =>
          place(triple(model.positions, mesh.positions.start + vertex * 3)),
        ),
        normals: corners.map((vertex) => {
          const start = (mesh.positions.start / 3) * 4 + vertex * 4;
          const [x, y, z] = triple(model.normals, start);
          return turn([x / 32767, y / 32767, z / 32767]);
        }),
      };
    });
    const edges = part.edgeIds.map((id, edge) => {
      const from = edge === 0 ? 0 : model.edgeEnds[mesh.edges.start + edge - 1]!;
      const to = model.edgeEnds[mesh.edges.start + edge]!;
      return {
        id,
        points: Array.from({ length: to - from }, (_, point) =>
          place(triple(model.edgePoints, mesh.edgePoints.start + (from + point) * 3)),
        ),
      };
    });
    return { part, faces, edges };
  });
}

interface RawVector {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
interface RawTessellation {
  readonly faces: {
    readonly facetPoints: ReadonlyArray<RawVector>;
    readonly bodies: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly faces: ReadonlyArray<{
        readonly id: string;
        readonly facets: ReadonlyArray<{
          readonly indices: ReadonlyArray<number>;
          readonly normals: ReadonlyArray<RawVector>;
        }>;
      }>;
    }>;
  };
  readonly edges: {
    readonly bodies: ReadonlyArray<{
      readonly id: string;
      readonly edges: ReadonlyArray<{
        readonly id: string;
        readonly vertices: ReadonlyArray<RawVector>;
      }>;
    }>;
  };
}

const vector = ({ x, y, z }: RawVector): Point => [x, y, z];
const minus = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Point, b: Point): Point => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (a: Point) => Math.hypot(...a);
/** Sums over triangles, so they do not depend on how a flat face was split. */
function measure(corners: ReadonlyArray<Point>) {
  let area = 0;
  let turned: Point = [0, 0, 0];
  for (let at = 0; at < corners.length; at += 3) {
    const [a, b, c] = [corners[at]!, corners[at + 1]!, corners[at + 2]!];
    const normal = cross(minus(b, a), minus(c, a));
    area += length(normal) / 2;
    turned = [turned[0] + normal[0], turned[1] + normal[1], turned[2] + normal[2]];
  }
  return { area, turned };
}
/** Farthest any of `points` is from the nearest of `others`. */
const gap = (points: ReadonlyArray<Point>, others: ReadonlyArray<Point>) =>
  Math.max(...points.map((a) => Math.min(...others.map((b) => length(minus(a, b))))));

/** Checks the picture against the response it came from, finding every face and edge by its id. */
function expectSameShape(file: ArrayBuffer, raw: RawTessellation) {
  const parts = drawn(file);
  expect(parts.length).toBe(raw.faces.bodies.length);
  for (const { part, faces, edges } of parts) {
    const body = raw.faces.bodies.find(({ id }) => id === part.partId)!;
    expect(part.name).toBe(body.name);
    expect(faces.map(({ id }) => id).toSorted()).toEqual(body.faces.map(({ id }) => id).toSorted());
    for (const { id, corners, normals } of faces) {
      const { facets } = body.faces.find((face) => face.id === id)!;
      const expected = facets.flatMap((facet) =>
        facet.indices.map((point) => vector(raw.faces.facetPoints[point]!)),
      );
      // Each corner as a point and the tip of its normal, so a normal on the wrong corner shows.
      const tips = (points: ReadonlyArray<Point>, directions: ReadonlyArray<Point>) =>
        points.map((point, at) => minus(point, directions[at]!));
      const rawNormals = facets.flatMap((facet) => facet.normals.map(vector));
      expect(corners.length).toBe(expected.length);
      expect(gap(corners, expected)).toBeLessThan(2e-6);
      expect(gap(expected, corners)).toBeLessThan(2e-6);
      expect(gap(tips(corners, normals), tips(expected, rawNormals))).toBeLessThan(1e-4);
      const is = measure(corners);
      const should = measure(expected);
      expect(Math.abs(is.area - should.area)).toBeLessThan(1e-7);
      expect(length(minus(is.turned, should.turned))).toBeLessThan(1e-7);
    }
    const rawEdges = raw.edges.bodies.find(({ id }) => id === part.partId)!.edges;
    expect(edges.map(({ id }) => id).toSorted()).toEqual(rawEdges.map(({ id }) => id).toSorted());
    for (const { id, points } of edges) {
      const expected = rawEdges.find((edge) => edge.id === id)!.vertices.map(vector);
      expect(points.length).toBe(expected.length);
      expect(
        Math.max(...points.map((point, at) => length(minus(point, expected[at]!)))),
      ).toBeLessThan(2e-6);
    }
  }
}

/** The mesh each part is drawn from, by part id. */
const meshesOf = (file: ArrayBuffer) =>
  Object.fromEntries(drawn(file).map(({ part }) => [part.partId, part.mesh]));

interface RawGltf {
  readonly nodes: ReadonlyArray<{
    readonly name?: string;
    readonly mesh?: number;
    readonly children?: ReadonlyArray<number>;
    readonly extensions: { readonly PTC_onshape_metadata: { readonly id: readonly [string] } };
  }>;
  readonly accessors: ReadonlyArray<{ readonly bufferView: number; readonly count: number }>;
  readonly bufferViews: ReadonlyArray<{ readonly byteOffset: number }>;
}

/** What the recorded glTF holds. Onshape writes three accessors per mesh: points, normals, indices. */
function readRecorded(glb: Uint8Array): RawTessellation["faces"] {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLength = view.getUint32(12, true);
  const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength))) as RawGltf;
  const facetPoints: Array<RawVector> = [];
  const place = (accessor: number) => {
    const { bufferView, count } = gltf.accessors[accessor]!;
    return { count, start: 28 + jsonLength + gltf.bufferViews[bufferView]!.byteOffset };
  };
  const vectors = (accessor: number) => {
    const { count, start } = place(accessor);
    return Array.from({ length: count }, (_, at): RawVector => {
      const value = (axis: number) => view.getFloat32(start + at * 12 + axis * 4, true);
      return { x: value(0), y: value(1), z: value(2) };
    });
  };
  const idOf = (node: RawGltf["nodes"][number]) => node.extensions.PTC_onshape_metadata.id[0];
  const bodies = gltf.nodes
    .filter(({ children }) => children !== undefined)
    .map((body) => ({
      id: idOf(body),
      name: body.name ?? "",
      faces: body.children!.map((child) => {
        const node = gltf.nodes[child]!;
        const first = facetPoints.length;
        facetPoints.push(...vectors(node.mesh! * 3));
        const normals = vectors(node.mesh! * 3 + 1);
        const { count, start } = place(node.mesh! * 3 + 2);
        const corners = Array.from({ length: count }, (_, at) =>
          view.getUint16(start + at * 2, true),
        );
        const facets = Array.from({ length: count / 3 }, (_, at) => {
          const triangle = corners.slice(at * 3, at * 3 + 3);
          return {
            indices: triangle.map((corner) => first + corner),
            normals: triangle.map((corner) => normals[corner]!),
          };
        });
        return { id: idOf(node), facets };
      }),
    }));
  return { facetPoints, bodies };
}

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const recordedEdgesJson = bytesOf(recordedEdges);
const recordedGlb = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFile(`${import.meta.dirname}/fixtures/repeated-part.glb`);
});
const synthetic = (parts: ReadonlyArray<SyntheticPart>) => {
  const raw = syntheticTessellation(parts);
  return { raw, facesGlb: syntheticGlb(raw.faces), edgesJson: bytesOf(raw.edges) };
};

/** A binary glTF file, with a binary chunk only if `binary` is given. */
function glbOf(json: object, binary: Uint8Array | null) {
  const text = JSON.stringify(json);
  const padded = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const file = new Uint8Array(20 + padded.length + (binary ? 8 + binary.length : 0));
  const view = new DataView(file.buffer);
  [0x46546c67, 2, file.length, padded.length, 0x4e4f534a].forEach((word, at) =>
    view.setUint32(at * 4, word, true),
  );
  file.set(padded, 20);
  if (binary) {
    view.setUint32(20 + padded.length, binary.length, true);
    view.setUint32(24 + padded.length, 0x004e4942, true);
    file.set(binary, 28 + padded.length);
  }
  return file;
}

const plate: SyntheticPart = {
  id: "PLATE",
  size: [0.2, 0.08, 0.006],
  holes: 3,
  segments: 24,
  position: [0, 0, 0],
};

const thread = (name: string) => ThreadId.make(name);
const microversionId = OnshapeMicroversionId.make("0123456789abcdef01234567");
const base = { elementId: OnshapeElementId.make("89abcdef0123456789abcdef"), microversionId };
const syncedOf = (of: CadModelBase | null) =>
  ({ _tag: "synced", base: of }) satisfies CadModelSource;
const synced: CadModelSource = syncedOf(base);

const layerServices = AssetSigner.layer.pipe(
  Layer.provideMerge(WorkspacePreviewRevisions.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "cad-models-test-" }),
  ),
  Layer.provideMerge(NodeHttpPlatform.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);
const layerTest = CadModels.layer.pipe(Layer.provideMerge(layerServices));

/**
 * The models, where `count` writes of a file called `name` wait for a `release`, after the first `after` of
 * them. A thread's record is written as `contents.tmp`, inside the file lock.
 */
const holdSaves = Effect.fnUntraced(function* (name: string, count = 1, after = 0) {
  const gates = yield* Effect.all(
    Array.from({ length: count }, () =>
      Effect.all({ reached: Deferred.make<void>(), released: Deferred.make<void>() }),
    ),
  );
  let writes = 0;
  const holdIt = (filePath: string) =>
    Effect.suspend(() => {
      const gate = filePath.endsWith(name) ? gates[writes++ - after] : undefined;
      return gate === undefined
        ? Effect.void
        : Effect.andThen(Deferred.succeed(gate.reached, undefined), Deferred.await(gate.released));
    });
  const layerHeldFiles = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => holdIt(from).pipe(Effect.andThen(fs.rename(from, to))),
        writeFile: (filePath, ...rest) =>
          holdIt(filePath).pipe(Effect.andThen(fs.writeFile(filePath, ...rest))),
        writeFileString: (filePath, ...rest) =>
          holdIt(filePath).pipe(Effect.andThen(fs.writeFileString(filePath, ...rest))),
      }),
    ),
  );
  return {
    layer: CadModels.layer.pipe(
      Layer.provide(layerHeldFiles),
      Layer.provideMerge(layerServices),
      Layer.fresh,
    ),
    reached: (save = 0) => Deferred.await(gates[save]!.reached),
    release: (save = 0) => Deferred.succeed(gates[save]!.released, undefined),
  };
});

/** Downloads through the app's own asset route. */
const download = Effect.fn("test.download")(function* (relativeUrl: string, init?: RequestInit) {
  const context = yield* Effect.context<Layer.Success<typeof layerTest>>();
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerAssetRoute.pipe(Layer.provideMerge(Layer.succeedContext(context))) as never,
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const response = yield* Effect.promise(() =>
    (handler as (request: Request) => Promise<Response>)(
      new Request(`http://localhost${relativeUrl}`, init),
    ),
  );
  return { response, bytes: yield* Effect.promise(() => response.arrayBuffer()) };
});

const batch = (id: string) => ({ _tag: "batch", batchId: CadBatchId.make(id) }) as const;

type SaveInput = Parameters<CadModels.CadModels["Service"]["save"]>[0];
const save = Effect.fn("test.save")(function* (
  name: string,
  { facesGlb, edgesJson }: Pick<SaveInput, "facesGlb" | "edgesJson">,
  more?: Partial<
    Pick<
      SaveInput,
      | "source"
      | "preview"
      | "comparisonOnly"
      | "partColors"
      | "solidParts"
      | "faceFeatureIds"
      | "bodyQueries"
      | "isSamePart"
    >
  >,
) {
  const models = yield* CadModels.CadModels;
  const saved = yield* models.save({
    threadId: thread(name),
    microversionId,
    facesGlb,
    edgesJson,
    source: synced,
    partColors: new Map(),
    solidParts: new Map(),
    faceFeatureIds: new Map(),
    ...more,
  });
  return saved ?? (yield* new CadRequestError({ reason: "no-model" }));
});
const saveRecorded = Effect.fn("test.saveRecorded")(function* (
  name: string,
  more?: Parameters<typeof save>[2],
) {
  return yield* save(name, { facesGlb: yield* recordedGlb, edgesJson: recordedEdgesJson }, more);
});
const read = Effect.fn("test.read")(function* (name: string, source = synced) {
  const models = yield* CadModels.CadModels;
  return yield* models.read({ threadId: thread(name), source });
});
const reasonOf = <A, R>(effect: Effect.Effect<A, CadLocalError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (error._tag === "CadRequestError" ? error.reason : error._tag)),
  );

/** The disk stamps files with the real time, so a test about their age starts there. */
const realNow = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped();
  return Option.getOrThrow((yield* fs.stat(file)).mtime).getTime();
}).pipe(Effect.scoped);

it.layer(layerTest)("CadModels", (it) => {
  it.effect("draws the recorded copies from one mesh, exactly as Onshape described them", () =>
    Effect.gen(function* () {
      const saved = yield* saveRecorded("recorded");
      const model = yield* read("recorded");
      expect(model).toMatchObject({ modelId: saved.modelId, microversionId, source: synced });
      const { response, bytes } = yield* download(model.relativeUrl);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(bytes.byteLength).toBe(model.byteLength);
      expectSameShape(bytes, { faces: readRecorded(yield* recordedGlb), edges: recordedEdges });
      // JHD is the original, JSD its mirror image, the rest moved and turned copies.
      const { JHD, JSD, ...copies } = meshesOf(bytes);
      expect(copies).toEqual({ JND: JHD, JNH: JHD, JQD: JHD, JQH: JHD, JRD: JHD });
      expect(JSD).not.toBe(JHD);
      for (const { part } of drawn(bytes)) {
        expect(part.faceColors.map(({ color }) => color)).toEqual([[229, 25, 25, 255]]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("works the lines out from the faces when Onshape did not give the edges", () =>
    Effect.gen(function* () {
      const facesGlb = yield* recordedGlb;
      /** Each part's lines: how many, how long together, and how far they reach. */
      const linesOf = Effect.fnUntraced(function* (name: string, edgesJson: Uint8Array | null) {
        const { relativeUrl } = yield* save(name, { facesGlb, edgesJson });
        const { bytes } = yield* download(relativeUrl);
        return drawn(bytes).map(({ part, edges }) => {
          const points = edges.flatMap((edge) => edge.points);
          return {
            partId: part.partId,
            ids: new Set(part.edgeIds.map((id) => id === "")),
            length: edges
              .flatMap(({ points: all }) =>
                all.slice(1).map((point, at) => [all[at]!, point] as const),
              )
              .reduce((sum, [a, b]) => sum + Math.hypot(...a.map((v, axis) => v - b[axis]!)), 0),
            reach: [0, 1, 2].flatMap((axis) => {
              const along = points.map((point) => point[axis]!);
              return [Math.min(...along), Math.max(...along)];
            }),
          };
        });
      });
      const theirs = yield* linesOf("edges", recordedEdgesJson);
      const ours = yield* linesOf("no edges", null);
      expect(ours.map(({ partId }) => partId)).toEqual(theirs.map(({ partId }) => partId));
      for (const [index, { ids, length, reach }] of ours.entries()) {
        expect(ids).toEqual(new Set([true]));
        expect(length / theirs[index]!.length).toBeCloseTo(1, 2);
        for (const [at, end] of reach.entries())
          expect(end).toBeCloseTo(theirs[index]!.reach[at]!, 5);
      }
      // The same when it names the parts and leaves out their edges.
      const { errorEnum, bodies } = recordedEdges;
      const edgesJson = bytesOf({ errorEnum, bodies: bodies.map(({ id }) => ({ id })) });
      const { modelId } = yield* save("edges left out", { facesGlb, edgesJson });
      expect(modelId).toBe((yield* read("no edges")).modelId);
    }).pipe(Effect.scoped),
  );

  it("ends a worked-out edge at a corner, and draws each once, and none along a seam", () => {
    // A sheet of one face, 3 by 2, and a round one.
    const sheet = {
      positions: [0, 0, 0, 3, 0, 0, 3, 2, 0, 0, 2, 0],
      indices: [0, 1, 2, 0, 2, 3],
    };
    const steps = 48;
    const rim = Array.from({ length: steps }, (_, at) => (at / steps) * 2 * Math.PI);
    const disc = {
      positions: [0, 0, 0, ...rim.flatMap((angle) => [Math.cos(angle), Math.sin(angle), 0])],
      indices: rim.flatMap((_, at) => [0, at + 1, ((at + 1) % steps) + 1]),
    };
    const edgesOf = ({ positions, indices }: typeof sheet, ends: Array<number> = []) => {
      const faceEnds = [...ends, indices.length];
      const edges = edgesFromFaces({ positions, indices, faceEnds });
      return edges.ends.map((end, at) => {
        const start = at === 0 ? 0 : edges.ends[at - 1]!;
        return Array.from({ length: end - start }, (_, i) =>
          edges.points.slice((start + i) * 3, (start + i + 1) * 3),
        );
      });
    };
    const sides = edgesOf(sheet).map(([from, to, ...more]) => {
      expect(more).toEqual([]);
      return Math.hypot(...from!.map((v, axis) => v - to![axis]!));
    });
    expect(sides.toSorted((a, b) => a - b)).toEqual([2, 2, 3, 3]);
    expect(edgesOf(disc).map((points) => points.length)).toEqual([steps + 1]);
    // A lid and the wall under it, around the origin. The wall's last points are its first ones again, but
    // for the rounding of a sine, which gives -2.4e-16 where the first ones have 0. The lid's rim is the
    // wall's upper one, a tenth of a nanometer off, as Onshape's numbers are.
    const around = Array.from({ length: steps + 1 }, (_, at) => (at / steps) * 2 * Math.PI);
    const wall = around.flatMap((angle) =>
      [0, -1].flatMap((z) => [Math.cos(angle), Math.sin(angle), z]),
    );
    const ofWall = rim.flatMap((_, at) => [0, 1, 3, 0, 3, 2].map((corner) => at * 2 + corner));
    const cup = {
      positions: [...wall, ...disc.positions.map((value) => value + 1e-10)],
      indices: [...ofWall, ...disc.indices.map((corner) => wall.length / 3 + corner)],
    };
    expect(edgesOf(cup, [ofWall.length]).map((points) => points.length)).toEqual([
      steps + 1,
      steps + 1,
    ]);
    // Five meters away, where the next number that a file can hold is half a micrometer on.
    const far = cup.positions.map((value, at) =>
      Math.fround(value + 5 + (at < wall.length ? 0 : 2 ** -21)),
    );
    expect(edgesOf({ ...cup, positions: far }, [ofWall.length])).toHaveLength(2);
    // Yet something that thin at the origin keeps both of its sides, and so does what is two such numbers
    // wide farther out.
    for (const [at, wide] of [
      [0, 1e-7],
      [0.9, 2 ** -23],
      [7, 2 ** -20],
      // From here on the numbers are twice as far apart as before it, whichever side comes first.
      [8, -(2 ** -20)],
      [8 - 2 ** -20, 2 ** -20],
    ] as const) {
      const thin = sheet.positions.map((value, index) =>
        index % 3 === 1 ? Math.fround(at) + (value / 2) * wide : value,
      );
      expect(edgesOf({ ...sheet, positions: thin })).toHaveLength(4);
    }
  });

  it.effect("does not trust a shape that parts were missing from, or that nobody counted", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const threadId = thread("missing");
      const drop = (partsWithoutShape: number | null) =>
        models.dropSynced({ threadId, base, partsWithoutShape, isSamePart: true });
      yield* drop(35);
      const missing = { onshapePath: null, synced: "other", storedAt: null };
      expect(yield* models.shapesOf(threadId, base)).toMatchObject({
        ...missing,
        partsWithoutShape: 35,
      });
      expect(yield* models.shapesOf(threadId, base)).not.toHaveProperty("referencePending");
      // The count is of that version alone.
      const later = { ...base, microversionId: OnshapeMicroversionId.make("f".repeat(24)) };
      expect((yield* models.shapesOf(threadId, later)).partsWithoutShape).toBe(0);
      yield* drop(null);
      expect(yield* models.shapesOf(threadId, base)).toMatchObject({
        ...missing,
        partsWithoutShape: 0,
        referencePending: true,
      });
      expect(yield* models.shapesOf(threadId, later)).not.toHaveProperty("referencePending");
      yield* drop(0);
      expect(yield* models.shapesOf(threadId, base)).not.toHaveProperty("referencePending");
      expect((yield* models.shapesOf(threadId, base)).synced).toBe("same");
      const folder = path.join(stateDir, "cad-models", "threads");
      const [record] = yield* fs.readDirectory(folder);
      const file = path.join(folder, record!);
      const { partsWithoutShape: _, ...older } = JSON.parse(yield* fs.readFileString(file));
      yield* fs.writeFileString(file, JSON.stringify(older));
      expect(yield* models.shapesOf(threadId, base)).toMatchObject(missing);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("gives the same file whatever order Onshape lists the same parts in", () =>
    Effect.gen(function* () {
      const parts = ["A", "B", "C"].map((id, at): SyntheticPart => ({
        ...plate,
        id,
        position: [at, 0, 0],
      }));
      const first = yield* save("first", synthetic(parts));
      const again = yield* save("again", synthetic(parts.toReversed()));
      expect(again.modelId).toBe(first.modelId);
    }),
  );

  it.effect("tells paint, chosen colors and Onshape's automatic color apart", () =>
    Effect.gen(function* () {
      const [red, green, white] = [
        [255, 0, 0] as const,
        [0, 200, 0] as const,
        [255, 255, 255] as const,
      ];
      const parts = [
        { ...plate, id: "CHOSEN", color: green, holeColor: red },
        { ...plate, id: "CHOSEN_WITH_WHITE", color: green, holeColor: white },
        { ...plate, id: "AUTOMATIC", color: null, holeColor: red },
        { ...plate, id: "UNKNOWN", color: null },
      ];
      const model = yield* save("colors", synthetic(parts), {
        partColors: new Map([
          ["CHOSEN_WITH_WHITE", [...green, 255] as const],
          ["AUTOMATIC", [157, 207, 237, 255] as const],
        ]),
      });
      const { bytes } = yield* download(model.relativeUrl);
      const colors = drawn(bytes).map(({ part }) => [
        part.partId,
        part.color.slice(0, 3),
        part.faceColors.map(({ face, color }) => [part.faceIds[face], color.slice(0, 3)]),
      ]);
      expect(colors).toEqual([
        ["AUTOMATIC", [157, 207, 237], [["AUTOMATICF6", red]]],
        ["CHOSEN", green, [["CHOSENF6", red]]],
        ["CHOSEN_WITH_WHITE", green, [["CHOSEN_WITH_WHITEF6", white]]],
        ["UNKNOWN", [184, 184, 184], []],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "says which parts are solids, also where they share a mesh, and nothing if unknown",
    () =>
      Effect.gen(function* () {
        const parts = ["SOLID", "SURFACE", "UNKNOWN"].map((id, at): SyntheticPart => ({
          ...plate,
          id,
          position: [at, 0, 0],
        }));
        const model = yield* save("solids", synthetic(parts), {
          solidParts: new Map([
            ["SOLID", true],
            ["SURFACE", false],
          ]),
        });
        const { bytes } = yield* download(model.relativeUrl);
        expect(drawn(bytes).map(({ part }) => [part.partId, part.mesh, part.isSolid])).toEqual([
          ["SOLID", 0, true],
          ["SURFACE", 0, false],
          ["UNKNOWN", 0, undefined],
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("never borrows a mesh that does not fit", () =>
    Effect.gen(function* () {
      const parts = synthetic([
        { ...plate, id: "A" },
        // Far away, where 32-bit numbers are coarse.
        { ...plate, id: "A_MOVED", position: [3, -2, 1], shuffle: 7 },
        { ...plate, id: "A_TURNED", position: [-1, 0.5, 0], angle: 0.7, shuffle: 8 },
        { ...plate, id: "B_MIRRORED", position: [0, 1, 0], mirrored: true },
        { ...plate, id: "B_TURNED", position: [0, 2, 0], mirrored: true, angle: 2, shuffle: 9 },
        { ...plate, id: "C_THICKER", size: [0.2, 0.08, 0.00601] },
        { ...plate, id: "D_FINER", segments: 25 },
        { ...plate, id: "E_SPLIT", otherDiagonals: true },
      ]);
      const model = yield* save("copies", parts);
      const { bytes } = yield* download(model.relativeUrl);
      expectSameShape(bytes, parts.raw);
      expect(drawn(bytes).map(({ part }) => part.mesh)).toEqual([0, 0, 0, 1, 1, 2, 3, 4]);
      expect(open(bytes).header.meshes.length).toBe(5);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps each copy's own feature ids beside its face ids", () =>
    Effect.gen(function* () {
      const faceFeatureIds = new Map(
        readRecorded(yield* recordedGlb).bodies.flatMap((body) =>
          body.faces.slice(1).map(({ id }) => [id, [OnshapeFeatureId.make(`made-${id}`)]] as const),
        ),
      );
      const bodyQueries = { solids: ["a"], createdBy: { base: ["a"], later: [] } };
      const model = yield* saveRecorded("features", { faceFeatureIds, bodyQueries });
      const { bytes } = yield* download(model.relativeUrl);
      expect(open(bytes).header.bodyQueries).toEqual(bodyQueries);
      for (const { part } of drawn(bytes)) {
        expect(part.faceFeatureIds).toEqual(part.faceIds.map((id) => faceFeatureIds.get(id) ?? []));
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the pre-Send drawing through a delayed save without changing exact-version lookup",
    () =>
      Effect.gen(function* () {
        const models = yield* CadModels.CadModels;
        const threadId = thread("prior");
        const first = yield* saveRecorded("prior");
        const next = { ...base, microversionId: OnshapeMicroversionId.make("e".repeat(24)) };
        const retain = {
          before: base,
          accountId: OnshapeUserId.make("c".repeat(24)),
          source: CadPartStudioRef.make({
            ...next,
            documentId: OnshapeDocumentId.make("d".repeat(24)),
            workspaceId: OnshapeWorkspaceId.make("a".repeat(24)),
          }),
          prefixLength: 2,
        };
        expect((yield* models.shapesOf(threadId, next)).beforeSend).toBeUndefined();
        yield* models.dropSynced({
          threadId,
          base: next,
          isSamePart: true,
          partsWithoutShape: null,
          retain,
        });
        const source = batch("sent");
        const sent = yield* saveRecorded("prior", { source });
        expect(
          yield* models.adoptSynced({
            threadId,
            base: next,
            from: { batchId: source.batchId, modelId: sent.modelId },
          }),
        ).toBe(true);
        const before = (yield* models.shapesOf(threadId, next)).beforeSend;
        expect(before).toMatchObject({ ...retain, path: expect.stringContaining(first.modelId) });
        expect(
          (yield* models.syncedCopies(next)).filter((r) => r.syncedThreadId === threadId),
        ).toEqual([{ syncedThreadId: threadId, modelId: sent.modelId }]);
        yield* models.dropSynced({ threadId, base, isSamePart: true, partsWithoutShape: null });
        expect((yield* models.shapesOf(threadId, next)).beforeSend).toBeUndefined();
      }),
  );
  it.effect("adds face makers to the adopted file only at its current base", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("makers");
      const source = batch("makers");
      const branch = yield* saveRecorded("makers", { source });
      const from = { batchId: source.batchId, modelId: branch.modelId };
      expect(yield* models.adoptSynced({ threadId, base, from })).toBe(true);
      const faceFeatureIds = new Map(
        readRecorded(yield* recordedGlb).bodies.flatMap((body) =>
          body.faces.map(({ id }) => [id, [OnshapeFeatureId.make("maker")]] as const),
        ),
      );
      const later = { ...base, microversionId: OnshapeMicroversionId.make("f".repeat(24)) };
      expect(yield* models.noteFaceMakers({ threadId, base: later, faceFeatureIds })).toBe(false);
      expect((yield* read("makers")).modelId).toBe(branch.modelId);
      const bodyQueries = { solids: ["a"], createdBy: { base: ["a"] } };
      expect(yield* models.noteFaceMakers({ threadId, base, faceFeatureIds, bodyQueries })).toBe(
        true,
      );
      const synced = yield* read("makers");
      expect(synced.modelId).not.toBe(branch.modelId);
      expect((yield* read("makers", source)).modelId).toBe(branch.modelId);
      const { bytes } = yield* download(synced.relativeUrl);
      expect(open(bytes).header.bodyQueries).toEqual(bodyQueries);
      for (const { part } of drawn(bytes)) {
        expect(part.faceFeatureIds).toEqual(part.faceIds.map((id) => faceFeatureIds.get(id)));
      }
    }).pipe(Effect.scoped),
  );

  it.effect("takes files without parts for no model, not for damaged ones", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const asset = { version: "2.0" };
      const files = {
        "an empty scene": glbOf({ asset, scene: 0, scenes: [{ nodes: [] }] }, new Uint8Array(0)),
        "no binary chunk": glbOf({ asset, scene: 0, scenes: [{}] }, null),
        "no scene": glbOf({ asset }, null),
        "a root without bodies": glbOf(
          { asset, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "Part Studio 1" }] },
          null,
        ),
        "a root without a scene": glbOf({ asset, nodes: [{ name: "Part Studio 1" }] }, null),
      };
      // Onshape's edges for no parts are not known, so they must not matter.
      const edgesJson = bytesOf({});
      for (const [name, facesGlb] of Object.entries(files)) {
        const input = {
          threadId: thread("no parts"),
          microversionId,
          facesGlb,
          edgesJson,
          partColors: new Map(),
          solidParts: new Map(),
          faceFeatureIds: new Map(),
        };
        const before = yield* saveRecorded("no parts");
        yield* saveRecorded("no parts", { source: batch("one") });
        expect(yield* models.save({ ...input, source: batch("one") }), name).toBeNull();
        expect(yield* reasonOf(read("no parts", batch("one"))), name).toBe("no-model");
        expect((yield* read("no parts")).modelId, name).toBe(before.modelId);
        expect(yield* models.save({ ...input, source: synced }), name).toBeNull();
        expect(yield* reasonOf(read("no parts")), name).toBe("no-model");
      }
    }),
  );

  it.effect("keeps the old model when a file with parts lost its nodes or its edges", () =>
    Effect.gen(function* () {
      const old = yield* saveRecorded("lost nodes");
      const glb = yield* recordedGlb;
      const jsonEnd = 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
      const json = Buffer.from(glb.subarray(20, jsonEnd)).toString("latin1");
      for (const damaged of [
        json.replace('"nodes" : [ {', '"nodez" : [ {'),
        json.replace(/"nodes" : \[ (?=\d)/, '"nodez" : [ '),
        json.replaceAll('"children"', '"childrem"'),
        json.replaceAll('"mesh" ', '"mess" '),
        json.replace(/"(meshes|accessors|bufferViews)"/g, (key) => key.toUpperCase()),
      ]) {
        expect(damaged).not.toBe(json);
        const facesGlb = Buffer.from(glb);
        facesGlb.write(damaged, 20, "latin1");
        const failure = save("lost nodes", { facesGlb, edgesJson: recordedEdgesJson });
        expect(yield* reasonOf(failure)).toBe("no-model");
        expect((yield* read("lost nodes")).modelId).toBe(old.modelId);
      }
      const lostEdges = save("lost nodes", { facesGlb: glb, edgesJson: new Uint8Array() });
      expect(yield* reasonOf(lostEdges)).toBe("no-model");
      expect((yield* read("lost nodes")).modelId).toBe(old.modelId);
    }),
  );

  it.effect("keeps the old model when a file lost its binary chunk", () =>
    Effect.gen(function* () {
      const old = yield* saveRecorded("cut off");
      const glb = yield* recordedGlb;
      const jsonEnd = 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
      const cut = glb.slice(0, jsonEnd);
      new DataView(cut.buffer).setUint32(8, cut.length, true);
      const failure = save("cut off", { facesGlb: cut, edgesJson: recordedEdgesJson });
      expect(yield* reasonOf(failure)).toBe("no-model");
      expect((yield* read("cut off")).modelId).toBe(old.modelId);
    }),
  );

  it.effect("drops the synced model and leaves the batch's", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      yield* saveRecorded("drop synced");
      const branch = yield* saveRecorded("drop synced", { source: batch("one") });
      yield* models.dropSynced({
        threadId: thread("drop synced"),
        base,
        partsWithoutShape: 0,
        isSamePart: true,
      });
      expect(yield* reasonOf(read("drop synced"))).toBe("no-model");
      expect((yield* read("drop synced", batch("one"))).modelId).toBe(branch.modelId);
      yield* models.dropSynced({
        threadId: thread("never had one"),
        base,
        partsWithoutShape: 0,
        isSamePart: true,
      });
    }),
  );

  it.effect(
    "Y1 Y4 gives a copy no model that is of another tab or version, and no word of it",
    () =>
      Effect.gen(function* () {
        const models = yield* CadModels.CadModels;
        const threadId = thread("another base");
        const matchOf = (of: CadModelBase | null) =>
          models.shapesOf(threadId, of).pipe(Effect.map((shapes) => shapes.synced));
        const others = [
          { ...base, elementId: OnshapeElementId.make("f".repeat(24)) },
          { ...base, microversionId: OnshapeMicroversionId.make("f".repeat(24)) },
          null,
        ];
        const { modelId } = yield* saveRecorded("another base");
        expect((yield* read("another base")).modelId).toBe(modelId);
        expect(yield* matchOf(base)).toBe("same");
        expect((yield* models.shapesOf(threadId, base)).shapeModelId).toBe(modelId);
        for (const other of others) {
          expect(yield* reasonOf(read("another base", syncedOf(other)))).toBe("no-model");
          const shapes = yield* models.shapesOf(threadId, other);
          expect(shapes).toMatchObject({ synced: "other", onshapePath: null });
          expect(shapes.shapeModelId).toBeUndefined();
        }
        // A part that was to be started here, and the copy is still the one before.
        yield* models.dropSynced({ threadId, base: null, partsWithoutShape: 0, isSamePart: true });
        expect(yield* matchOf(null)).toBe("same");
        expect(yield* matchOf(base)).toBe("other");
      }),
  );

  it.effect("Y6 still gives out models from before it was kept what they are of", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { modelId } = yield* saveRecorded("before");
      const folder = path.join(stateDir, "cad-models", "threads");
      const [record] = yield* fs.readDirectory(folder);
      const file = path.join(folder, record!);
      const { syncedBase, ...older } = JSON.parse(yield* fs.readFileString(file));
      expect(syncedBase).toEqual(base);
      yield* fs.writeFileString(file, JSON.stringify(older));
      expect((yield* read("before")).modelId).toBe(modelId);
      // Nothing speaks against it, but a sync has to replace it.
      const models = yield* CadModels.CadModels;
      const noted = yield* models.shapesOf(thread("before"), base);
      expect(noted).toMatchObject({ synced: "not-noted", storedAt: null });
      const later = { ...base, microversionId: OnshapeMicroversionId.make("f".repeat(24)) };
      expect(yield* reasonOf(read("before", syncedOf(later)))).toBe("no-model");
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect(
    "serves a temporary studio picture only while visible, apart from both synced and compared models",
    () =>
      Effect.gen(function* () {
        const models = yield* CadModels.CadModels;
        const fs = yield* FileSystem.FileSystem;
        const name = "studio after Send";
        const threadId = thread(name);
        const modelId = "a".repeat(64);
        const source = { _tag: "local", draftRevision: 4, modelId } as const;
        const modelPath = yield* fs.makeTempFileScoped();
        yield* fs.writeFileString(modelPath, "picture");
        yield* models.dropSynced({ threadId, base, isSamePart: true, partsWithoutShape: null });
        const picture: { modelId: string | null } = { modelId: null };
        yield* models.saveLocal({ threadId, source, base, comparedWith: null, modelPath, picture });
        expect(yield* reasonOf(read(name, source))).toBe("no-model");
        picture.modelId = modelId;
        expect((yield* read(name, source)).byteLength).toBe(7);
        expect(yield* reasonOf(read(name, { ...source, draftRevision: 5 }))).toBe("no-model");
        expect(yield* reasonOf(read(name))).toBe("no-model");
        expect((yield* models.shapesOf(threadId, base)).localRevision).toBeNull();
        const exact = yield* saveRecorded(name);
        expect((yield* read(name)).modelId).toBe(exact.modelId);
        expect((yield* read(name, source)).byteLength).toBe(7);
        // The next worker file arrives before its revision is published. The
        // old visible model must never be readable under that new revision.
        const next = { ...source, draftRevision: 5, modelId: "b".repeat(64) };
        const path = yield* fs.makeTempFileScoped();
        yield* fs.writeFileString(path, "second");
        yield* models.saveLocal({
          threadId,
          source: next,
          base,
          comparedWith: null,
          modelPath: path,
          picture,
        });
        expect(yield* reasonOf(read(name, { ...next, modelId }))).toBe("no-model");
        expect(yield* reasonOf(read(name, next))).toBe("no-model");
        picture.modelId = next.modelId;
        expect((yield* read(name, next)).byteLength).toBe(6);
        picture.modelId = null;
        expect(yield* reasonOf(read(name, next))).toBe("no-model");
        expect((yield* read(name)).modelId).toBe(exact.modelId);
      }),
  );

  // Its own disk, with nothing on it yet.
  it.effect("keeps a local model only with the Onshape model it was compared with", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const fs = yield* FileSystem.FileSystem;
      const threadId = thread("started here");
      const [modelId, otherId] = ["a", "b"].map((digit) => digit.repeat(64)) as [string, string];
      const source = { _tag: "local", draftRevision: 3, modelId } as const;
      const milestoneId = CadMilestoneId.make("kept");
      const milestone = { _tag: "milestone", milestoneId, modelId } as const;
      const saveLocal = Effect.fn("saveLocal")(function* (
        comparedWith: string | null,
        of: Parameters<typeof models.saveLocal>[0]["source"] = source,
      ) {
        const modelPath = yield* fs.makeTempFileScoped();
        yield* fs.writeFileString(modelPath, "shape");
        const input = { threadId, source: of, modelPath, base, comparedWith };
        return yield* models.saveLocal(input);
      });
      expect(yield* saveLocal(null)).toBe(true);
      expect((yield* read("started here", source)).byteLength).toBe(5);
      // X3: the same shape again, after an edit that changes nothing in it.
      expect(yield* saveLocal(null, { ...source, draftRevision: 4 })).toBe(true);
      expect((yield* read("started here", source)).modelId).toBe(modelId);
      expect(yield* saveLocal(null)).toBe(true);
      // A milestone's has a place of its own.
      expect(yield* reasonOf(read("started here", milestone))).toBe("no-model");
      expect(yield* saveLocal(null, milestone)).toBe(true);
      expect((yield* read("started here", milestone)).source).toEqual(milestone);
      expect((yield* models.shapesOf(threadId, base)).milestoneId).toBe(milestone.milestoneId);
      // X1: built again, it came out differently, and nobody gets one for the other.
      const again = { ...milestone, modelId: otherId };
      expect(yield* reasonOf(read("started here", again))).toBe("no-model");
      expect(yield* saveLocal(null, again)).toBe(true);
      expect((yield* read("started here", again)).modelId).toBe(otherId);
      expect(yield* reasonOf(read("started here", milestone))).toBe("no-model");
      expect(yield* saveLocal(null, milestone)).toBe(true);
      yield* models.dropLocal(threadId, { _tag: "local" });
      expect(yield* reasonOf(read("started here", source))).toBe("no-model");
      expect((yield* read("started here", milestone)).byteLength).toBe(5);
      expect(yield* saveLocal(null)).toBe(true);

      yield* saveRecorded("started here");
      expect(yield* reasonOf(read("started here", milestone))).toBe("no-model");
      expect(yield* reasonOf(read("started here", source))).toBe("no-model");
      expect(yield* saveLocal(null)).toBe(false);
      expect(yield* reasonOf(read("started here", source))).toBe("no-model");

      expect(yield* saveLocal((yield* models.shapesOf(threadId, base)).onshapePath)).toBe(true);
      expect((yield* models.shapesOf(threadId, base)).localRevision).toBe(3);
      yield* models.dropSynced({ threadId, base, partsWithoutShape: 0, isSamePart: true });
      expect(yield* reasonOf(read("started here", source))).toBe("no-model");
      expect(yield* models.shapesOf(threadId, base)).toEqual({
        onshapePath: null,
        synced: "same",
        storedAt: expect.any(String),
        partsWithoutShape: 0,
        localRevision: null,
        milestoneId: null,
      });
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  const saveKept = Effect.fn("test.saveKept")(function* (at: number, bytes = 5, stays = true) {
    const models = yield* CadModels.CadModels;
    const fs = yield* FileSystem.FileSystem;
    const threadId = thread("looks back");
    const modelId = at.toString(16).padStart(64, "0");
    const milestoneId = CadMilestoneId.make(`kept-${at}`);
    const modelPath = yield* fs.makeTempFileScoped();
    yield* fs.truncate(modelPath, bytes);
    const source = { _tag: "milestone", milestoneId, modelId } as const;
    const keep = { madeOf: `parts of ${at}`, result: { at } };
    const { onshapePath } = yield* models.shapesOf(threadId, base);
    const input = { threadId, source, modelPath, base, comparedWith: onshapePath };
    expect(yield* models.saveLocal({ ...input, ...(stays && { keep }) })).toBe(true);
    return {
      source,
      again: (madeOf: string | null = keep.madeOf) =>
        models.keptMilestone(threadId, milestoneId, madeOf),
      filePath: `${(yield* ServerConfig.ServerConfig).stateDir}/cad-models/${modelId}.cadm`,
    };
  });

  it.effect("K2 K7 keeps milestones' shapes beside each other, and a sync to look at only", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("looks back");
      yield* saveRecorded("looks back");
      const [first, second, third] = [yield* saveKept(1), yield* saveKept(2), yield* saveKept(3)];
      const lookedAt = Effect.map(models.shapesOf(threadId, base), (shapes) => shapes.milestoneId);
      for (const { source } of [first, second, third])
        expect((yield* read("looks back", source)).source).toEqual(source);
      expect(yield* first.again("other parts")).toBeNull();
      expect(yield* lookedAt).toBe(third.source.milestoneId);
      expect(yield* first.again()).toEqual({ modelId: first.source.modelId, result: { at: 1 } });
      expect(yield* lookedAt).toBe(first.source.milestoneId);

      yield* models.dropLocal(threadId, second.source);
      expect(yield* second.again()).toBeNull();
      expect(yield* lookedAt).toBeNull();
      expect(yield* first.again()).not.toBeNull();
      expect(yield* third.again()).not.toBeNull();

      // Nobody looks at any of them now, and one of the new base that is made of other parts is built.
      const ids = [first, third].map(({ source }) => source.milestoneId);
      yield* saveRecorded("looks back", { isSamePart: true });
      expect(yield* lookedAt).toBeNull();
      expect(yield* first.again("parts of the new base")).toBeNull();
      expect(new Set(yield* models.keptMilestones(threadId))).toEqual(new Set(ids));
      expect(yield* first.again(null)).toEqual({
        modelId: first.source.modelId,
        result: { at: 1 },
      });
      expect((yield* read("looks back", first.source)).source).toEqual(first.source);
      yield* models.dropSynced({ threadId, base, partsWithoutShape: 0, isSamePart: true });
      expect(yield* third.again(null)).not.toBeNull();

      // Those of another part go, also when it is a copy whose tab has the same id.
      yield* models.dropSynced({ threadId, base, partsWithoutShape: 0, isSamePart: false });
      expect(yield* models.keptMilestones(threadId)).toEqual(new Set());
      expect(yield* first.again(null)).toBeNull();
      expect(yield* reasonOf(read("looks back", third.source))).toBe("no-model");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  const saveDraft = Effect.fn("test.saveDraft")(function* (at: number, says: boolean, bytes = 5) {
    const models = yield* CadModels.CadModels;
    const fs = yield* FileSystem.FileSystem;
    const threadId = thread("looks back");
    const modelId = (1000 + at).toString(16).padStart(64, "0");
    const modelPath = yield* fs.makeTempFileScoped();
    yield* fs.truncate(modelPath, bytes);
    const { onshapePath } = yield* models.shapesOf(threadId, base);
    const source = { _tag: "local", draftRevision: at, modelId } as const;
    const keep = { madeOf: "", result: { draft: at } };
    const input = { threadId, source, modelPath, base, comparedWith: onshapePath };
    expect(yield* models.saveLocal({ ...input, ...(says && { keep }) })).toBe(true);
    return modelId;
  });
  const note = Effect.fn("test.note")(function* (
    name: string,
    draftRevision: number,
    unchangedOf: typeof base | null = null,
  ) {
    const models = yield* CadModels.CadModels;
    const [threadId, milestoneId] = [thread("looks back"), CadMilestoneId.make(name)];
    const describe = (modelId: string) => ({ onshape: modelId });
    const unchanged = unchangedOf && { base: unchangedOf, describe };
    yield* models.noteDraftShape({ threadId, milestoneId, draftRevision, unchanged });
  });
  const noted = Effect.fn("test.noted")(function* (name: string) {
    const models = yield* CadModels.CadModels;
    return yield* models.keptMilestone(thread("looks back"), CadMilestoneId.make(name), null);
  });

  it.effect("N2 N3 N7 N8 notes the draft's shape before it has another", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("looks back");
      yield* note("no record", 1);
      const modelId = yield* saveDraft(3, true);
      yield* note("already on", 4);
      expect(yield* noted("already on")).toBeNull();
      yield* note("noted", 3);
      yield* saveDraft(4, false);
      // Older Weavers kept no word of what is left out, and it cannot be told from the shape.
      yield* note("nothing said of it", 4);
      expect(yield* noted("nothing said of it")).toBeNull();
      // It says of itself what it is made of only for a version from before a sync.
      const milestoneId = CadMilestoneId.make("noted");
      expect(yield* models.keptMilestone(threadId, milestoneId, "parts of now")).toBeNull();
      yield* saveRecorded("looks back", { isSamePart: true });
      expect(yield* noted("noted")).toEqual({ modelId, result: { draft: 3 } });
      const source = { _tag: "milestone", milestoneId, modelId } as const;
      expect((yield* read("looks back", source)).byteLength).toBe(5);
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("N8 a noted shape outlasts looks at a version that is built badly or not at all", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("looks back");
      const { modelId } = yield* saveRecorded("looks back");
      yield* note("kept-1", 1, base);
      // Cut short, so it is shown and does not stay.
      const cutShort = yield* saveKept(1, 5, false);
      expect((yield* read("looks back", cutShort.source)).byteLength).toBe(5);
      expect([...(yield* models.keptMilestones(threadId))]).toEqual(["kept-1"]);
      const milestoneId = CadMilestoneId.make("kept-1");
      yield* models.dropLocal(threadId, { _tag: "milestone", milestoneId });
      expect((yield* models.shapesOf(threadId, base)).milestoneId).toBeNull();
      yield* models.dropSynced({ threadId, base, partsWithoutShape: 0, isSamePart: true });
      expect(yield* noted("kept-1")).toEqual({ modelId, result: { onshape: modelId } });
      // One that was built well takes its place.
      const better = yield* saveKept(1);
      expect(yield* better.again()).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("N4 notes Onshape's shape only of what an unchanged draft is of", () =>
    Effect.gen(function* () {
      const { modelId } = yield* saveRecorded("looks back");
      const elsewhere = { ...base, elementId: OnshapeElementId.make("e".repeat(24)) };
      yield* note("changed", 1);
      expect(yield* noted("changed")).toBeNull();
      yield* note("another base", 1, elsewhere);
      expect(yield* noted("another base")).toBeNull();
      yield* note("unchanged", 1, base);
      yield* (yield* CadModels.CadModels).dropSynced({
        threadId: thread("looks back"),
        base: { ...base, microversionId: OnshapeMicroversionId.make("f".repeat(24)) },
        partsWithoutShape: 0,
        isSamePart: true,
      });
      expect(yield* noted("unchanged")).toEqual({ modelId, result: { onshape: modelId } });
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("N5 N6 a noted shape stays within the limits, and off the screen", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const megabytes = 1024 ** 2;
      const seen = yield* saveKept(1);
      yield* saveDraft(1, true);
      yield* note("small", 1);
      expect((yield* models.shapesOf(thread("looks back"), base)).milestoneId).toBe("kept-1");
      expect(yield* seen.again()).toEqual({ modelId: seen.source.modelId, result: { at: 1 } });
      yield* saveDraft(2, true, 101 * megabytes);
      yield* note("too large", 2);
      expect(yield* noted("too large")).toBeNull();
      expect(yield* seen.again()).not.toBeNull();
      yield* saveDraft(3, true, 60 * megabytes);
      yield* note("older", 3);
      yield* saveDraft(4, true, 50 * megabytes);
      yield* note("newer", 4);
      expect([...(yield* models.keptMilestones(thread("looks back")))]).toEqual(["newer"]);
      // Whoever still looks at the one that lost its place goes on seeing it.
      expect((yield* read("looks back", seen.source)).source).toEqual(seen.source);
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("K6 keeps the 20 shapes that were used last", () =>
    Effect.gen(function* () {
      const [first, second] = [yield* saveKept(1), yield* saveKept(2)];
      for (let at = 3; at <= 20; at++) yield* saveKept(at);
      expect(yield* first.again()).not.toBeNull();
      const last = yield* saveKept(21);
      expect(yield* second.again()).toBeNull();
      expect(yield* first.again()).not.toBeNull();
      expect(yield* last.again()).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("K6 keeps 100 MB of them, and always the one that is looked at", () =>
    Effect.gen(function* () {
      const megabytes = 1024 ** 2;
      const [first, second] = [yield* saveKept(1, 60 * megabytes), yield* saveKept(2)];
      const third = yield* saveKept(3, 50 * megabytes);
      expect(yield* first.again()).toBeNull();
      expect(yield* second.again()).not.toBeNull();
      expect(yield* third.again()).not.toBeNull();
      const large = yield* saveKept(4, 101 * megabytes);
      expect(yield* third.again()).toBeNull();
      expect((yield* read("looks back", large.source)).byteLength).toBe(101 * megabytes);
      expect(yield* large.again()).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("K6 a sync leaves none that is too large to stay", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const large = yield* saveKept(1, 101 * 1024 ** 2);
      yield* models.dropSynced({
        threadId: thread("looks back"),
        base,
        partsWithoutShape: 0,
        isSamePart: true,
      });
      expect(yield* large.again(null)).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("tells when a shape comes or goes, also one that makes room for another thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const models = yield* CadModels.CadModels;
      const threadId = thread("looks back");
      const heard: Array<ThreadId> = [];
      yield* Stream.runForEach(models.keptChanges, (one) =>
        Effect.sync(() => void heard.push(one)),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      const since = Effect.andThen(
        Effect.yieldNow,
        Effect.sync(() => heard.splice(0)),
      );
      const first = yield* saveKept(1);
      const second = yield* saveKept(2);
      expect(yield* since).toEqual([threadId, threadId]);
      // Looked at again, it is there as before.
      yield* first.again();
      expect(yield* since).toEqual([]);
      yield* fs.truncate(second.filePath, 2 * 1024 ** 3);
      yield* saveShape("robot", "RAIL");
      expect(yield* since).toEqual([threadId]);
      expect(yield* models.keptMilestones(threadId)).toEqual(new Set([first.source.milestoneId]));
      // One that somebody else deleted.
      yield* fs.remove(first.filePath);
      expect(yield* models.keptMilestones(threadId)).toEqual(new Set());
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("K6 counts them also when the one that is looked at does not stay", () =>
    Effect.gen(function* () {
      const large = yield* saveKept(1, 101 * 1024 ** 2);
      const cutShort = yield* saveKept(2, 5, false);
      expect((yield* read("looks back", cutShort.source)).byteLength).toBe(5);
      expect(yield* large.again()).toBeNull();
      expect(yield* cutShort.again()).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect(
    "K6 K9 one too large to stay goes once nobody looks at it, also without another shape",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const models = yield* CadModels.CadModels;
        const threadId = thread("looks back");
        const large = yield* saveKept(1, 101 * 1024 ** 2);
        yield* models.dropLocal(threadId, {
          _tag: "milestone",
          milestoneId: CadMilestoneId.make("without a shape"),
        });
        expect(yield* large.again()).toBeNull();
        expect((yield* models.shapesOf(threadId, base)).milestoneId).toBeNull();

        // One that left the list is still being downloaded.
        const next = yield* saveKept(2, 60 * 1024 ** 2);
        yield* read("looks back", next.source);
        yield* saveKept(3, 60 * 1024 ** 2);
        yield* fs.truncate(large.filePath, 2 * 1024 ** 3);
        yield* saveShape("robot", "RAIL");
        expect(yield* next.again()).toBeNull();
        expect(yield* fs.exists(next.filePath)).toBe(true);
        expect(yield* fs.exists(large.filePath)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("K9 only shapes that nobody looks at make room when the disk needs it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const first = yield* saveKept(1);
      yield* fs.truncate(first.filePath, 2 * 1024 ** 3);
      // Too much by now, but it is the one that is looked at.
      yield* saveShape("robot", "RAIL");
      expect(yield* fs.exists(first.filePath)).toBe(true);
      // Another window was told a moment ago where to download it.
      yield* read("looks back", first.source);
      const second = yield* saveKept(2);
      yield* TestClock.adjust("9 minutes");
      yield* saveShape("robot", "SPRING");
      expect(yield* fs.exists(first.filePath)).toBe(true);
      yield* TestClock.adjust("2 minutes");
      yield* saveShape("robot", "MOTOR");
      expect(yield* fs.exists(first.filePath)).toBe(false);
      // Not a broken disk, so the panel has it built again.
      expect(yield* reasonOf(read("looks back", first.source))).toBe("no-model");
      expect(yield* first.again()).toBeNull();
      expect(yield* second.again()).not.toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("keeps a batch's model beside the synced one until that batch is dropped", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("batches");
      const main = yield* saveRecorded("batches");
      const changed = synthetic([plate]);
      const branch = yield* save("batches", changed, { source: batch("one") });
      expect(branch.modelId).not.toBe(main.modelId);
      expect((yield* read("batches")).modelId).toBe(main.modelId);
      expect(yield* read("batches", batch("one"))).toMatchObject({
        modelId: branch.modelId,
        source: batch("one"),
      });
      expect(yield* reasonOf(read("batches", batch("two")))).toBe("no-model");

      const preview = yield* saveRecorded("batches", { source: batch("two"), preview: true });
      expect((yield* read("batches", batch("two"))).modelId).toBe(preview.modelId);
      expect((yield* read("batches", batch("one"))).modelId).toBe(branch.modelId);
      yield* models.dropBatch({ threadId, batchId: CadBatchId.make("two") });
      expect(yield* reasonOf(read("batches", batch("two")))).toBe("no-model");
      expect((yield* read("batches", batch("one"))).modelId).toBe(branch.modelId);
      yield* models.dropBatch({ threadId, batchId: CadBatchId.make("one") });
      expect(yield* reasonOf(read("batches", batch("one")))).toBe("no-model");
      expect((yield* read("batches")).modelId).toBe(main.modelId);
    }),
  );

  it.effect("retains the exact preview taken over by a Send when a later preview arrives", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("preview");
      const first = yield* save("preview", synthetic([plate]), {
        source: batch("one"),
        preview: true,
      });
      const take = { threadId, batchId: CadBatchId.make("one"), modelId: first.modelId };
      expect(yield* models.keepPreview({ ...take, modelId: "other" })).toBe(false);
      expect(yield* models.keepPreview(take)).toBe(true);
      // A sibling in the same Send must not replace the selected tab, even when a
      // newer draft makes the preview slot unavailable as a fallback.
      const sibling = yield* saveRecorded("preview", {
        source: batch("one"),
        comparisonOnly: true,
      });
      expect(sibling.modelId).not.toBe(first.modelId);
      expect((yield* read("preview", batch("one"))).modelId).toBe(first.modelId);
      const second = yield* saveRecorded("preview", { source: batch("two"), preview: true });
      expect((yield* read("preview", batch("one"))).modelId).toBe(first.modelId);
      expect((yield* read("preview", batch("two"))).modelId).toBe(second.modelId);
      const merged = { ...base, microversionId: OnshapeMicroversionId.make("a".repeat(24)) };
      expect(
        yield* models.adoptSynced({
          threadId,
          base: merged,
          from: { ...take, modelId: second.modelId },
        }),
      ).toBe(false);
      expect(
        yield* models.adoptSynced({
          threadId,
          base: merged,
          from: { ...take, batchId: CadBatchId.make("two") },
        }),
      ).toBe(false);
      expect(yield* models.adoptSynced({ threadId, base: merged, from: take })).toBe(true);
      yield* models.dropBatch(take);
      expect(yield* read("preview", syncedOf(merged))).toMatchObject({
        modelId: first.modelId,
        microversionId: merged.microversionId,
      });
      expect(yield* models.adoptSynced({ threadId, base, from: { before: base } })).toBe(false);
      expect(yield* models.adoptSynced({ threadId, base, from: { before: merged } })).toBe(true);
      expect((yield* read("preview")).modelId).toBe(first.modelId);
      expect((yield* read("preview", batch("two"))).modelId).toBe(second.modelId);
    }),
  );

  it.effect("gives a batch's model the names and colors that its parts got later", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const threadId = thread("named");
      const batchId = CadBatchId.make("one");
      const before = yield* save("named", synthetic([plate]), { source: batch("one") });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const headerOf = (modelId: string) => readModelHeader(cadModelPath(path, stateDir, modelId));
      const { parts, ...others } = yield* headerOf(before.modelId);
      const [part] = parts;
      const looks = new Map([[part!.partId, { name: "Side plate", color: [1, 2, 3] as const }]]);
      const modelId = yield* models.lookBatch({ threadId, batchId, looks });
      expect((yield* read("named", batch("one"))).modelId).toBe(modelId);
      expect(yield* headerOf(modelId!)).toEqual({
        ...others,
        parts: [{ ...part, name: "Side plate", color: [1, 2, 3, part!.color[3]] }],
      });
      const other = CadBatchId.make("two");
      expect(yield* models.lookBatch({ threadId, batchId: other, looks })).toBeNull();
    }),
  );

  it.effect("does not bring a batch's model back when the batch is dropped during its build", () =>
    Effect.gen(function* () {
      const models = yield* CadModels.CadModels;
      const batchId = CadBatchId.make("discarded");
      const answers = { facesGlb: yield* recordedGlb, edgesJson: recordedEdgesJson };
      const saving = yield* save("dropped", answers, { source: batch("discarded") }).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* models.dropBatch({ threadId: thread("dropped"), batchId });
      expect(yield* Fiber.join(saving)).toMatchObject({ reason: "no-model" });
      expect(yield* reasonOf(read("dropped", batch("discarded")))).toBe("no-model");
      // The same batch may be applied again.
      yield* saveRecorded("dropped", { source: batch("discarded") });
      yield* read("dropped", batch("discarded"));
    }),
  );

  it.effect("keeps the old model when a response cannot be read", () =>
    Effect.gen(function* () {
      const good = yield* saveRecorded("damaged");
      const glb = yield* recordedGlb;
      /** The recorded glTF with one piece of its JSON replaced by another of the same length. */
      const edited = (from: string, to: string) => {
        const bytes = Buffer.from(glb);
        const at = bytes.indexOf(from);
        expect(at).toBeGreaterThan(0);
        bytes.write(to.padEnd(from.length), at);
        return bytes;
      };
      for (const [facesGlb, edgesJson] of [
        [new Uint8Array(), recordedEdgesJson],
        [bytesOf("<html>".repeat(20)), recordedEdgesJson],
        [glb.subarray(0, -100), recordedEdgesJson],
        [edited('"JLC"', "null "), recordedEdgesJson],
        [edited('"VEC3"', '"VEC2"'), recordedEdgesJson],
        [edited('"byteLength" : 600', '"byteLength" : 1'), recordedEdgesJson],
        [edited('"mesh" : 0', '"scale":1'), recordedEdgesJson],
        [edited('"byteOffset" : 0', '"sparse" : {}'), recordedEdgesJson],
        [glb, recordedEdgesJson.subarray(0, -100)],
        [glb, bytesOf({ ...recordedEdges, errorEnum: "REGEN_ERROR" })],
      ] as const) {
        const failed = save("damaged", { facesGlb, edgesJson });
        expect(yield* reasonOf(failed)).toBe("no-model");
      }
      expect((yield* read("damaged")).modelId).toBe(good.modelId);
    }),
  );

  it.effect("only serves a signed address, and serves the range asked for", () =>
    Effect.gen(function* () {
      const model = yield* saveRecorded("ranges");
      const { bytes } = yield* download(model.relativeUrl);
      const part = yield* download(model.relativeUrl, { headers: { range: "bytes=100-299" } });
      expect(part.response.status).toBe(206);
      expect(new Uint8Array(part.bytes)).toEqual(new Uint8Array(bytes, 100, 200));
      const forged = model.relativeUrl.replace(/\.[\w-]+\//, ".AAAA/");
      expect((yield* download(forged)).response.status).toBe(404);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps used files and drops the rest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const model = (id: string) => synthetic([{ ...plate, id }]);
      const files = fs
        .readDirectory(`${stateDir}/cad-models`)
        .pipe(Effect.map((names) => names.filter((name) => name.endsWith(".cadm"))));

      const shared = yield* save("keeper", model("SHARED"));
      // The disk stamps files with the real time, so the test clock starts there.
      const { mtime } = yield* fs.stat(`${stateDir}/cad-models/${shared.modelId}.cadm`);
      yield* TestClock.setTime(Option.getOrThrow(mtime).getTime());
      expect((yield* save("other", model("SHARED"))).modelId).toBe(shared.modelId);
      const replaced = yield* save("replaced", model("OLD"));
      yield* save("replaced", model("NEW"));
      const deleted = yield* save("deleted", model("DELETED"));
      // Every save cleans up. A client may still be downloading what a sync just replaced.
      expect(yield* files).toContain(`${replaced.modelId}.cadm`);

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, payload_json, deleted_at)
        VALUES ('deleted', 'p', 't', 'x', 'x', 'x', '2026', '2026', '{}', '2026'),
               ('other', 'p', 't', 'x', 'x', 'x', '2026', '2026', '{}', '2026')
      `;
      const abandoned = `${stateDir}/cad-models/build-crashed`;
      yield* fs.makeDirectory(abandoned);
      yield* fs.writeFileString(`${abandoned}/model.cadm`, "half a model");
      const now = yield* Clock.currentTimeMillis;
      const twoDaysAgo = now / 1000 - 2 * 24 * 60 * 60;
      const pathOf = ({ modelId }: { readonly modelId: string }) =>
        `${stateDir}/cad-models/${modelId}.cadm`;
      for (const file of [abandoned, pathOf(replaced), pathOf(deleted), pathOf(shared)]) {
        yield* fs.utimes(file, twoDaysAgo, twoDaysAgo);
      }
      yield* save("another", model("ANOTHER"));
      // A deleted thread's model starts its day only now.
      expect(yield* files).toContain(`${deleted.modelId}.cadm`);
      yield* fs.utimes(pathOf(deleted), twoDaysAgo, twoDaysAgo);
      yield* save("another", model("YET_ANOTHER"));
      expect(yield* fs.exists(abandoned)).toBe(false);
      const left = yield* files;
      expect(left).toContain(`${shared.modelId}.cadm`);
      expect(left).not.toContain(`${replaced.modelId}.cadm`);
      expect(left).not.toContain(`${deleted.modelId}.cadm`);
      expect((yield* read("keeper")).modelId).toBe(shared.modelId);
      expect(yield* reasonOf(read("deleted"))).toBe("no-model");
    }),
  );

  // Shapes and assemblies. The failures (S1 to S6) are in the lane's list for keeping them.
  const saveShape = Effect.fn("test.saveShape")(function* (name: string, id: string) {
    const shapes = yield* CadModels.CadShapes;
    const modelId = yield* shapes.saveShape({
      threadId: thread(name),
      ...synthetic([{ ...plate, id }]),
      partColors: new Map(),
      solidParts: new Map(),
    });
    if (modelId === null) return yield* new CadRequestError({ reason: "no-model" });
    return modelId;
  });
  const pieceOf = (name: string, source: number, partId: string, x: number) =>
    ({
      path: [name],
      name,
      kind: "part",
      state: "shown",
      isHidden: false,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1],
      shape: { source, partId },
    }) as const;
  const whenSaved = () => Effect.void;
  const modelFiles = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const names = yield* fs.readDirectory(`${stateDir}/cad-models`);
    return names.flatMap((name) => (name.endsWith(".cadm") ? name.slice(0, -5) : []));
  });
  /** Makes every model file look two days old, which is past what an unused one is kept for. */
  const age = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const then = (yield* Clock.currentTimeMillis) / 1000 - 2 * 24 * 60 * 60;
    for (const name of yield* modelFiles)
      yield* fs.utimes(`${stateDir}/cad-models/${name}.cadm`, then, then);
  });

  it.effect(
    "L17 keeps a shape for good that the user has loaded, whatever the assembly needs",
    () =>
      Effect.gen(function* () {
        const shapes = yield* CadModels.CadShapes;
        const threadId = thread("buyer");
        yield* TestClock.setTime(yield* realNow);
        const [rail, spring, other] = [
          yield* saveShape("buyer", "RAIL"),
          yield* saveShape("buyer", "SPRING"),
          yield* saveShape("buyer", "OTHER"),
        ];
        expect(yield* shapes.pinShape({ threadId, modelId: spring })).toBe(true);
        // A sync without it, and after that no assembly at all.
        yield* shapes.saveAssembly({
          whenSaved,
          threadId,
          movable: [],
          isWhole: true,
          pieces: [pieceOf("Left", 0, "RAIL", 0)],
          shapes: [rail],
        });
        yield* age;
        yield* save("someone", synthetic([{ ...plate, id: "BEFORE" }]));
        expect(yield* modelFiles).toContain(spring);
        expect(yield* modelFiles).not.toContain(other);
        yield* shapes.dropAssembly({ threadId });
        yield* age;
        yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
        expect(yield* modelFiles).toContain(spring);
        expect(yield* modelFiles).not.toContain(rail);
        expect(yield* shapes.pinShape({ threadId, modelId: rail })).toBe(false);
      }),
  );

  it.effect("S1 S3 S6 puts an assembly together while its shapes arrive", () =>
    Effect.gen(function* () {
      const shapes = yield* CadModels.CadShapes;
      const threadId = thread("robot");
      yield* TestClock.setTime(yield* realNow);
      const pieces = [
        pieceOf("Left", 0, "RAIL", 0),
        pieceOf("Right", 0, "RAIL", 1),
        pieceOf("Motor", 1, "MOTOR", 2),
        pieceOf("Ghost", 0, "GONE", 3),
      ];
      expect(yield* reasonOf(shapes.readAssembly({ threadId }))).toBe("no-model");
      const rail = yield* saveShape("robot", "RAIL");
      expect(yield* saveShape("other robot", "RAIL")).toBe(rail);
      // Here already, and whoever asked for it has not come to say so.
      const motor = yield* saveShape("robot", "MOTOR");

      const early = yield* shapes.saveAssembly({
        whenSaved,
        threadId,
        movable: [],
        isWhole: false,
        pieces,
        shapes: [rail, null],
      });
      expect(early.missing).toEqual(["Ghost"]);
      const first = yield* shapes.readAssembly({ threadId });
      expect(first).toMatchObject({ modelId: early.modelId, source: { _tag: "assembly" } });
      const names = (file: ArrayBuffer) => open(file).header.parts.map(({ partId }) => partId);
      expect(names((yield* download(first.relativeUrl)).bytes)).toEqual(["Left", "Right"]);

      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "BEFORE" }]));
      expect(yield* modelFiles).toContain(motor);
      const whole = yield* shapes.saveAssembly({
        whenSaved,
        threadId,
        movable: [],
        isWhole: true,
        pieces,
        shapes: [rail, motor],
      });
      const second = yield* shapes.readAssembly({ threadId });
      const { bytes } = yield* download(second.relativeUrl);
      expect(names(bytes)).toEqual(["Left", "Right", "Motor"]);
      expect(open(bytes).header.meshes).toHaveLength(2);
      // The smaller one can still be on its way to a client, and goes once it is old.
      expect(yield* modelFiles).toContain(early.modelId);
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
      const left = yield* modelFiles;
      expect(left).not.toContain(early.modelId);
      for (const modelId of [whole.modelId, rail, motor]) expect(left).toContain(modelId);

      const nothing = yield* shapes.saveAssembly({
        whenSaved,
        threadId,
        movable: [],
        isWhole: true,
        pieces: [],
        shapes: [],
      });
      expect(nothing).toEqual({ modelId: null, missing: [], own: {} });
      expect(yield* reasonOf(shapes.readAssembly({ threadId }))).toBe("no-model");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("S2 S4 S5 keeps shapes while a chat needs them, and leaves its own part alone", () =>
    Effect.gen(function* () {
      const shapes = yield* CadModels.CadShapes;
      const threadId = thread("both");
      yield* TestClock.setTime(yield* realNow);
      const own = yield* save("both", synthetic([{ ...plate, id: "OWN" }]));
      // Nothing is put together yet, and the next shape can take a while.
      const rail = yield* saveShape("both", "RAIL");
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
      expect(yield* modelFiles).toContain(rail);
      expect((yield* read("both")).modelId).toBe(own.modelId);

      expect(yield* shapes.keepShape({ threadId: thread("later"), modelId: rail })).toBe(true);
      yield* shapes.dropAssembly({ threadId });
      expect((yield* read("both")).modelId).toBe(own.modelId);
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "LAST" }]));
      // The other chat still needs it.
      expect(yield* modelFiles).toContain(rail);
      yield* shapes.dropAssembly({ threadId: thread("later") });
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
      expect(yield* modelFiles).not.toContain(rail);
      expect(yield* shapes.keepShape({ threadId, modelId: rail })).toBe(false);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("S9 a slow save keeps the shapes that were asked for since", () =>
    Effect.gen(function* () {
      const held = yield* holdSaves("robot.json");
      yield* Effect.gen(function* () {
        const shapes = yield* CadModels.CadShapes;
        const threadId = thread("robot");
        yield* TestClock.setTime(yield* realNow);
        const pieces = [pieceOf("Rail", 0, "RAIL", 0), pieceOf("Motor", 1, "MOTOR", 2)];
        const rail = yield* saveShape("robot", "RAIL");
        const motor = yield* saveShape("someone", "MOTOR");
        const slow = yield* shapes
          .saveAssembly({
            whenSaved,
            threadId,
            movable: [],
            isWhole: false,
            pieces,
            shapes: [rail, null],
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* held.reached();
        expect(yield* shapes.keepShape({ threadId, modelId: motor })).toBe(true);
        yield* shapes.dropAssembly({ threadId: thread("someone") });
        yield* held.release();
        const early = yield* Fiber.join(slow);
        expect((yield* shapes.readAssembly({ threadId })).modelId).toBe(early.modelId);
        yield* age;
        yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
        expect(yield* modelFiles).toContain(motor);

        // Nor does it stay for ever once a whole robot is saved that does without it.
        yield* shapes.saveAssembly({
          whenSaved,
          threadId,
          movable: [],
          isWhole: true,
          pieces: pieces.slice(0, 1),
          shapes: [rail],
        });
        yield* age;
        yield* save("someone", synthetic([{ ...plate, id: "LAST" }]));
        expect(yield* modelFiles).not.toContain(motor);
      }).pipe(Effect.provide(held.layer));
    }),
  );

  it.effect("S7 an older robot does not replace a newer one", () =>
    Effect.gen(function* () {
      const held = yield* holdSaves("robot.json");
      yield* Effect.gen(function* () {
        const shapes = yield* CadModels.CadShapes;
        const threadId = thread("robot");
        const pieces = [pieceOf("Rail", 0, "RAIL", 0), pieceOf("Motor", 1, "MOTOR", 2)];
        const rail = yield* saveShape("robot", "RAIL");
        const motor = yield* saveShape("robot", "MOTOR");
        const slow = yield* shapes
          .saveAssembly({
            whenSaved,
            threadId,
            movable: [],
            isWhole: false,
            pieces,
            shapes: [rail, null],
          })
          .pipe(reasonOf, Effect.forkChild({ startImmediately: true }));
        yield* held.reached();
        const whole = yield* shapes.saveAssembly({
          whenSaved,
          threadId,
          movable: [],
          isWhole: true,
          pieces,
          shapes: [rail, motor],
        });
        yield* held.release();
        expect(yield* Fiber.join(slow)).toBe("no-model");
        expect((yield* shapes.readAssembly({ threadId })).modelId).toBe(whole.modelId);
      }).pipe(Effect.provide(held.layer));
    }),
  );

  it.effect.each(["robot.json", "faces.glb"])("S8 %s: a dropped assembly stays dropped", (name) =>
    Effect.gen(function* () {
      const held = yield* holdSaves(name);
      yield* Effect.gen(function* () {
        const shapes = yield* CadModels.CadShapes;
        const threadId = thread("robot");
        yield* TestClock.setTime(yield* realNow);
        const pieces = [pieceOf("Rail", 0, "RAIL", 0)];
        const saveBoth = saveShape("robot", "RAIL").pipe(
          Effect.flatMap((rail) =>
            shapes.saveAssembly({
              whenSaved,
              threadId,
              movable: [],
              isWhole: true,
              pieces,
              shapes: [rail],
            }),
          ),
        );
        const slow = yield* saveBoth.pipe(reasonOf, Effect.forkChild({ startImmediately: true }));
        yield* held.reached();
        yield* shapes.dropAssembly({ threadId });
        yield* held.release();
        expect(yield* Fiber.join(slow)).toBe("no-model");
        expect(yield* reasonOf(shapes.readAssembly({ threadId }))).toBe("no-model");
        yield* age;
        const last = yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
        expect(yield* modelFiles).toEqual([last.modelId]);

        // The chat can open one again.
        const rail = yield* saveShape("robot", "RAIL");
        yield* shapes.saveAssembly({
          whenSaved,
          threadId,
          movable: [],
          isWhole: true,
          pieces,
          shapes: [rail],
        });
        yield* shapes.readAssembly({ threadId });
      }).pipe(Effect.provide(held.layer));
    }),
  );

  it.effect("a temporary size picture belongs only to its open chat and never replaces Main", () =>
    Effect.gen(function* () {
      const shapes = yield* CadModels.CadShapes;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* TestClock.setTime(yield* realNow);
      const threadId = thread("robot");
      const rail = yield* saveShape("robot", "RAIL");
      const path = cadModelPath(yield* Path.Path, stateDir, rail);
      const saveRobot = {
        whenSaved,
        threadId,
        movable: [],
        isWhole: true,
        pieces: [pieceOf("Rail", 0, "RAIL", 0)],
        shapes: [rail],
      };
      const main = yield* shapes.saveAssembly(saveRobot);
      const visible: { modelId: string | null } = { modelId: null };
      const { modelId } = yield* shapes.saveAssembly({
        ...saveRobot,
        pieces: [pieceOf("Rail", 0, "RAIL", 3)],
        picture: { path, visible },
      });
      if (!modelId || modelId === main.modelId) throw new Error("Expected a different robot");
      const readPicture = shapes.readAssembly({ threadId, draftModelId: modelId });
      expect(yield* reasonOf(readPicture)).toBe("no-model");
      visible.modelId = modelId;
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
      expect((yield* readPicture).modelId).toBe(modelId);
      expect((yield* shapes.readAssembly({ threadId })).modelId).toBe(main.modelId);
      expect(
        yield* reasonOf(
          shapes.readAssembly({ threadId: thread("another"), draftModelId: modelId }),
        ),
      ).toBe("no-model");
      visible.modelId = null;
      expect(yield* reasonOf(readPicture)).toBe("no-model");
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "LAST" }]));
      expect(yield* modelFiles).not.toContain(modelId);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  // An old worker may finish after closing the assembly. Its display file
  // must not give a reopened chat access to the previous assembly.
  it.effect("dropping the robot cancels a late size picture", () =>
    Effect.gen(function* () {
      const held = yield* holdSaves("robot.json");
      yield* Effect.gen(function* () {
        const shapes = yield* CadModels.CadShapes;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const threadId = thread("robot");
        const rail = yield* saveShape("robot", "RAIL");
        const path = cadModelPath(yield* Path.Path, stateDir, rail);
        const slow = yield* shapes
          .saveAssembly({
            whenSaved,
            threadId,
            movable: [],
            isWhole: true,
            pieces: [pieceOf("Rail", 0, "RAIL", 0)],
            shapes: [rail],
            picture: { path, visible: { modelId: null } },
          })
          .pipe(reasonOf, Effect.forkChild({ startImmediately: true }));
        yield* held.reached();
        yield* shapes.dropAssembly({ threadId });
        yield* held.release();
        expect(yield* Fiber.join(slow)).toBe("no-model");
      }).pipe(Effect.provide(held.layer));
    }),
  );

  it.effect("S11 an older robot takes no shape from a newer one that is still being built", () =>
    Effect.gen(function* () {
      const held = yield* holdSaves("robot.json", 3);
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const shapes = yield* CadModels.CadShapes;
        const threadId = thread("robot");
        const now = yield* realNow;
        yield* TestClock.setTime(now);
        const pieces = [pieceOf("Rail", 0, "RAIL", 0), pieceOf("Motor", 1, "MOTOR", 2)];
        const rail = yield* saveShape("robot", "RAIL");
        const motor = yield* saveShape("robot", "MOTOR");
        const saveWith = (given: ReadonlyArray<string | null>) =>
          shapes
            .saveAssembly({
              whenSaved,
              threadId,
              movable: [],
              isWhole: true,
              pieces,
              shapes: given,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
        const older = yield* saveWith([rail, null]);
        yield* held.reached(0);
        const both = [rail, motor];
        const newer = yield* saveWith(both);
        yield* held.reached(1);
        // One with the very same list is cut off, and takes only its own protection along.
        const cutOff = yield* saveWith(both);
        yield* held.reached(2);
        yield* Fiber.interrupt(cutOff);

        // Too much in all, and whatever nobody uses goes before this one.
        const large = `${stateDir}/cad-models/${"f".repeat(64)}.cadm`;
        yield* fs.writeFileString(large, "");
        yield* fs.truncate(large, 2 * 1024 ** 3);
        yield* fs.utimes(large, now / 1000 + 3600, now / 1000 + 3600);
        yield* held.release(0);
        yield* Fiber.join(older);
        expect(yield* fs.exists(large)).toBe(false);

        yield* held.release(1);
        const whole = yield* Fiber.join(newer);
        expect((yield* shapes.readAssembly({ threadId })).modelId).toBe(whole.modelId);
      }).pipe(Effect.provide(held.layer));
    }),
  );

  it.effect("S13 S14 what waits for the lock takes effect in the order it was asked for", () =>
    Effect.gen(function* () {
      // Each shape is noted for its chat first, and then somebody else holds the lock.
      const held = yield* holdSaves("contents.tmp", 1, 2);
      yield* Effect.gen(function* () {
        const shapes = yield* CadModels.CadShapes;
        const threadId = thread("robot");
        yield* TestClock.setTime(yield* realNow);
        const pieces = [pieceOf("Rail", 0, "RAIL", 0), pieceOf("Motor", 1, "MOTOR", 2)];
        const rail = yield* saveShape("robot", "RAIL");
        const motor = yield* saveShape("robot", "MOTOR");
        const other = yield* shapes
          .keepShape({ threadId: thread("other"), modelId: rail })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* held.reached();
        const queue = <A, E>(work: Effect.Effect<A, E>) =>
          work.pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        const drop = yield* queue(shapes.dropAssembly({ threadId }));
        const older = yield* queue(
          shapes.saveAssembly({
            whenSaved,
            threadId,
            movable: [],
            isWhole: true,
            pieces,
            shapes: [rail, motor],
          }),
        );
        const newer = yield* queue(
          shapes.saveAssembly({
            whenSaved,
            threadId,
            movable: [],
            isWhole: false,
            pieces,
            shapes: [rail, null],
          }),
        );
        yield* held.release();
        yield* Fiber.join(other);
        yield* Fiber.join(drop);
        yield* Fiber.join(older);
        const last = yield* Fiber.join(newer);
        const { modelId } = yield* shapes.readAssembly({ threadId });
        expect(last).toEqual(Exit.succeed({ modelId, missing: [], own: {} }));
        yield* age;
        yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
        const left = yield* modelFiles;
        expect(left).toContain(rail);
        expect(left).not.toContain(motor);
      }).pipe(Effect.provide(held.layer));
    }),
  );

  it.effect("S15 a save that fails needs nothing afterwards", () =>
    Effect.gen(function* () {
      const shapes = yield* CadModels.CadShapes;
      const threadId = thread("robot");
      yield* TestClock.setTime(yield* realNow);
      const pieces = [pieceOf("Rail", 0, "RAIL", 0), pieceOf("Motor", 1, "MOTOR", 2)];
      const rail = yield* saveShape("robot", "RAIL");
      const motor = yield* saveShape("someone", "MOTOR");
      const good = yield* shapes.saveAssembly({
        whenSaved,
        threadId,
        movable: [],
        isWhole: false,
        pieces,
        shapes: [rail, null],
      });
      const gone = "f".repeat(64);
      const failed = shapes.saveAssembly({
        whenSaved,
        threadId,
        movable: [],
        isWhole: true,
        pieces,
        shapes: [motor, gone],
      });
      expect(yield* reasonOf(failed)).toBe("no-model");
      expect((yield* shapes.readAssembly({ threadId })).modelId).toBe(good.modelId);
      yield* shapes.dropAssembly({ threadId: thread("someone") });
      yield* age;
      yield* save("someone", synthetic([{ ...plate, id: "NEXT" }]));
      const left = yield* modelFiles;
      expect(left).toContain(rail);
      expect(left).not.toContain(motor);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("S10 saving a shape makes room when the models take too much", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* saveShape("robot", "RAIL");
      const unused = "f".repeat(64);
      yield* fs.writeFileString(`${stateDir}/cad-models/${unused}.cadm`, "");
      yield* fs.truncate(`${stateDir}/cad-models/${unused}.cadm`, 2 * 1024 ** 3);
      const motor = yield* saveShape("robot", "MOTOR");
      const left = yield* modelFiles;
      expect(left).toContain(motor);
      expect(left).not.toContain(unused);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );
});
