import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CadModelHeader, OnshapeFeatureId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { readShapeFile } from "../models/joinParts.ts";
import { estimateWorker } from "./estimateWorker.ts";
import { estimateBodies } from "./estimateBodies.ts";
import { fullEstimate, compareEstimate } from "./estimateFile.ts";
import { context, model, strip, withSeat } from "./estimateFixture.ts";

const isHeader = Schema.is(CadModelHeader);

// Failure modes: guessing the wrong height, missing a body, stretching holes, reversing a
// span, stale formula results, moving a shared mesh twice, leaving edges or bounds behind,
// changing the source, or writing nonfinite coordinates.
it("moves complete ends, fits the cap to its expression and leaves fixed instances alone", () => {
  const source = model();
  const file = Buffer.alloc(source.length + 1).subarray(1);
  file.set(source);
  for (const target of [1.25, 0.75]) {
    const result = estimateBodies({ file, value: 1 }, target, context(target))!;
    expect(result.made.map((p) => p.syncedPartId).sort()).toEqual(["bar", "cap", "post"]);
    const { header, bytesOf } = readShapeFile(result.file);
    expect(isHeader(header)).toBe(true);
    expect(header.bounds.max[2]).toBeCloseTo(target + 0.1);
    for (const part of header.parts) {
      const mesh = header.meshes[part.mesh]!;
      for (const key of ["positions", "edgePoints"] as const) {
        const points = new Float32Array(new Uint8Array(bytesOf(key, mesh)).buffer);
        const zs = new Set<number>();
        for (let i = 2; i < points.length; i += 3)
          zs.add(Math.round(1000 * (points[i]! + part.transform[14]!)));
        const top = target * 1000;
        const expected =
          part.name === "bar"
            ? [top, top + 100]
            : part.name === "cap"
              ? [top - 90, top]
              : [0, 200, top - 50, top];
        expect([...zs].sort((a, b) => a - b)).toEqual(expected);
      }
    }
    expect(new Uint8Array(file)).toEqual(source);
  }
});
it("declines the entire picture for one unaccounted end, taper, lost span or ambiguous input", () => {
  for (const other of [
    strip("sloped", [0, 1], 0.2),
    strip("crosses", [0, 1.1]),
    strip("loose", [1.1, 1.3]),
  ])
    expect(estimateBodies({ file: model(other), value: 1 }, 1.25, context(1.25))).toBeNull();
  const base = { file: model(), value: 1 };
  for (const target of [1, 0.2, Infinity, NaN])
    expect(estimateBodies(base, target, context(target))).toBeNull();
  const input = context(1.25);
  expect(estimateBodies(base, 1.4, input)).toBeNull();
  expect(estimateBodies(base, 1.25, { ...input, features: [] })).toBeNull();
  expect(
    estimateBodies(base, 1.25, { ...input, variables: input.variables.slice(0, 1) }),
  ).toBeNull();
  expect(
    estimateBodies(base, 1.25, {
      ...input,
      features: [
        ...input.features,
        {
          featureId: OnshapeFeatureId.make("rows"),
          featureType: "linearPattern",
          name: "rows",
          parameters: [{ parameterId: "instanceCount", expression: "floor(#height / (100 mm))" }],
        },
      ],
    }),
  ).toBeNull();
});

// Estimates may leave out a body or get an end wrong. Compare in part space,
// including moved instances, and ignore small tessellation changes.
it("joins the full picture and checks the changed bodies by their synced identities", () => {
  const base = model();
  const build = (target: number) => fullEstimate(base, 1, target, context(target))!;
  const sample = build(1.25);
  expect(readShapeFile(sample.file).header.parts.map((p) => p.partId)).toEqual(
    readShapeFile(base).header.parts.map((p) => p.partId),
  );
  const made = ["cap", "post", "bar"].map((partId) => ({ partId, syncedPartId: partId }));
  const check = (target: number, list = made) =>
    compareEstimate(sample.boxes, build(target).file, list);
  expect(check(1.2505).matches).toBe(true);
  expect(check(1.253).matches).toBe(false);
  expect(check(1.25, made.slice(1)).matches).toBe(false);
  expect(check(1.25, [...made, { partId: "fixed", syncedPartId: "fixed" }]).matches).toBe(false);
  expect(check(1.25, [made[0]!, made[0]!, made[2]!]).matches).toBe(false);
});

// Supersede an already posted request before the worker can reply. Neither
// a busy worker nor the first reply may swallow or replace the second edit.
it.live("the worker delivers the newest height when the first is interrupted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* fs.makeTempFileScoped();
    yield* fs.writeFile(path, model());
    const worker = yield* estimateWorker();
    yield* worker.warm;
    const submit = (target: number) =>
      worker.estimate({ path, value: 1, target, ...context(target) });
    const first = yield* submit(1.25).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Fiber.interrupt(first);
    const second = yield* submit(0.75).pipe(Effect.timeout("10 seconds"));
    expect(second?.boxes.get("bar")?.[5]).toBeCloseTo(0.85);
    expect(readShapeFile(second!.file).header.bounds.max[2]).toBeCloseTo(0.85);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Reversing across a fixed seat invents a cap. A seat that follows an
// evaluated expression may legitimately end up on the other side.
it.each([0.96, 1.04])("declines a crossing only for a fixed seat at %s", (seat) => {
  const target = seat < 1 ? 0.75 : 1.25;
  const sample = context(target);
  const original = [sample.original[0]!, { name: "seat", value: seat + " meter" }];
  const build = (formula: string) =>
    fullEstimate(withSeat(seat), 1, target, {
      ...sample,
      original,
      variables: [sample.variables[0]!, { ...sample.variables[1]!, formula }],
    });
  expect(build(seat + " meter")).toBeNull();
  expect(build("#height")).toBeNull();
  const moved = build(seat < 1 ? "#height + 40 mm" : "#height - 40 mm");
  const bounds = moved?.boxes.get("cap");
  expect(bounds?.[2]).toBeCloseTo(target + (seat < 1 ? 0 : -0.04));
  expect(bounds?.[5]).toBeCloseTo(target + (seat < 1 ? 0.04 : 0));
});

// A short post can have a larger gap below fixed holes than below the moving
// hole. Refuse an unknown row, a slanted span or a move through the fixed row.
it("uses the evaluated moving row when the longest gap is among fixed holes", () => {
  const levels = [0, 0.2, 0.4, 0.6, 0.8, 0.87, 0.92, 0.98, 1];
  const sample = (target: number, slope = 0, tracked = true) => {
    const rib = strip("rib", levels, slope);
    const file = model({
      ...rib,
      faces: levels.slice(1).map((_, i) => ({ ...rib.faces[0]!, id: "face" + i })),
      faceVertexEnds: levels.slice(1).map((_, i) => 4 * (i + 1)),
      faceEnds: levels.slice(1).map((_, i) => 6 * (i + 1)),
      positions: levels
        .slice(1)
        .flatMap((next, i) => strip("row", [levels[i]!, next], slope).positions),
      normals: levels.slice(1).flatMap(() => rib.normals.slice(0, 12)),
      indices: levels.slice(1).flatMap((_, i) => [0, 1, 2, 2, 1, 3].map((index) => index + 4 * i)),
    });
    const input = context(target);
    return estimateBodies(
      { file, value: 1 },
      target,
      tracked
        ? {
            ...input,
            original: [...input.original, { name: "row", value: "0.95 meter" }],
            variables: [
              ...input.variables,
              { name: "row", formula: "#height - 50 mm", shownAs: "row", type: "LENGTH" },
            ],
          }
        : input,
    );
  };
  expect(sample(1.25, 0, false)).toBeNull();
  expect(sample(1.25, 0.1)).toBeNull();
  expect(sample(0.9)).toBeNull();
  const from = readShapeFile(sample(1.25)!.file);
  const rib = from.header.parts.find((p) => p.partId === "rib")!;
  const points = new Float32Array(
    new Uint8Array(from.bytesOf("positions", from.header.meshes[rib.mesh]!)).buffer,
  );
  const heights = new Set(
    Array.from(points)
      .filter((_, i) => i % 3 === 2)
      .map((z) => Math.round((z + rib.transform[14]!) * 1000)),
  );
  expect([...heights].sort((a, b) => a - b)).toEqual([
    0, 200, 400, 600, 800, 870, 1170, 1230, 1250,
  ]);
});
