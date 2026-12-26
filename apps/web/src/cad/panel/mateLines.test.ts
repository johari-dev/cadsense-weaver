import type { CadAssembly, CadAssemblyPiece, CadMateFeature, CadMates } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { findingsOf, linesOfPart } from "./mateLines";

// How it could go wrong. Saying too much: "no mate" where nobody knows, a mate that works although Onshape did not
// say so, the wrong one of two modules that share a mate's id. Saying too little: a broken mate, a joint of
// something the part is fastened to. A mark that is always there, because patterns or an assembly without any mate
// count as trouble.

const piece = (path: string, more: Partial<CadAssemblyPiece> = {}): CadAssemblyPiece => ({
  path: path.split(" "),
  name: `${path.split(" ").at(-1)!} <1>`,
  kind: "part",
  state: "shown",
  isHidden: false,
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  shape: { source: 0, partId: "JHD" },
  ...more,
});
const group = (path: string) => piece(path, { kind: "group", shape: null });
const PIECES = [
  piece("Base"),
  piece("Upright"),
  piece("Shaft"),
  piece("Arm"),
  piece("Hand"),
  group("Left"),
  piece("Left Wheel"),
  piece("Left Fork"),
  group("Right"),
  piece("Right Wheel"),
  piece("Right Fork"),
  piece("Battery"),
];
type Kind = Extract<CadMateFeature, { readonly _tag: "mate" }>["kind"];
const mate = (
  name: string,
  kind: Kind,
  sides: readonly [string, string],
  more: Partial<Pick<CadMateFeature, "state" | "isOff" | "owner">> = {},
): CadMateFeature => {
  const { owner = [] } = more;
  const end = (side: string) => ({
    // As the server writes it: the origin of a module has the path of the module.
    path: side === "" ? owner : [...owner, ...side.split(" ")],
    frame: null,
  });
  return {
    _tag: "mate",
    owner,
    id: name,
    name,
    kind,
    isOff: false,
    state: "ok",
    ends: [end(sides[0]), end(sides[1])],
    ...more,
  };
};
const ARM = [
  mate("Fastened 1", "fastened", ["Upright", "Base"]),
  mate("Arm pivot", "revolute", ["Shaft", "Upright"]),
  mate("Fastened 2", "fastened", ["Arm", "Shaft"]),
  mate("Fastened 3", "fastened", ["Hand", "Arm"]),
];
const assemblyWith = (
  features: ReadonlyArray<CadMateFeature> | null,
  more: Partial<CadMates> = {},
) =>
  ({
    pieces: PIECES,
    ...(features !== null && {
      mates: {
        features,
        patterns: [],
        fixed: [["Base"]],
        notKnown: { owners: [], fixed: [], unread: 0 },
        ...more,
      },
    }),
  }) as unknown as CadAssembly;
/** Without the keys, which only tell lines apart. */
const linesOf = (assembly: CadAssembly, id: string) => {
  const lines = linesOfPart(
    assembly,
    assembly.pieces.find(({ path }) => path.join(" ") === id)!,
  );
  expect(new Set(lines.map(({ key }) => key)).size).toBe(lines.length);
  return lines.map(({ key: _, ...line }) => line);
};

it("says what the whole body of a part turns on, and what is held with it", () => {
  expect(linesOf(assemblyWith(ARM), "Hand")).toEqual([
    {
      _tag: "joint",
      kind: "revolute",
      to: { _tag: "piece", name: "Upright" },
      names: ["Arm pivot"],
      isSure: true,
      ids: ["Base", "Upright"],
    },
    { _tag: "held", ids: ["Shaft", "Arm"], isSure: true },
  ]);
  expect(linesOf(assemblyWith(ARM), "Base").map(({ _tag }) => _tag)).toEqual([
    "joint",
    "held",
    "fixed",
  ]);
});

it("does not call a mate sound that Onshape says nothing of", () => {
  const features = [
    mate("Arm pivot", "revolute", ["Shaft", "Upright"], { state: "unknown" }),
    mate("Fastened 2", "fastened", ["Arm", "Shaft"], { state: "unknown" }),
  ];
  expect(linesOf(assemblyWith(features), "Arm")).toMatchObject([
    { _tag: "joint", isSure: false },
    { _tag: "held", isSure: false },
  ]);
});

it("names what is broken first, and what Onshape warns about", () => {
  const features = [
    ...ARM,
    mate("Hand slide", "slider", ["Hand", "Base"], { state: "broken" }),
    mate("Hand stop", "planar", ["Hand", "Base"], { state: "warning" }),
    mate("Off", "slider", ["Hand", "Base"], { state: "broken", isOff: true }),
  ];
  expect(linesOf(assemblyWith(features), "Hand").slice(0, 2)).toEqual([
    { _tag: "trouble", state: "broken", names: ["Hand slide"], ids: ["Base"] },
    { _tag: "trouble", state: "warning", names: ["Hand stop"], ids: ["Base"] },
  ]);
});

it("keeps two copies of a module apart, whose mates have the same id", () => {
  const inside = (owner: string) => mate("Roll", "revolute", ["Wheel", "Fork"], { owner: [owner] });
  const [line, ...others] = linesOf(assemblyWith([inside("Left"), inside("Right")]), "Right Wheel");
  expect(others).toEqual([]);
  expect(line).toMatchObject({ _tag: "joint", names: ["Roll"], ids: ["Right Fork"] });
});

it("says no mate only when that is known", () => {
  expect(linesOf(assemblyWith(ARM), "Battery")).toEqual([{ _tag: "no-mate" }]);
  expect(linesOf(assemblyWith(null), "Battery")).toEqual([{ _tag: "not-read" }]);
  const unread = { notKnown: { owners: [[]], fixed: [], unread: 1 } };
  expect(linesOf(assemblyWith(ARM, unread), "Battery")).toEqual([{ _tag: "not-known" }]);
  const pattern = {
    owner: [],
    id: "P",
    name: "P",
    isOff: false,
    state: "ok" as const,
    from: [{ seed: ["Arm"], copies: [["Battery"]] }],
  };
  expect(linesOf(assemblyWith(ARM, { patterns: [pattern] }), "Battery")).toEqual([
    { _tag: "not-known" },
  ]);
  const off = mate("Off", "fastened", ["Battery", "Base"], { isOff: true });
  expect(linesOf(assemblyWith([...ARM, off]), "Battery")).toEqual([{ _tag: "resting" }]);
  const odd = {
    _tag: "other" as const,
    owner: [],
    id: "T",
    name: "Tangent 1",
    isOff: false,
    state: "ok" as const,
    type: "mateTangent",
    names: [["Battery"], ["Base"]],
  };
  expect(linesOf(assemblyWith([...ARM, odd]), "Battery")).toEqual([{ _tag: "not-known" }]);
});

it("points to the group around a part when only that one has a mate", () => {
  const features = [...ARM, mate("Module", "fastened", ["Left", "Base"])];
  expect(linesOf(assemblyWith(features), "Left Wheel")).toEqual([{ _tag: "around", name: "Left" }]);
});

it("names the origin, and what Weaver does not list", () => {
  const features = [
    mate("To origin", "slider", ["Battery", ""]),
    mate("To sketch", "ball", ["Battery", "Sketch"]),
  ];
  expect(linesOf(assemblyWith(features), "Battery")).toMatchObject([
    { to: { _tag: "origin" }, ids: [] },
    { to: { _tag: "unlisted" }, ids: [] },
  ]);
});

it("puts mates that do the same between the same two in one line", () => {
  const twice = [...ARM, mate("Arm pivot 2", "revolute", ["Upright", "Shaft"])];
  expect(linesOf(assemblyWith(twice), "Arm")[0]).toMatchObject({
    names: ["Arm pivot", "Arm pivot 2"],
  });
});

it("says nothing about one that is switched off", () => {
  const pieces = PIECES.map((one) =>
    one.path[0] === "Battery" ? { ...one, state: "suppressed" as const } : one,
  );
  expect(linesOf({ ...assemblyWith(ARM), pieces }, "Battery")).toEqual([]);
});

it("finds what needs a look, with the parts to light up", () => {
  const module = [
    mate("Module left", "fastened", ["Left", "Base"]),
    mate("Module right", "fastened", ["Right", "Base"], { state: "broken" }),
  ];
  expect(findingsOf(assemblyWith([...ARM, ...module]))).toEqual({
    toLookAt: 3,
    findings: [
      {
        _tag: "broken",
        names: ["Module right"],
        count: 1,
        ids: ["Base", "Right Wheel", "Right Fork"],
      },
      { _tag: "no-mate", names: ["Battery"], count: 1, ids: ["Battery"] },
      { _tag: "resting", names: ["Right"], count: 1, ids: ["Right Wheel", "Right Fork"] },
    ],
  });
});

it("raises no mark for patterns, for an assembly without mates, or for one that was not read", () => {
  const pattern = {
    owner: [],
    id: "P",
    name: "P",
    isOff: false,
    state: "ok" as const,
    from: [{ seed: ["Arm"], copies: [["Battery"], ["Left"], ["Right"]] }],
  };
  expect(findingsOf(assemblyWith(ARM, { patterns: [pattern] }))).toMatchObject({
    toLookAt: 0,
    findings: [{ _tag: "not-known" }],
  });
  expect(findingsOf(assemblyWith([], { fixed: [] })).toLookAt).toBe(0);
  expect(findingsOf(assemblyWith(null))).toEqual({ toLookAt: 0, findings: [] });
});

it("counts several of one part as one, names only a few, and leaves out what is gone", () => {
  const bolts = [1, 2, 3].map((at) => piece(`b${at}`, { name: `Bolt <${at}>` }));
  const others = Array.from({ length: 7 }, (_, at) => piece(`Part${at}`));
  const gone = piece("Gone", { state: "lost" });
  const pieces = [...PIECES.slice(0, 5), ...bolts, ...others, gone];
  const assembly = { ...assemblyWith(ARM), pieces };
  const { toLookAt, findings } = findingsOf(assembly);
  expect(toLookAt).toBe(1);
  expect(findings[0]).toMatchObject({
    names: ["3 × Bolt", "Part0", "Part1", "Part2", "Part3"],
    count: 8,
  });
  expect(linesOf(assembly, "Gone")).toEqual([]);
});

it("does not say of a part what is only known of the group around it", () => {
  const roll = mate("Roll", "fastened", ["Wheel", "Sketch"], { owner: ["Left"] });
  const assembly = assemblyWith([...ARM, roll]);
  expect(findingsOf(assembly).findings[0]).toMatchObject({ names: ["Left", "Right", "Battery"] });
  expect(linesOf(assembly, "Left Wheel")).toEqual([
    { _tag: "attached", to: { _tag: "unlisted" }, names: ["Roll"], isSure: true, ids: [] },
  ]);
  expect(linesOf(assembly, "Left Fork")).toEqual([{ _tag: "not-known" }]);
});

it("does not take a module's own origin for the module", () => {
  const broken = mate("Roll", "revolute", ["Wheel", ""], { owner: ["Left"], state: "broken" });
  const { findings } = findingsOf(assemblyWith([...ARM, broken]));
  expect(findings[0]).toMatchObject({ _tag: "broken", ids: ["Left Wheel"] });
  const sound = mate("Roll", "revolute", ["Wheel", ""], { owner: ["Left"] });
  expect(linesOf(assemblyWith([...ARM, sound]), "Left Fork")).toEqual([{ _tag: "not-known" }]);
});

it("tells the same part of two modules apart", () => {
  const features = [
    mate("Left roll", "revolute", ["Base", "Left Wheel"]),
    mate("Right roll", "revolute", ["Base", "Right Wheel"]),
  ];
  expect(linesOf(assemblyWith(features), "Base")).toMatchObject([
    { to: { name: "Left / Wheel" }, ids: ["Left Wheel"] },
    { to: { name: "Right / Wheel" }, ids: ["Right Wheel"] },
    { _tag: "fixed" },
  ]);
});

it("lights up a whole group that a mate names", () => {
  const features = [mate("Swing", "revolute", ["Battery", "Left"])];
  expect(linesOf(assemblyWith(features), "Battery")).toMatchObject([
    { to: { name: "Left" }, ids: ["Left Wheel", "Left Fork"] },
  ]);
});

it("does not count a part that is gone as held", () => {
  const pieces = PIECES.map((one) =>
    one.path[0] === "Hand" ? { ...one, state: "lost" as const, shape: null } : one,
  );
  const lines = linesOf({ ...assemblyWith(ARM), pieces }, "Arm");
  expect(lines.at(-1)).toMatchObject({ _tag: "held", ids: ["Shaft"] });
});

it("says of a part that is fastened to the origin just that", () => {
  const features = [mate("Fastened 9", "fastened", ["Battery", ""], { state: "unknown" })];
  expect(linesOf(assemblyWith(features), "Battery")).toEqual([
    { _tag: "attached", to: { _tag: "origin" }, names: ["Fastened 9"], isSure: false, ids: [] },
  ]);
});

it("holds nothing through a part that is gone", () => {
  const pieces = PIECES.map((one) =>
    one.path[0] === "Arm" ? { ...one, state: "lost" as const, shape: null } : one,
  );
  const assembly = { ...assemblyWith(ARM), pieces };
  // The hand was held to it, and it to the shaft that turns.
  expect(linesOf(assembly, "Hand")).toEqual([{ _tag: "resting" }]);
  expect(linesOf(assembly, "Shaft").map(({ _tag }) => _tag)).toEqual(["joint"]);
});

it("names as many groups as it takes to tell two parts apart", () => {
  const pieces = [
    ...PIECES,
    ...["Left", "Right"].flatMap((side) => [group(`${side} Mount`), piece(`${side} Mount Bolt`)]),
  ];
  const features = ["Left", "Right"].map((side) =>
    mate(`${side} pin`, "revolute", ["Base", `${side} Mount Bolt`]),
  );
  expect(linesOf({ ...assemblyWith(features), pieces }, "Base")).toMatchObject([
    { to: { name: "Left / Mount / Bolt" } },
    { to: { name: "Right / Mount / Bolt" } },
    { _tag: "fixed" },
  ]);
});

it("says of a part that is fastened to its module's origin whose origin that is", () => {
  const roll = mate("Roll", "fastened", ["Wheel", ""], { owner: ["Left"] });
  expect(linesOf(assemblyWith([...ARM, roll]), "Left Wheel")).toMatchObject([
    { _tag: "attached", to: { _tag: "group-origin", name: "Left" }, ids: [] },
  ]);
});
