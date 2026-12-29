import { expect, it } from "vite-plus/test";

import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, feature } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

// Feature names are only unique within one studio version. A missing or bad
// source, a changed version, or an enum from elsewhere must never fall back
// to another feature with that name, including on a warm worker. A stopped
// custom feature must leave later independent features usable.
const namespace = (version: string) => `e${"a".repeat(24)}::m${version.repeat(24)}`;
const first = namespace("1");
const second = namespace("2");
const header = `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");`;
const block = (width: number) => `${header}
export enum Size { SMALL, WIDE }
export const makeBlock = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {
        definition.mode is Size;
        isLength(definition.height, LENGTH_BOUNDS);
    }
    {
        const w = definition.mode == Size.WIDE ? ${width} : 1;
        fCuboid(context, id + "box", {
            "corner1" : vector(0, 0, 0) * millimeter,
            "corner2" : vector(w * millimeter, 2 * millimeter, definition.height)
        });
    });`;
const make = (id: string, namespace: string, height = "3 mm", mode = namespace) =>
  feature(
    id,
    "makeBlock",
    [{ ...choice("mode", "Size", "WIDE"), namespace: mode }, amount("height", height)],
    { namespace },
  );

const runtime = await FeatureScriptRuntime.withGeometry();
it("runs two saved versions with their own choices and rebuilds only the changed call", () => {
  const customFeatures = [
    { namespace: first, source: block(4) },
    { namespace: second, source: block(5) },
  ];
  const studio = runtime.partStudio();
  const list = (height: string) => ({ features: [make("a", first), make("b", second, height)] });
  const base = studio.rebuild(list("3 mm"), { customFeatures });
  expect(base.complete, JSON.stringify(base.features)).toBe(true);
  expect(solidVolumes(base).map(Math.round)).toEqual([24, 30]);
  const changed = studio.rebuild(list("4 mm"), { customFeatures });
  expect(changed.reused).toBe(1);
  expect(solidVolumes(changed).map(Math.round)).toEqual([24, 40]);
  const missing = runtime.partStudio().rebuild(list("3 mm"), { leaveOut: true });
  expect(missing.leftOut).toEqual(["a", "b"]);
});

it("keeps unreadable versions and foreign choices out of a partial rebuild", () => {
  const studio = runtime.partStudio();
  const customFeatures = [
    { namespace: first, source: block(4) },
    { namespace: second, source: "invalid source" },
  ];
  const result = studio.rebuild(
    {
      features: [make("bad", second), make("foreign", first, "3 mm", second), make("ok", first)],
    },
    { leaveOut: true, customFeatures },
  );
  expect(result.leftOut).toEqual(["bad", "foreign"]);
  expect(solidVolumes(result).map(Math.round)).toEqual([24]);
});

// Imported versions can use a final separator, but a missing member or an
// empty middle element must still stop the module. A local file resolver from
// another runtime must never be reached by a synced studio.
it("accepts final commas in saved studio lists and rejects incomplete members", () => {
  const source = block(4)
    .replace("WIDE }", "WIDE, }")
    .replace("const w =", "const sizes = [1, 2, ]; const w =");
  const list = { features: [make("a", first)] };
  const result = runtime
    .partStudio()
    .rebuild(list, { customFeatures: [{ namespace: first, source }] });
  expect(result.complete).toBe(true);
  expect(solidVolumes(result).map(Math.round)).toEqual([24]);
  const broken = runtime
    .partStudio()
    .rebuild(list, {
      customFeatures: [{ namespace: first, source: source.replace("1, 2,", "1,, 2,") }],
    });
  expect(broken.complete).toBe(false);
});
it("isolates saved imports from the editor and stops unbounded features", () => {
  const reads: string[] = [];
  const isolated = new FeatureScriptRuntime({
    readModule: (path) => {
      reads.push(path);
      return undefined;
    },
    maxSteps: 10000,
  });
  const list = { features: [make("a", first)] };
  const probe = (source: string) =>
    isolated
      .partStudio()
      .rebuild(list, { leaveOut: true, customFeatures: [{ namespace: first, source }] });
  expect(probe(block(4).replace("onshape/std/geometry.fs", "sibling.fs")).leftOut).toEqual(["a"]);
  expect(reads).toEqual([]);
  for (const statement of [
    "while (true) {}",
    "const huge = makeArray(2000000, 0);",
    "const huge = range(0, 2, 1000001);",
    "const huge = identityMatrix(1001);",
  ]) {
    const run = probe(block(4).replace("const w =", statement + " const w ="));
    expect(run.features[0]?.fault?.reason).toBe("limit");
    expect(run.leftOut).toEqual(["a"]);
  }
});

// The same library element can be included by two versions in one studio.
// Only the library saved alongside its own parent may supply the value.
it("keeps imported libraries within their importing version", () => {
  const lib = "c".repeat(24);
  const source = block(4)
    .replace(
      "export enum",
      `export import(path : "${lib}", version : "${"d".repeat(24)}");\nexport enum`,
    )
    .replace("? 4 :", "? width :");
  const studio = runtime.partStudio();
  const dependency = (width: number, version = "d".repeat(24)) => ({
    path: lib,
    version,
    source: `${header}\nexport const width = ${width};`,
  });
  const list = { features: [make("a", first), make("b", second)] };
  const run = studio.rebuild(list, {
    customFeatures: [
      { namespace: first, source, imports: [dependency(3)] },
      { namespace: second, source, imports: [dependency(6)] },
    ],
  });
  expect(run.complete).toBe(true);
  expect(solidVolumes(run).map(Math.round)).toEqual([18, 36]);
  const changed = studio.rebuild(list, {
    leaveOut: true,
    customFeatures: [
      { namespace: first, source, imports: [dependency(5, "e".repeat(24))] },
      { namespace: second, source, imports: [dependency(8)] },
    ],
  });
  expect(changed.leftOut).toEqual(["a"]);
  expect(solidVolumes(changed).map(Math.round)).toEqual([48]);
  const nested = studio.rebuild(
    { features: [make("a", first)] },
    {
      customFeatures: [
        {
          namespace: first,
          source,
          imports: [
            {
              ...dependency(4),
              source: `${header}\nexport import(path : "${"a".repeat(24)}", version : "${"b".repeat(24)}");`,
            },
            { ...dependency(9, "b".repeat(24)), path: "a".repeat(24) },
          ],
        },
      ],
    },
  );
  expect(solidVolumes(nested).map(Math.round)).toEqual([54]);
  // Conflicting declarations cannot select a winner by array order.
  const duplicate = studio.rebuild(list, {
    leaveOut: true,
    customFeatures: [
      { namespace: first, source, imports: [dependency(3), dependency(4)] },
      { namespace: second, source: block(4) },
      { namespace: second, source: block(6) },
    ],
  });
  expect(duplicate.leftOut).toEqual(["a", "b"]);
});

// Re-loading the module gives its enum a new identity. The unchanged prefix
// still contains values tagged by the first module.
it("uses the same custom type in a reused prefix and a rebuilt suffix", () => {
  const source = block(4).replace(
    "const w = definition.mode == Size.WIDE ? 4 : 1;",
    `
    var w = 4;
    if (definition.height == 3 * millimeter) {
      setVariable(context, "retainedMode", definition.mode);
    } else if (!(getVariable(context, "retainedMode") is Size)) {
      w = 1;
    }`,
  );
  const list = (height: string) => ({ features: [make("a", first), make("b", first, height)] });
  const customFeatures = [{ namespace: first, source }];
  const studio = runtime.partStudio();
  expect(studio.rebuild(list("5 mm"), { customFeatures }).complete).toBe(true);
  const warm = studio.rebuild(list("4 mm"), { customFeatures });
  const cold = runtime.partStudio().rebuild(list("4 mm"), { customFeatures });
  expect(warm.reused).toBe(1);
  expect(solidVolumes(cold).map(Math.round)).toEqual([24, 32]);
  expect(solidVolumes(warm)).toEqual(solidVolumes(cold));
});

// An unrolled pattern can reach the kernel with very few interpreter
// statements. A rejected pattern must roll back its seed and allow the next
// independent feature. The same studio must still run small patterns.
it("bounds native pattern work per saved feature before making copies", () => {
  const pattern = (copies: number) =>
    block(4).replace(
      "    });\n    });",
      `    });
        var placements = [];
        var names = [];
        for (var i = 1; i <= ${copies}; i += 1)
        {
            placements = append(placements, transform(vector(10*i, 0, 0) * millimeter));
            names = append(names, "part" ~ i);
        }
        opPattern(context, id + "copies", {
            "entities" : qCreatedBy(id + "box", EntityType.BODY),
            "transforms" : placements,
            "instanceNames" : names
        });
    });`,
    );
  const studio = runtime.partStudio();
  const customFeatures = [
    { namespace: first, source: pattern(80) },
    { namespace: second, source: pattern(2) },
  ];
  const result = studio.rebuild(
    { features: [make("large", first), make("small", second)] },
    { leaveOut: true, customFeatures },
  );
  expect(result.leftOut).toEqual(["large"]);
  expect(result.features[0]?.fault?.reason).toBe("limit");
  expect(solidVolumes(result).map(Math.round)).toEqual([24, 24, 24]);
});

// Identical feature JSON must not keep an unavailable, stale or faulting
// prefix once a source arrives, changes, loses access or becomes readable again.
it("forgets retained work across source changes, including after failure", () => {
  const studio = runtime.partStudio();
  const list = { features: [make("a", first)] };
  const missing = studio.rebuild(list);
  expect(missing.features[0]?.fault?.message).toMatch(
    /custom feature from another document.*makeBlock/,
  );
  const run = (source: string) =>
    studio.rebuild(list, { customFeatures: [{ namespace: first, source }] });
  expect(solidVolumes(run(block(4))).map(Math.round)).toEqual([24]);
  expect(run(block(4)).reused).toBe(1);
  expect(solidVolumes(run(block(6))).map(Math.round)).toEqual([36]);
  expect(run(block(4).replace("const w =", 'throw "stopped"; const w =')).complete).toBe(false);
  expect(solidVolumes(run(block(7))).map(Math.round)).toEqual([42]);
  expect(studio.rebuild(list, { leaveOut: true }).leftOut).toEqual(["a"]);
  expect(solidVolumes(run(block(5))).map(Math.round)).toEqual([30]);
});
