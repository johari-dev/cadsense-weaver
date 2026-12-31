import { describe, expect, it, vi } from "vite-plus/test";
import { ShapeSet } from "../src/geometry/occt.ts";
import { changesBetween, changesSince, prepareComparison } from "../src/replay/Changes.ts";
import type { FeatureJson, ParameterJson } from "../src/replay/FeatureList.ts";
import type { Rebuild } from "../src/replay/PartStudio.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import {
  amount,
  choice,
  circle,
  curve,
  feature,
  flag,
  from,
  line,
  made,
  packed,
  picks,
  regionsOf,
  written,
} from "./featureJson.ts";

/**
 * Two rebuilds of a part, held against each other. Ways this goes wrong:
 * - something that came out otherwise passes for the same: a feature that a size reaches through another
 *   variable, a sketch or a pick; a part that only moved, or that is gone;
 * - a feature that was left out passes for unchanged although what it uses is another now: a variable, a
 *   part it names in plain words or in a packed pick, a part that something else changed since it was
 *   made, or anything at all, for one that doesn't say what it uses;
 * - what did the same again counts as changed: a feature on the line of a sketch that stayed where it was,
 *   one beside the change, one after it that has the same shape in hand, or all of it after a rename;
 * - of two parts that look alike, the one that's gone is taken for the one that stayed.
 */
const runtime = await FeatureScriptRuntime.withGeometry();

const size = (name: string, expression: string) =>
  feature(`V_${name}`, "assignVariable", [
    choice("mode", "VariableMode", "ASSIGNED"),
    choice("variableType", "VariableType", "LENGTH"),
    { btType: "BTMParameterString-149", parameterId: "name", value: name },
    amount("lengthValue", expression),
  ]);
const sketch = (id: string, ...entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [written("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string, of: string, depth: string, cutsAll = false) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", cutsAll ? "REMOVE" : "NEW"),
    regionsOf(of),
    choice("endBound", "BoundingType", "BLIND"),
    amount("depth", depth),
    ...(cutsAll ? [flag("defaultScope", true)] : []),
  ]);
/** One this computer has no way to build, with the inputs it was given. */
const custom = (id: string, ...parameters: FeatureJson["parameters"]) =>
  feature(id, "someoneElses", parameters, { namespace: "d0123456789abcdef01234567::v1::m2" });
const bodyOf = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.BODY)`;

// Two rods: the first as high as #a, the other as #b says.
const rods = [
  sketch("One", circle("one", [0, 0], 5)),
  extrude("Rod_1", "One", "#a"),
  sketch("Two", circle("two", [40, 0], 5)),
  extrude("Rod_2", "Two", "#b"),
];
const sizes = (a: string, b = "20 mm") => [size("a", a), size("b", b)];

const compared = (then: readonly FeatureJson[], now: readonly FeatureJson[]) => {
  const run = (features: readonly FeatureJson[], studio = runtime.partStudio()) => ({
    list: { features },
    rebuild: studio.rebuild({ features }, { leaveOut: true }),
  });
  const makers = (rebuild: Rebuild, ids: ReadonlySet<string>) =>
    [...ids].map((id) => rebuild.geometry!.entities.get(id)!.createdBy[0]).toSorted();
  const said = (before: ReturnType<typeof run>, after: ReturnType<typeof run>) => {
    const changes = changesBetween(before, after);
    const prepared = structuredClone(prepareComparison(before));
    // Body matching must leave the original intact for the next edit.
    for (let edit = 0; edit < 2; edit++) expect(changesSince(prepared, after)).toEqual(changes);
    const { features, gone, made: added } = changes;
    return {
      features: now.map(({ featureId }) => featureId).filter((id) => features.has(id)),
      gone: makers(before.rebuild, gone),
      made: makers(after.rebuild, added),
    };
  };
  const studio = runtime.partStudio();
  const kept = said(run(then, studio), run(now, studio));
  // One studio keeps what's unchanged, two have nothing in common. It says the same.
  expect(said(run(then), run(now))).toEqual(kept);
  return kept;
};
const nothing = { features: [], gone: [], made: [] };

// A pattern runs its features again, with what the sizes are by then. Someone's feature that was left out may
// have set one of them, or not. The rod itself stays the same, so only that size tells of the change.
it("counts a pattern that repeats a feature with a size that a skipped one may have set", () => {
  const named = custom(
    "Label",
    { btType: "BTMParameterString-149", parameterId: "text", value: "a" },
    written("on", bodyOf("Rod_2")),
  );
  const again = (id: string, expression: string) => ({ ...size("a", expression), featureId: id });
  const row = (full: boolean) =>
    feature("Around", "circularPattern", [
      choice("patternType", "PatternType", "FEATURE"),
      {
        btType: "BTMParameterFeatureList-1749",
        parameterId: "instanceFunction",
        featureIds: ["One", "Rod_1"],
      },
      written("axis", 'sketchEntityQuery(makeId("Axis"), EntityType.EDGE, "axis")'),
      amount("angle", "90 deg"),
      amount("instanceCount", "2"),
      flag("fullFeaturePattern", full),
    ]);
  const axis = sketch("Axis", line("axis", [100, 0], [100, 10]));
  const changed = (between: readonly FeatureJson[], now: string, full = true) => {
    const list = (a: string) => [
      ...sizes("5 mm"),
      ...rods,
      axis,
      again("Later", a),
      ...between,
      row(full),
    ];
    return compared(list("10 mm"), list(now)).features;
  };
  expect(changed([named], "12 mm")).toEqual(["Later", "Around"]);
  expect(changed([named], "10 mm")).toEqual([]);
  expect(changed([], "12 mm")).toContain("Around");
});

// The size is only told by a feature inside: in a pattern that is itself repeated, or in one that fails as a
// whole. A name that is no more than what somebody calls the feature isn't one.
it.each([
  ["by another pattern", ["Around", "Outer"]],
  ["by a mirror", ["Around", "Over"]],
  ["by a pattern that fails", ["Around"]],
  ["by its name alone", []],
])("counts a size that is used through what is repeated (%s)", (how, expected) => {
  const text = { btType: "BTMParameterString-149", parameterId: "text", value: "a" };
  const label = custom("Label", text, written("on", bodyOf("Rod_2")));
  const again = (id: string, expression: string) => ({ ...size("a", expression), featureId: id });
  const repeating = (id: string, type: string, of: string[], ...more: FeatureJson["parameters"]) =>
    feature(id, type, [
      choice("patternType", type === "mirror" ? "MirrorType" : "PatternType", "FEATURE"),
      { btType: "BTMParameterFeatureList-1749", parameterId: "instanceFunction", featureIds: of },
      flag("fullFeaturePattern", true),
      ...more,
    ]);
  const axis = written("axis", 'sketchEntityQuery(makeId("Axis"), EntityType.EDGE, "axis")');
  const turned = (id: string, of: string[], count = "2") =>
    repeating(
      id,
      "circularPattern",
      of,
      axis,
      amount("angle", "40 deg"),
      amount("instanceCount", count),
    );
  const plane = written("mirrorPlane", 'qCreatedBy(makeId("Front"), EntityType.FACE)');
  const isNamed = how === "by its name alone";
  const list = (a: string) => [
    ...sizes("5 mm"),
    ...rods.slice(2),
    sketch("One", circle("one", [0, 0], 5)),
    { ...extrude("Rod_1", "One", isNamed ? "5 mm" : "#a"), ...(isNamed && { name: "Rod #a" }) },
    sketch("Axis", line("axis", [100, 0], [100, 10])),
    again("Later", a),
    label,
    turned("Around", ["One", "Rod_1"], how === "by a pattern that fails" ? "nothing" : "2"),
    ...(how === "by another pattern" ? [turned("Outer", ["Around"], "3")] : []),
    ...(how === "by a mirror" ? [repeating("Over", "mirror", ["Around"], plane)] : []),
  ];
  expect(compared(list("10 mm"), list("12 mm")).features).toEqual(["Later", ...expected]);
  expect(compared(list("10 mm"), list("10 mm")).features).toEqual([]);
});

describe("what a change made different", () => {
  it("indexes an untouched edge once across several picked faces", () => {
    const cap = written("face", 'qCapEntity(makeId("Rod_1"), CapType.END, EntityType.FACE)');
    const list = {
      features: [...sizes("10 mm"), ...rods, custom("X", cap), custom("Y", cap), custom("Z", cap)],
    };
    const rebuild = runtime.partStudio().rebuild(list, { leaveOut: true });
    const edge = [...rebuild.geometry!.entities.values()].find(
      (one) => one.type === "EDGE" && one.createdBy[0] === "Rod_2",
    )!;
    const index = vi.spyOn(ShapeSet.prototype, "set");
    try {
      const { was } = prepareComparison({ list, rebuild });
      expect(was.features.at(-1)?.on).toEqual(new Set(["Rod_1"]));
      expect(index.mock.calls.filter(([shape]) => shape === edge.shape)).toHaveLength(1);
    } finally {
      index.mockRestore();
    }
  });

  it("reads the same pick once but resolves it against each edit", () => {
    const studio = runtime.partStudio();
    const run = (features: readonly FeatureJson[]) => studio.rebuild({ features });
    const pick = bodyOf("Rod_2");
    const load = vi.spyOn(runtime, "load");
    try {
      const before = run([...sizes("10 mm"), ...rods]);
      const first = before.find(before.features.length, pick);
      expect(first).toHaveLength(1);
      const after = run([...sizes("10 mm"), ...rods.slice(2)]);
      const next = after.find(after.features.length, pick);
      expect(next).toHaveLength(1);
      expect(next).not.toEqual(first);
      expect(before.find(before.features.length, pick)).toEqual(first);
      expect(load.mock.calls.filter(([path]) => path.startsWith("studio/pick"))).toHaveLength(1);
    } finally {
      load.mockRestore();
    }
  });

  // Each pick can repeat the same large body twice. An edit can reuse the
  // last run, but the comparison must still be against the original.
  it("keeps one description of a picked body across omissions and later edits", () => {
    const studio = runtime.partStudio();
    const run = (a: string, b: string, pick = "Rod_1") => {
      const list = {
        features: [
          ...sizes(a, b),
          ...rods,
          custom("X", written("part", bodyOf("Rod_1"))),
          custom("Y", written("part", bodyOf(pick))),
        ],
      };
      return { list, rebuild: studio.rebuild(list, { leaveOut: true }) };
    };
    const original = run("10 mm", "20 mm");
    const prepared = prepareComparison(original);
    const saved = structuredClone(prepared);
    for (const [a, b, pick] of [
      ["12 mm", "20 mm", "Rod_1"],
      ["12 mm", "24 mm", "Rod_1"],
      ["10 mm", "24 mm", "Rod_2"],
    ] as const) {
      const after = run(a, b, pick);
      const changes = changesSince(prepared, after)!;
      expect(changes).toEqual(changesSince(saved, after));
      expect(changes.features.has("X")).toBe(a !== "10 mm");
      expect(changes.features.has("Y")).toBe(true);
    }
    expect(prepared).toEqual(saved);
    const descriptions = [...prepared.names.keys()].join("\n");
    expect(descriptions.match(/FACE Cylinder/g)).toHaveLength(1);
  });

  // A retained run can belong to the last edit, not the saved original.
  // Its effect is still different. A fresh run must be measured even if
  // the feature's own text and its position in the list haven't changed.
  it("compares retained feature runs against the saved original without rescanning them", () => {
    const studio = runtime.partStudio();
    const run = (a: string, b: string) => {
      const list = { features: [...sizes(a, b), ...rods] };
      return { list, rebuild: studio.rebuild(list) };
    };
    const saved = structuredClone(prepareComparison(run("10 mm", "20 mm")));
    const first = run("12 mm", "20 mm");
    expect(changesSince(saved, first)?.features).toEqual(new Set(["V_a", "Rod_1"]));
    const second = run("12 mm", "24 mm");
    const { models, features } = second.rebuild;
    const rod = features.findIndex((one) => one.featureId === "Rod_1");
    expect(features[rod]!.execution).toBeDefined();
    expect(features[rod]!.execution).toBe(first.rebuild.features[rod]!.execution);
    const kept = vi.spyOn(models[rod + 1]!, "variablesWithDescriptions");
    const changed = vi.spyOn(models.at(-1)!, "variablesWithDescriptions");
    try {
      const result = changesSince(saved, second);
      expect(result?.features).toEqual(new Set(["V_a", "V_b", "Rod_1", "Rod_2"]));
      expect(changed).toHaveBeenCalled();
      expect(kept).not.toHaveBeenCalled();
      const unmarked = features.map(({ execution: _, ...feature }) => feature);
      expect(
        changesSince(saved, {
          ...second,
          rebuild: { ...second.rebuild, features: unmarked },
        }),
      ).toEqual(result);
      expect(kept).toHaveBeenCalled();
    } finally {
      kept.mockRestore();
      changed.mockRestore();
    }
  });

  // A new solid can have the same transient IDs as before. Measure its
  // faces afresh, but don't ask the kernel again about the unchanged rod.
  it("measures only new faces when comparing a warm edit", () => {
    const studio = runtime.partStudio();
    const run = (height: string) => {
      const list = { features: [...sizes(height), ...rods] };
      return { list, rebuild: studio.rebuild(list) };
    };
    const before = run("10 mm");
    const prepared = structuredClone(prepareComparison(before));
    const after = run("12 mm");
    const oc = after.rebuild.oc!;
    const surface = oc.BRepAdaptor_Surface;
    const faces = [...after.rebuild.geometry!.entities.values()].filter(
      (e) => e.type === "FACE" && e.bodyType === "SOLID",
    );
    const measured = new Set<string>();
    oc.BRepAdaptor_Surface = new Proxy(surface, {
      construct(target, args) {
        const face = faces.find((e) => e.shape.IsSame(args[0]));
        if (face) measured.add(face.body);
        return Reflect.construct(target, args);
      },
    });
    try {
      const changes = changesSince(prepared, after)!;
      expect(changes.features).toEqual(new Set(["V_a", "Rod_1"]));
      expect(changes.made.size).toBe(1);
      expect(measured).toEqual(changes.made);
    } finally {
      oc.BRepAdaptor_Surface = surface;
    }
  });

  it("keeps the two studios' different first picks apart across a restart", () => {
    const run = (id: string) => {
      const features = [...sizes("10 mm"), ...rods, custom("X", written("part", bodyOf(id)))];
      return {
        list: { features },
        rebuild: runtime.partStudio().rebuild({ features }, { leaveOut: true }),
      };
    };
    const before = run("Rod_1");
    const after = run("Rod_2");
    expect(changesBetween(before, after).on.get("X")).toEqual(new Set(["Rod_1", "Rod_2"]));
  });

  it("requires a new comparison if a formerly unknown pick now names a feature", () => {
    const run = (features: readonly FeatureJson[]) => ({
      list: { features },
      rebuild: runtime.partStudio().rebuild({ features }, { leaveOut: true }),
    });
    const one = custom("Custom", written("part", bodyOf("Rod_1")));
    const prepared = prepareComparison(run([one]));
    expect(changesSince(prepared, run([...sizes("1 mm"), ...rods, one]))).toBeNull();
  });

  it("names the features a size reaches, and the parts they made", () => {
    expect(compared([...sizes("10 mm"), ...rods], [...sizes("10 mm"), ...rods])).toEqual(nothing);
    expect(compared([...sizes("10 mm"), ...rods], [...sizes("12 mm"), ...rods])).toEqual({
      features: ["V_a", "Rod_1"],
      gone: ["Rod_1"],
      made: ["Rod_1"],
    });
    // Through another variable, too.
    const [a] = sizes("10 mm");
    const both = (first: FeatureJson) => [first, size("b", "2 * #a"), ...rods];
    expect(compared(both(a!), both(size("a", "12 mm"))).features).toEqual([
      "V_a",
      "V_b",
      "Rod_1",
      "Rod_2",
    ]);
    // Another way to write the same size, and another name, change nothing after them.
    const renamed = rods.map((one) => ({ ...one, name: `${one.name} again` }));
    expect(compared([...sizes("10 mm"), ...rods], [...sizes("1 cm"), ...renamed])).toEqual({
      ...nothing,
      features: ["V_a"],
    });
  });

  it("tells a part that moved or is gone from one that looks like it", () => {
    const pair = (x: number) => [
      sketch("One", circle("one", [x, 0], 5)),
      extrude("Rod_1", "One", "10 mm"),
      sketch("Two", circle("two", [40, 0], 5)),
      extrude("Rod_2", "Two", "10 mm"),
    ];
    expect(compared(pair(0), pair(1))).toEqual({
      features: ["One", "Rod_1"],
      gone: ["Rod_1"],
      made: ["Rod_1"],
    });
    expect(compared(pair(0), pair(0).slice(2))).toEqual({ ...nothing, gone: ["Rod_1"] });
    expect(compared(pair(0).slice(0, 2), pair(0))).toEqual({
      features: ["Two", "Rod_2"],
      gone: [],
      made: ["Rod_2"],
    });
    // Two of the same in one place: one of them went.
    const twice = [...pair(0), extrude("Rod_3", "Two", "10 mm")];
    expect(compared(twice, pair(0)).gone).toHaveLength(1);
  });

  it("doesn't pass on what a feature has no use for", () => {
    // The rod's axis is a line that stays while the other one moves.
    const lines = (x: number) => [
      sketch("Lines", line("still", [0, 20], [0, 30]), line("moves", [x, 20], [x, 30])),
      sketch("One", circle("one", [20, 0], 5)),
      extrude("Rod_1", "One", "10 mm"),
      feature("Around", "circularPattern", [
        choice("patternType", "PatternType", "PART"),
        written("entities", bodyOf("Rod_1")),
        picks("axis", curve("Lines", "still")),
        amount("angle", "90 deg"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("equalSpace", false),
      ]),
    ];
    expect(compared(lines(5), lines(6)).features).toEqual(["Lines"]);
  });

  it("counts a feature that was left out as changed when what it uses is", () => {
    const swept = made("SWEPT_BODY", "BODY", "Rod_1/opExtrude", from(curve("One", "one")));
    const with_ = (one: FeatureJson) => (a: string, b?: string) => [...sizes(a, b), ...rods, one];
    const reach = (one: FeatureJson, a: string, b?: string) =>
      compared(with_(one)("10 mm"), with_(one)(a, b)).features.includes("X");
    // By its name, in a packed pick, and by a variable it reads.
    for (const uses of [
      written("part", bodyOf("Rod_1")),
      picks("part", swept),
      amount("wide", "#a + 1 mm"),
    ]) {
      const more = [uses, written("other", bodyOf("One"))];
      expect(reach(custom("X", ...more), "12 mm")).toBe(true);
      expect(reach(custom("X", ...more), "10 mm", "25 mm")).toBe(false);
    }
    // One that doesn't say what it uses can use anything. An import can't: it comes from elsewhere.
    expect(reach(custom("X", amount("wide", "3 mm")), "12 mm")).toBe(true);
    expect(reach(custom("X"), "10 mm", "25 mm")).toBe(true);
    expect(reach(custom("X"), "10 mm")).toBe(false);
    expect(reach(feature("X", "importDerived", []), "12 mm")).toBe(false);
    // Nor does one say it that cuts all there is, or whose pick can't be read.
    const all = [written("part", bodyOf("Rod_2")), flag("defaultScope", true)];
    expect(reach(custom("X", ...all), "12 mm")).toBe(true);
    const torn = written("part", 'qCompressed(1.0,"&nonsense",id)');
    expect(reach(custom("X", torn, written("other", bodyOf("Rod_2"))), "12 mm")).toBe(true);
    // One that was edited is another.
    const other = custom("X", written("part", bodyOf("Rod_2")), amount("wide", "4 mm"));
    const plain = custom("X", written("part", bodyOf("Rod_2")), amount("wide", "3 mm"));
    expect(compared(with_(plain)("10 mm"), with_(other)("10 mm")).features).toEqual(["X"]);
  });

  it("follows a part that others changed before it was used, and features that were left out", () => {
    const hole = (radius: number) => [
      sketch("Dot", circle("dot", [40, 0], radius)),
      extrude("Hole", "Dot", "50 mm", true),
    ];
    const part = (radius: number, ...rest: FeatureJson[]) => [
      ...sizes("10 mm"),
      ...rods,
      ...hole(radius),
      ...rest,
    ];
    const onTwo = custom("X", written("part", bodyOf("Rod_2")));
    const onOne = custom("Y", written("part", bodyOf("Rod_1")));
    // Rod_2 is still said to be made by its extrude, but has another hole.
    expect(compared(part(1, onTwo, onOne), part(2, onTwo, onOne)).features).toEqual([
      "Dot",
      "Hole",
      "X",
    ]);
    // What the first of these made of the rod isn't known, nor then what the second one found.
    const first = custom("First", written("part", bodyOf("Rod_1")), amount("wide", "#b"));
    const second = custom("Second", written("part", bodyOf("Rod_1")));
    const onFirst = custom("Third", written("part", bodyOf("First")));
    const chain = [first, second, onFirst];
    expect(
      compared(
        [...sizes("10 mm"), ...rods, ...chain],
        [...sizes("10 mm", "25 mm"), ...rods, ...chain],
      ).features,
    ).toEqual(["V_b", "Rod_2", "First", "Second", "Third"]);
  });

  it("sees a curve that is wider between the same ends", () => {
    const oval = (minor: number) => [
      feature(
        "One",
        "newSketch",
        [written("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')],
        {
          btType: "BTMSketch-151",
          entities: [
            {
              btType: "BTMSketchCurve-4",
              entityId: "oval",
              isConstruction: false,
              geometry: {
                btType: "BTCurveGeometryEllipse-1189",
                radius: 0.01,
                minorRadius: minor / 1000,
                xCenter: 0,
                yCenter: 0,
                xDir: 1,
                yDir: 0,
              },
            },
          ],
          constraints: [],
        },
      ),
      extrude("Rod_1", "One", "10 mm"),
      custom("X", written("part", bodyOf("Rod_1"))),
    ];
    expect(compared(oval(3), oval(6))).toEqual({
      features: ["One", "Rod_1", "X"],
      gone: ["Rod_1"],
      made: ["Rod_1"],
    });
  });

  it("counts whatever another one that was left out may have done to the same part before", () => {
    const on = (id: string, rod: string, wide: string) =>
      custom(id, written("part", bodyOf(rod)), amount("wide", wide));
    const both = (...rest: FeatureJson[]) => [...sizes("10 mm"), ...rods, ...rest];
    const [first, second] = [on("First", "Rod_1", "1 mm"), on("Second", "Rod_1", "1 mm")];
    const reach = (...now: FeatureJson[]) => compared(both(first, second), both(...now)).features;
    expect(reach(first, second)).toEqual([]);
    expect(reach(on("First", "Rod_1", "2 mm"), second)).toEqual(["First", "Second"]);
    expect(reach(second)).toEqual(["Second"]);
    expect(reach({ ...first, suppressed: true }, second)).toEqual(["First", "Second"]);
    expect(reach(second, first)).toEqual(["Second", "First"]);
    expect(reach(on("First", "Rod_2", "1 mm"), second)).toEqual(["First", "Second"]);
    // On another part it's nothing to the second one.
    const other = on("First", "Rod_2", "1 mm");
    expect(
      compared(both(other, second), both(on("First", "Rod_2", "2 mm"), second)).features,
    ).toEqual(["First"]);
  });

  it("takes a pick that can find anything for one that does", () => {
    const more = written("part", bodyOf("Rod_2"));
    const reach = (one: FeatureJson) =>
      compared(
        [...sizes("10 mm"), ...rods, one],
        [...sizes("12 mm"), ...rods, one],
      ).features.includes("X");
    expect(reach(custom("X", more))).toBe(false);
    expect(reach(custom("X", more, written("rest", "qEverything(EntityType.BODY)")))).toBe(true);
    const transient = { btType: "BTMIndividualQuery-138", deterministicIds: ["JHD"] };
    expect(
      reach(
        custom("X", more, {
          btType: "BTMParameterQueryList-148",
          parameterId: "rest",
          queries: [transient],
        }),
      ),
    ).toBe(true);
    const swept = made("SWEPT_BODY", "BODY", "Rod_1/opExtrude", from(curve("One", "one")));
    const spaced = packed(swept).replace("qCompressed(1.0,", "qCompressed( 1.0, ");
    expect(reach(custom("X", more, written("rest", spaced)))).toBe(true);
    // Someone's feature can take another one's id as a text. A choice that is called like one isn't that.
    const text = { btType: "BTMParameterString-149", parameterId: "target", value: "Rod_1" };
    expect(reach(custom("X", more, text))).toBe(true);
    expect(reach(custom("X", more, { ...choice("note", "Text", "Rod_1") }))).toBe(false);
  });

  it("tells which of two parts in one place is gone", () => {
    const pair = (depth: string) => [
      sketch("One", circle("one", [0, 0], 5)),
      extrude("Rod_1", "One", depth),
      extrude("Rod_2", "One", "10 mm"),
    ];
    expect(compared(pair("10 mm"), pair("12 mm"))).toEqual({
      features: ["Rod_1"],
      gone: ["Rod_1"],
      made: ["Rod_1"],
    });
  });

  it("tells a text from a number in a variable", () => {
    const set = (type: string, id: string, value: ParameterJson) =>
      feature("V_n", "assignVariable", [
        choice("mode", "VariableMode", "ASSIGNED"),
        choice("variableType", "VariableType", type),
        { btType: "BTMParameterString-149", parameterId: "name", value: "n" },
        { ...value, parameterId: id },
      ]);
    const uses = custom("X", amount("count", "#n"), written("part", bodyOf("Rod_2")));
    const with_ = (one: FeatureJson) => [...sizes("10 mm"), ...rods, one, uses];
    const number = with_(set("NUMBER", "numberValue", amount("", "10")));
    const text = with_(set("ANY", "anyValue", amount("", '"10"')));
    expect(compared(number, text).features).toEqual(["V_n", "X"]);
  });

  it("goes by the curves of a sketch that are used, not by the outline of the face it's on", () => {
    // A block that gets longer, and a circle on its side that stays where it was.
    const block = (length: number) => [
      sketch(
        "One",
        line("s0", [0, 0], [length, 0]),
        line("s1", [length, 0], [length, 20]),
        line("s2", [length, 20], [0, 20]),
        line("s3", [0, 20], [0, 0]),
      ),
      extrude("Block", "One", "10 mm"),
      feature(
        "Side",
        "newSketch",
        [written("sketchPlane", 'qCapEntity(makeId("Block"), CapType.END, EntityType.FACE)')],
        { btType: "BTMSketch-151", entities: [circle("spot", [10, 10], 2)], constraints: [] },
      ),
      custom("Belt", picks("around", curve("Side", "spot"))),
      custom("Plate", written("face", 'qCreatedBy(makeId("Side"), EntityType.FACE)')),
    ];
    expect(compared(block(40), block(50)).features).toEqual(["One", "Block", "Side", "Plate"]);
  });

  it("sees a surface that faces the other way", () => {
    const wall = (...ends: [[number, number], [number, number]]) => [
      sketch("One", line("base", ...ends)),
      feature("Wall", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SURFACE"),
        choice("surfaceOperationType", "NewSurfaceOperationType", "NEW"),
        picks("surfaceEntities", curve("One", "base")),
        choice("endBound", "BoundingType", "BLIND"),
        amount("depth", "10 mm"),
      ]),
      custom("X", written("part", bodyOf("Wall"))),
    ];
    const there = compared(wall([0, 0], [30, 0]), wall([30, 0], [0, 0]));
    expect(there).toEqual({ features: ["One", "Wall", "X"], gone: ["Wall"], made: ["Wall"] });
  });

  it("follows a variable that is not set here to all that would read it", () => {
    const list = (value: string) => [
      size("a", value),
      ...rods.slice(0, 2),
      custom("X", written("part", bodyOf("Rod_1"))),
      custom("Y", amount("wide", "#b"), written("part", bodyOf("One"))),
    ];
    expect(compared(list("3 widgets"), list("4 widgets")).features).toEqual(["V_a", "Rod_1", "X"]);
  });

  it("follows what may have been done to a part to both halves of it", () => {
    const split = (wide: string, x: number) => [
      sketch("One", circle("one", [0, 0], 5)),
      extrude("Rod_1", "One", "10 mm"),
      custom("First", written("part", bodyOf("Rod_1")), amount("wide", wide)),
      sketch(
        "Slot",
        line("l0", [-1, -9], [1, -9]),
        line("l1", [1, -9], [1, 9]),
        line("l2", [1, 9], [-1, 9]),
        line("l3", [-1, 9], [-1, -9]),
      ),
      extrude("Cut", "Slot", "10 mm", true),
      custom(
        "Second",
        written(
          "part",
          `qContainsPoint(qCreatedBy(makeId("Rod_1"), EntityType.BODY), vector(${x}, 0, 5) * millimeter)`,
        ),
      ),
    ];
    for (const x of [-3, 3])
      expect(compared(split("1 mm", x), split("2 mm", x)).features).toEqual(["First", "Second"]);
  });

  it("sees two picks that find each other's geometry", () => {
    const lines = (from_: number, to: number) => [
      sketch("One", line("from", [from_, 0], [from_, 9]), line("to", [to, 0], [to, 9])),
      custom("X", picks("from", curve("One", "from")), picks("to", curve("One", "to"))),
    ];
    expect(compared(lines(0, 20), lines(20, 0)).features).toEqual(["One", "X"]);
  });

  it("sees a mate connector that points the other way", () => {
    const connector = (flipped: boolean) => [
      ...sizes("10 mm"),
      ...rods,
      feature("Mate", "mateConnector", [
        choice("originType", "OriginCreationType", "ON_ENTITY"),
        written("originQuery", 'qCapEntity(makeId("Rod_1"), CapType.END, EntityType.FACE)'),
        choice("entityInferenceType", "EntityInferenceType", "CENTROID"),
        flag("flipPrimary", flipped),
        written("ownerPart", bodyOf("Rod_1")),
      ]),
      custom("X", written("at", bodyOf("Mate"))),
    ];
    expect(compared(connector(false), connector(true)).features).toEqual(["Mate", "X"]);
  });

  it("sees two that exchange their places, though all of it together looks the same", () => {
    const cap = (id: string) => `qCapEntity(makeId("${id}"), CapType.END, EntityType.FACE)`;
    const boss = (id: string, x: number) => [
      feature(`${id}Sketch`, "newSketch", [written("sketchPlane", cap("Disc"))], {
        btType: "BTMSketch-151",
        entities: [circle("round", [x, 0], 3)],
        constraints: [],
      }),
      feature(id, "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "ADD"),
        regionsOf(`${id}Sketch`),
        choice("endBound", "BoundingType", "BLIND"),
        amount("depth", "5 mm"),
        flag("defaultScope", false),
        written("booleanScope", bodyOf("Disc")),
      ]),
    ];
    const pair = (x: number) => [
      sketch("One", circle("one", [0, 0], 20)),
      extrude("Disc", "One", "5 mm"),
      ...boss("Left", -x),
      ...boss("Right", x),
      custom("X", written("face", cap("Left"))),
    ];
    const swapped = compared(pair(10), pair(-10));
    expect(swapped.features).toEqual(["LeftSketch", "Left", "RightSketch", "Right", "X"]);
    expect(swapped.made).toEqual([]);
  });

  it("follows what may have been done to a part to a copy of it", () => {
    const copied = (wide: string) => [
      sketch("One", circle("one", [20, 0], 5)),
      extrude("Rod_1", "One", "10 mm"),
      custom("First", written("part", bodyOf("Rod_1")), amount("wide", wide)),
      sketch("Lines", line("up", [0, 0], [0, 9])),
      feature("Around", "circularPattern", [
        choice("patternType", "PatternType", "PART"),
        written("entities", bodyOf("Rod_1")),
        picks("axis", curve("Lines", "up")),
        amount("angle", "180 deg"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("equalSpace", false),
      ]),
      custom("Second", written("part", bodyOf("Around"))),
    ];
    expect(compared(copied("1 mm"), copied("2 mm")).features).toEqual(["First", "Second"]);
  });

  it("looks at each pick, also beside one that finds anything", () => {
    const lines = (first: string, second: string) => [
      sketch("One", line(first, [0, 0], [0, 9]), line(second, [20, 0], [20, 9])),
      custom("X", picks("at", curve("One", "a")), written("rest", "qEverything(EntityType.BODY)")),
    ];
    expect(compared(lines("a", "b"), lines("b", "a")).features).toEqual(["One", "X"]);
  });

  it("sees what a picked body of any kind is", () => {
    const wire = (length: number) => [
      sketch("One", line("only", [0, 0], [0, length])),
      custom("X", written("body", bodyOf("One"))),
    ];
    expect(compared(wire(9), wire(18)).features).toEqual(["One", "X"]);
    const plane = (offset: string) => [
      feature("Plane", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        written("entities", 'qCreatedBy(makeId("Top"), EntityType.FACE)'),
        amount("offset", offset),
        flag("oppositeDirection", false),
      ]),
      custom("X", written("body", bodyOf("Plane"))),
    ];
    expect(compared(plane("1 mm"), plane("2 mm")).features).toEqual(["Plane", "X"]);
  });

  it("sees a mate connector's axes by its vertex, too", () => {
    const connector = (flipped: boolean) => [
      ...sizes("10 mm"),
      ...rods,
      feature("Mate", "mateConnector", [
        choice("originType", "OriginCreationType", "ON_ENTITY"),
        written("originQuery", 'qCapEntity(makeId("Rod_1"), CapType.END, EntityType.FACE)'),
        choice("entityInferenceType", "EntityInferenceType", "CENTROID"),
        flag("flipPrimary", flipped),
        written("ownerPart", bodyOf("Rod_1")),
      ]),
      custom("X", written("at", 'qCreatedBy(makeId("Mate"), EntityType.VERTEX)')),
    ];
    expect(compared(connector(false), connector(true)).features).toEqual(["Mate", "X"]);
  });

  it("counts a variable that is set again to what it was", () => {
    const again = (a: string) => [
      size("a", a),
      size("b", "#a"),
      { ...size("b", "#a * 1"), featureId: "V_again" },
    ];
    expect(compared(again("1 mm"), again("2 mm")).features).toEqual(["V_a", "V_b", "V_again"]);
  });

  it("sees a spline that bends otherwise in one place", () => {
    const wave = (height: number, last = 0) => [
      sketch(
        "One",
        {
          btType: "BTMSketchCurveSegment-155",
          entityId: "wave",
          isConstruction: false,
          startParam: 0,
          endParam: 1,
          geometry: {
            btType: "BTCurveGeometryControlPointSpline-2197",
            degree: 3,
            isPeriodic: false,
            isRational: false,
            controlPointCount: 30,
            // Many, so that one of them bends only a short piece near the start.
            controlPoints: Array.from({ length: 30 }, (_, i) => [
              (i * 100) / 29 / 1000,
              (i === 1 ? height : i === 28 ? last : 0) / 1000,
            ]).flat(),
            knots: [0, 0, 0, ...Array.from({ length: 28 }, (_, i) => i / 27), 1, 1, 1],
          },
        },
        line("right", [100, 0], [100, -10]),
        line("down", [100, -10], [0, -10]),
        line("left", [0, -10], [0, 0]),
      ),
      extrude("Bar", "One", "10 mm"),
      custom("X", written("part", bodyOf("Bar"))),
    ];
    const all = { features: ["One", "Bar", "X"], gone: ["Bar"], made: ["Bar"] };
    expect(compared(wave(2), wave(8))).toEqual(all);
    // The other way round at both ends it is as long, with its middle where it was.
    expect(compared(wave(2, -2), wave(-2, 2))).toEqual(all);
  });

  it("follows a part through features that were left out one on the other", () => {
    const list = (radius: string) => [
      ...sizes("10 mm"),
      ...rods,
      custom("Boss", written("part", bodyOf("Rod_1"))),
      custom(
        "Round",
        written("edges", 'qCreatedBy(makeId("Boss"), EntityType.EDGE)'),
        amount("r", radius),
      ),
      custom("X", written("part", bodyOf("Rod_1"))),
      custom("Y", written("part", bodyOf("Rod_2"))),
    ];
    expect(compared(list("1 mm"), list("2 mm")).features).toEqual(["Round", "X"]);
  });

  it("counts one that was left out and has another place", () => {
    const [one, rod, two, other] = rods;
    const mark = custom("X", written("part", bodyOf("Rod_1")));
    const there = compared(
      [...sizes("10 mm"), one!, rod!, mark, two!, other!],
      [...sizes("10 mm"), one!, rod!, two!, other!, mark],
    );
    expect(there.features).toEqual(["X"]);
  });

  it("goes by what a feature is, not by the name someone gave theirs", () => {
    const list = (radius: string, name: string) => [
      ...sizes("10 mm"),
      ...rods,
      { ...custom("Boss", written("part", bodyOf("Rod_1"))), featureType: name },
      custom(
        "Round",
        written("edges", 'qCreatedBy(makeId("Boss"), EntityType.EDGE)'),
        amount("r", radius),
      ),
      custom("X", written("part", bodyOf("Rod_1"))),
    ];
    for (const name of ["boss", "newSketch", "importDerived"])
      expect(compared(list("1 mm", name), list("2 mm", name)).features).toEqual(["Round", "X"]);
    const silent = (a: string) => [
      ...sizes(a),
      ...rods,
      { ...custom("X"), featureType: "importDerived" },
    ];
    expect(compared(silent("10 mm"), silent("12 mm")).features).toContain("X");
  });

  it("follows a part that was never built to all that use it", () => {
    const list = (radius: string) => [
      custom("Height", { btType: "BTMParameterString-149", parameterId: "name", value: "a" }),
      ...rods.slice(0, 2),
      custom(
        "Round",
        written("edges", 'qCreatedBy(makeId("Rod_1"), EntityType.EDGE)'),
        amount("r", radius),
      ),
      custom("X", written("part", bodyOf("Rod_1"))),
      custom("Y", written("sketch", bodyOf("One"))),
    ];
    expect(compared(list("1 mm"), list("2 mm")).features).toEqual(["Round", "X"]);
  });

  it("counts one that says nothing when a part may be another by something left out before", () => {
    const list = (wide: string) => [
      ...sizes("10 mm"),
      ...rods,
      custom("First", written("part", bodyOf("Rod_1")), amount("wide", wide)),
      custom("Silent"),
    ];
    expect(compared(list("1 mm"), list("2 mm")).features).toEqual(["First", "Silent"]);
    const box = (wide: string) => [custom("Box", amount("wide", wide)), custom("Silent")];
    expect(compared(box("1 mm"), box("2 mm")).features).toEqual(["Box", "Silent"]);
  });

  it("sees a line that is only for construction now", () => {
    const list = (isConstruction: boolean) => [
      sketch("One", { ...line("only", [0, 0], [0, 9]), isConstruction }),
      custom("X", picks("at", curve("One", "only"))),
    ];
    expect(compared(list(false), list(true)).features).toEqual(["One", "X"]);
  });
});

// A failed pattern consumes only the directed line, and an untrimmed split an
// infinite plane. Moving either still matters, as do bounds for a custom feature.
it("distinguishes extending a pattern axis from moving or reversing it", () => {
  const pattern = (end: number, x = 0, start = 0, namespace = "") => [
    feature("Missing", "importDerived", []),
    sketch("Axis", line("a", [x, start], [x, end])),
    feature(
      "Pattern",
      "circularPattern",
      [
        choice("patternType", "PatternType", "PART"),
        written("entities", bodyOf("Missing")),
        picks("axis", curve("Axis", "a")),
        amount("angle", "90 deg"),
        { ...amount("instanceCount", "2"), isInteger: true },
      ],
      { namespace },
    ),
  ];
  const changed = (a: FeatureJson[], b: FeatureJson[]) =>
    compared(a, b).features.includes("Pattern");
  expect(changed(pattern(10), pattern(20))).toBe(false);
  expect(changed(pattern(10), pattern(10, 0, -10))).toBe(false);
  expect(changed(pattern(10), pattern(20, 0, -10))).toBe(false);
  expect(changed(pattern(10), pattern(-10))).toBe(true);
  expect(changed(pattern(10), pattern(10, 1))).toBe(true);
  expect(
    changed(
      pattern(10, 0, 0, "d0123456789abcdef01234567::v1::m2"),
      pattern(20, 0, 0, "d0123456789abcdef01234567::v1::m2"),
    ),
  ).toBe(true);
});

it("compares a split plane by orientation and offset only for an untrimmed split", () => {
  const split = (size: number, trimmed: boolean | string = false, offset = 0, reversed = false) => [
    feature("Missing", "importDerived", []),
    feature("Base", "cPlane", [
      choice("cplaneType", "CPlaneType", "OFFSET"),
      written("entities", 'qCreatedBy(makeId("Top"), EntityType.FACE)'),
      amount("offset", offset + " mm"),
      flag("oppositeDirection", false),
    ]),
    feature(
      "Marks",
      "newSketch",
      [written("sketchPlane", 'qCreatedBy(makeId("Base"), EntityType.FACE)')],
      {
        btType: "BTMSketch-151",
        entities: [
          [0, 0],
          [size, 0],
          [0, size],
        ].map(([x, y], i) => ({
          btType: "BTMSketchPoint-158",
          entityId: "p" + i,
          isConstruction: true,
          x: x! / 1000,
          y: y! / 1000,
        })),
        constraints: [],
      },
    ),
    feature("Plane", "cPlane", [
      choice("cplaneType", "CPlaneType", "THREE_POINT"),
      written(
        "entities",
        ...(reversed ? [0, 2, 1] : [0, 1, 2]).map(
          (i) => 'sketchEntityQuery(makeId("Marks"), EntityType.VERTEX, "p' + i + '")',
        ),
      ),
    ]),
    feature("Split", "splitPart", [
      choice("splitType", "SplitType", "PART"),
      written("targets", bodyOf("Missing")),
      written("tool", 'qCreatedBy(makeId("Plane"), EntityType.FACE)'),
      { ...flag("useTrimmed", false), value: trimmed },
    ]),
  ];
  expect(compared(split(10), split(50)).features).toEqual(["Marks", "Plane"]);
  expect(compared(split(10), split(10, false, 2)).features).toContain("Split");
  expect(compared(split(10), split(10, false, 0, true)).features).toContain("Split");
  expect(compared(split(10, "true"), split(50, "true")).features).toContain("Split");
  expect(compared(split(10, true), split(50, true)).features).toContain("Split");
});

// A cut can name a body that a later addition absorbs. Comparing the temporary
// id to finished parts loses it. A split, a deleted target or two different
// paths to the same numbered body must not certify the cut.
describe("the finished part of a cut", () => {
  const scoped = (id: string, operation: "ADD" | "REMOVE", target: string, x: number) => [
    sketch(id + "Profile", circle("round", [x, 0], operation === "REMOVE" ? 1 : 5)),
    feature(id, "extrude", [
      choice("bodyType", "ExtendedToolBodyType", "SOLID"),
      choice("operationType", "NewBodyOperationType", operation),
      regionsOf(id + "Profile"),
      choice("endBound", "BoundingType", "BLIND"),
      amount("depth", operation === "REMOVE" ? "#depth" : "10 mm"),
      flag("defaultScope", false),
      written("booleanScope", bodyOf(target)),
    ]),
  ];
  const plate = (depth: string) => [
    size("depth", depth),
    sketch("Base", circle("round", [0, 0], 5)),
    extrude("Plate", "Base", "10 mm"),
  ];
  const build = (features: FeatureJson[]) => {
    const rebuild = runtime.partStudio().rebuild({ features }, { leaveOut: true });
    expect(rebuild.leftOut).toEqual([]);
    return { list: { features }, rebuild };
  };
  const run = (depth: string, ...later: FeatureJson[]) =>
    build([...plate(depth), ...scoped("Drill", "REMOVE", "Plate", 0), ...later]);
  const targets = (before: ReturnType<typeof run>, after: ReturnType<typeof run>) => {
    const changes = changesBetween(before, after);
    expect(changesSince(structuredClone(prepareComparison(before)), after)).toEqual(changes);
    expect(changes.changedInputs.has("Drill")).toBe(true);
    expect(changes.sameCuts.has("Drill")).toBe(false);
    return changes.cutTargets.get("Drill");
  };

  it("follows a drilled plate through two additions in both rebuilds", () => {
    const additions = (id: string) => [
      ...scoped(id, "ADD", "Plate", 8),
      ...scoped("Tip", "ADD", id, 16),
    ];
    const before = run("2 mm", ...additions("Tab"));
    const after = run("3 mm", ...additions("Tab"));
    const final = before.rebuild.find(before.list.features.length, bodyOf("Tip"));
    expect(final).toHaveLength(1);
    expect(final).not.toEqual(before.rebuild.find(3, bodyOf("Plate")));
    expect(targets(before, after)).toEqual(new Set(final));
    expect(targets(before, run("3 mm", ...additions("Other")))).toBeUndefined();
  });

  const split = feature("Split", "splitPart", [
    choice("splitType", "SplitType", "PART"),
    written("targets", bodyOf("Plate")),
    written("tool", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
    flag("useTrimmed", false),
  ]);

  // If the plate was already split at the cut, both halves are explicit
  // targets in their own right, even though one kept the plate's id.
  it("checks both halves of a plate split before drilling", () => {
    const drilled = (depth: string) =>
      build([...plate(depth), split, ...scoped("Drill", "REMOVE", "Plate", 0)]);
    const before = drilled("2 mm");
    const halves = before.rebuild.find(4, bodyOf("Plate"));
    expect(halves).toHaveLength(2);
    expect(targets(before, drilled("3 mm"))).toEqual(new Set(halves));
  });

  it("requires one surviving solid on both sides, even when a split keeps the old id", () => {
    const drop = feature("Drop", "deleteBodies", [written("entities", bodyOf("Plate"))]);
    for (const end of [split, drop]) {
      expect(targets(run("2 mm", end), run("3 mm", end))).toBeUndefined();
      expect(targets(run("2 mm"), run("3 mm", end))).toBeUndefined();
    }
  });
});
