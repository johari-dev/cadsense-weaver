// oxlint-disable effecttsgo/node-builtin-import -- private copy of std for a replay with a large standard feature.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

import { FeatureScriptRuntime, STD_DIR } from "../src/Runtime.ts";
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
// Writing the same properties makes a fresh body record before the fillet.
// Rebuilding on reference alone loses the round, but ignoring the properties
// can bring back an old name. Editing the solid must still build a new round.
it("keeps a round across equal property writes and carries a new name through it", () => {
  const source = `${header}
export const finish = defineFeature(function(context is Context, id is Id, definition is map)
    precondition { definition.label is string; }
    {
        const part = qCreatedBy(makeId("a"), EntityType.BODY);
        setProperty(context, { "entities" : part, "propertyType" : PropertyType.NAME,
            "value" : definition.label });
        setProperty(context, { "entities" : part, "propertyType" : PropertyType.APPEARANCE,
            "value" : color(1, 0, 0) });
        opFillet(context, id + "round", { "entities" :
            qParallelEdges(qOwnedByBody(part, EntityType.EDGE), vector(0, 0, 1)),
            "radius" : 0.25 * millimeter });
    });`;
  const customFeatures = [
    { namespace: first, source: block(4) },
    { namespace: second, source },
  ];
  const studio = runtime.partStudio();
  const build = (other: string, name: string, height = "3 mm") => {
    const finish = feature(
      "c",
      "finish",
      [{ btType: "BTMParameterString-149", parameterId: "label", value: name }],
      { namespace: second },
    );
    const result = studio.rebuild(
      { features: [make("a", first, height), make("b", first, other), finish] },
      { customFeatures },
    );
    expect(result.complete, JSON.stringify(result.features)).toBe(true);
    const part = [...result.geometry!.entities.values()].find(
      (e) => e.type === "BODY" && e.bodyType === "SOLID" && e.createdBy[0] === "a",
    )!;
    expect(part.properties.get("NAME")).toBe(name);
    return part.shape;
  };
  const original = build("4 mm", "post");
  expect(build("5 mm", "post") === original).toBe(true);
  const renamed = build("5 mm", "pin");
  expect(build("5 mm", "pin", "6 mm") === renamed).toBe(false);
});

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
  const broken = runtime.partStudio().rebuild(list, {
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
  const pattern = (copies: number, groups = 1) =>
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
        for (var group = 0; group < ${groups}; group += 1)
        {
            opPattern(context, id + ("copies" ~ group), {
                "entities" : qCreatedBy(id + "box", EntityType.BODY),
                "transforms" : placements,
                "instanceNames" : names
            });
        }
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
  // Several small patterns may run together. Splitting an unbounded
  // number of copies across calls must still stop the entire feature.
  const grouped = studio.rebuild(
    { features: [make("many", first), make("pair", second)] },
    {
      leaveOut: true,
      customFeatures: [
        { namespace: first, source: pattern(40, 6) },
        { namespace: second, source: pattern(32, 2) },
      ],
    },
  );
  expect(grouped.leftOut).toEqual(["many"]);
  expect(grouped.features[0]?.fault?.reason).toBe("limit");
  expect(solidVolumes(grouped)).toHaveLength(65);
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

// A saved feature must not tighten an unrelated standard operation's limits,
// even if it failed immediately before that operation. Test both kinds of work.
it("keeps the standard feature budget when a saved studio is supplied", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "studio-std-"));
  try {
    NodeFS.cpSync(STD_DIR, dir, { recursive: true });
    NodeFS.appendFileSync(
      NodePath.join(dir, "geometry.fs"),
      `
export function wide(context is Context, id is Id, definition is map) {
    const values = makeArray(1000001, 0);
}
export function longRun(context is Context, id is Id, definition is map) {
    var i = 0;
    while (i < 2100000) i += 1;
}
`,
    );
    const rt = new FeatureScriptRuntime({ stdDir: NodeURL.pathToFileURL(dir + "/") });
    const list = { features: [feature("array", "wide", []), feature("loop", "longRun", [])] };
    expect(rt.partStudio().rebuild(list).complete).toBe(true);
    const result = rt.partStudio().rebuild(
      { features: [make("over", first), ...list.features] },
      {
        leaveOut: true,
        customFeatures: [
          { namespace: first, source: block(4).replace("const w =", "while (true) {} const w =") },
        ],
      },
    );
    expect(result.features[0]?.fault?.reason).toBe("limit");
    expect(result.leftOut).toEqual(["over"]);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

// A saved constant can hold a mutable box. Neither a preceding feature nor
// a warm edit may change its initial value for the next call.
it("starts each saved call with fresh top-level values", () => {
  const source = block(4)
    .replace("export enum", "const n = new box(0); export enum")
    .replace("const w = definition.mode == Size.WIDE ? 4 : 1;", "n[] += 1; const w = n[];");
  const customFeatures = [{ namespace: first, source }];
  const studio = runtime.partStudio();
  const list = (height: string) => ({ features: [make("a", first), make("b", first, height)] });
  expect(studio.rebuild(list("5 mm"), { customFeatures }).complete).toBe(true);
  const warm = studio.rebuild(list("4 mm"), { customFeatures });
  const cold = runtime.partStudio().rebuild(list("4 mm"), { customFeatures });
  expect(warm.reused).toBe(1);
  expect(solidVolumes(warm).map(Math.round)).toEqual(solidVolumes(cold).map(Math.round));
  expect(solidVolumes(cold).map(Math.round)).toEqual([6, 8]);
});

// The parent has no namespace of its own. A bad child dialog must not
// abort the feature list and lose the independent block after the parent.
it("leaves out a cyclic dialog nested under a standard feature", () => {
  const source = block(4)
    .replace("export enum", 'const field = field ~ "x"; export enum')
    .replace("definition.mode is Size", "definition[field] is Size");
  const parent = feature("parent", "assignVariable", [], { subFeatures: [make("child", first)] });
  const result = runtime.partStudio().rebuild(
    { features: [parent, make("after", second)] },
    {
      leaveOut: true,
      customFeatures: [
        { namespace: first, source },
        { namespace: second, source: block(4) },
      ],
    },
  );
  expect(result.leftOut).toEqual(["parent"]);
  expect(solidVolumes(result).map(Math.round)).toEqual([24]);
});

// Context snapshots share stored values. A box, even one behind a closure,
// would let a later feature overwrite its own retained input or leak a write
// through rollback. Immutable values must still reach the next feature.
it("keeps mutable references out of retained variables and attributes", () => {
  const studio = runtime.partStudio();
  const source = (store: string) =>
    block(4).replace(
      "const w =",
      `
    const n = new box(1);
    ${store}
    const w =`,
    );
  const read = block(4).replace(
    "const w = definition.mode == Size.WIDE ? 4 : 1;",
    `
    var n = getVariable(context, "saved", new box(2));
    n[] += 1;
    const w = n[];`,
  );
  for (const store of [
    'setVariable(context, "saved", n);',
    'setVariable(context, "saved", { "items" : [n] });',
    'setVariable(context, "saved", function() { return n; });',
    'setAttribute(context, { "entities" : qEverything(EntityType.FACE), "name" : "test", "attribute" : { "items" : [n] } });',
  ]) {
    const customFeatures = [
      { namespace: first, source: source(store) },
      { namespace: second, source: read },
      { namespace: namespace("3"), source: block(4) },
    ];
    const run = (height: string) =>
      studio.rebuild(
        {
          features: [
            make("seed", namespace("3")),
            make("store", first),
            make("read", second, height),
          ],
        },
        { leaveOut: true, customFeatures },
      );
    const initial = run("4 mm");
    const warm = run("5 mm");
    expect(initial.leftOut, store).toEqual(["store"]);
    expect(initial.features[1]?.fault?.message).toMatch(/mutable/);
    expect(warm.reused).toBe(2);
    expect(warm.leftOut).toEqual(["store"]);
    expect(solidVolumes(warm).map(Math.round)).toEqual([24, 30]);
  }
});
