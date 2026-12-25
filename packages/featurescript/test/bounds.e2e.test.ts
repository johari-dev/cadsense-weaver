import { describe, expect, it } from "vite-plus/test";
import type { FeatureJson, ParameterJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * Extrudes that end at something, and other things an agent ran into while drawing a mechanism.
 *
 * Ways this goes wrong: the extrude is as long as something else says (a plane on the other side, a
 * face it only partly lands on, the offset taken the wrong way); a surface comes out facing a way
 * nobody knows; a limit here is told as an error of Onshape's; a cut that made no new part stops
 * what is built on it, or a pick that's really wrong no longer does.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuild = (features: readonly FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  const last = run.features.at(-1)!;
  const why = last.fault?.message ?? last.exceptions.map((one) => one.message).join() ?? "";
  return { why: why || (last.statusEnum ?? ""), volumes: solidVolumes(run) };
};
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const sketch = (id: string, plane: string, entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [written("sketchPlane", plane)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string, operation: string, ...more: readonly ParameterJson[]) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    regionsOf(`${id}_sketch`),
    ...more,
  ]);
const blind = (depth: string) => [
  choice("endBound", "BoundingType", "BLIND"),
  amount("depth", depth),
];
const rectangle = (x: number, y: number, w: number, h: number) => [
  line("front", [x, y], [x + w, y]),
  line("right", [x + w, y], [x + w, y + h]),
  line("back", [x + w, y + h], [x, y + h]),
  line("left", [x, y + h], [x, y]),
];
const plane = (id: string, offset: string, below = false) =>
  feature(id, "cPlane", [
    choice("cplaneType", "CPlaneType", "OFFSET"),
    written("entities", TOP),
    amount("offset", offset),
    flag("oppositeDirection", below),
  ]);
const on = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.FACE)`;
/** A block 40 x 40 x 30 at the origin. */
const block = [
  sketch("Block_sketch", TOP, rectangle(0, 0, 40, 40)),
  extrude("Block", "NEW", ...blind("30 mm")),
];
const blockTop = 'qCapEntity(makeId("Block"), CapType.END, EntityType.FACE)';
const PIN = Math.PI * 25;

describe("what an extrude goes up to", () => {
  /** A pin of radius 5 at x, from `from` up to a face; what it came to, or why it stopped. */
  const pin = (
    before: readonly FeatureJson[],
    from: string,
    x: number,
    ...bound: ParameterJson[]
  ) => {
    const { why, volumes } = rebuild([
      ...before,
      sketch("Pin_sketch", from, [circle("c", [x, 20], 5)]),
      extrude("Pin", "NEW", ...bound),
    ]);
    return why || volumes.at(-1)! / PIN;
  };
  const upTo = (face: string, ...more: ParameterJson[]) => [
    choice("endBound", "BoundingType", "UP_TO_SURFACE"),
    written("endBoundEntityFace", face),
    ...more,
  ];

  it("goes up to a plane, wherever it is beside the sketch, and keeps the offset's way", () => {
    const high = [plane("High", "25 mm")];
    expect(pin(high, TOP, 700, ...upTo(on("High")))).toBeCloseTo(25, 9);
    const offset = (opposite: boolean) =>
      pin(
        high,
        TOP,
        0,
        ...upTo(
          on("High"),
          flag("hasOffset", true),
          amount("offsetDistance", "4 mm"),
          flag("offsetOppositeDirection", opposite),
        ),
      );
    // Away from the plane unless told otherwise.
    expect(offset(false)).toBeCloseTo(21, 9);
    expect(offset(true)).toBeCloseTo(29, 9);
    const down = [plane("Low", "15 mm", true)];
    expect(pin(down, TOP, 0, ...upTo(on("Low"), flag("oppositeDirection", true)))).toBeCloseTo(
      15,
      9,
    );
    // Both ways at once.
    expect(
      pin(
        [...high, ...down],
        TOP,
        0,
        ...upTo(
          on("High"),
          flag("hasSecondDirection", true),
          choice("secondDirectionBound", "BoundingType", "UP_TO_SURFACE"),
          written("secondDirectionBoundEntityFace", on("Low")),
          flag("secondDirectionOppositeDirection", true),
        ),
      ),
    ).toBeCloseTo(40, 9);
  });

  it("gives a second end that goes the same way its offset the same way too", () => {
    // From a plane at 10 mm up to 30 mm: the start is 2 mm nearer the sketch, or 2 mm past the plane.
    for (const down of [false, true])
      for (const [into, length] of [
        [false, 22],
        [true, 18],
      ] as const)
        expect(
          pin(
            [plane("Near", "10 mm", down)],
            TOP,
            0,
            choice("endBound", "BoundingType", "BLIND"),
            amount("depth", "30 mm"),
            flag("oppositeDirection", down),
            flag("hasSecondDirection", true),
            choice("secondDirectionBound", "BoundingType", "UP_TO_SURFACE"),
            written("secondDirectionBoundEntityFace", on("Near")),
            flag("secondDirectionOppositeDirection", down),
            flag("hasSecondDirectionOffset", true),
            amount("secondDirectionOffsetDistance", "2 mm"),
            flag("secondDirectionOffsetOppositeDirection", into),
          ),
          `${down ? "down" : "up"}, ${into ? "into" : "away"}`,
        ).toBeCloseTo(length, 9);
  });

  it("goes up to a corner's height, a face all of it lands on, and a part", () => {
    const corner = `qContainsPoint(qCreatedBy(makeId("Block"), EntityType.VERTEX), vector(0, 0, 30) * millimeter)`;
    expect(
      pin(
        block,
        TOP,
        100,
        choice("endBound", "BoundingType", "UP_TO_VERTEX"),
        written("endBoundEntityVertex", corner),
      ),
    ).toBeCloseTo(30, 9);
    const above = [...block, plane("Above", "50 mm")];
    expect(
      pin(above, on("Above"), 20, ...upTo(blockTop, flag("oppositeDirection", true))),
    ).toBeCloseTo(20, 9);
    expect(
      pin(
        above,
        on("Above"),
        20,
        choice("endBound", "BoundingType", "UP_TO_BODY"),
        flag("oppositeDirection", true),
        written("endBoundEntityBody", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
      ),
    ).toBeCloseTo(20, 9);
  });

  it("stops where what it would end at isn't certain, and says what to do", () => {
    // Beside the face, and half on it.
    for (const x of [100, 40])
      expect(pin(block, TOP, x, ...upTo(blockTop))).toMatch(/would miss the face/);
    // A pin so small beside the other that its landing hardly shows: it's over a hole.
    const holed = [
      sketch("Wide_sketch", TOP, rectangle(-200, -200, 400, 400)),
      extrude("Wide", "NEW", ...blind("30 mm")),
      plane("Above", "50 mm"),
      sketch("Hole_sketch", on("Above"), [circle("c", [180, 180], 5)]),
      extrude(
        "Hole",
        "REMOVE",
        ...blind("30 mm"),
        flag("oppositeDirection", true),
        flag("defaultScope", true),
      ),
      sketch("Pins_sketch", on("Above"), [circle("a", [0, 0], 160), circle("b", [180, 180], 0.1)]),
    ];
    for (const bound of ["UP_TO_NEXT", "UP_TO_BODY"])
      expect(
        rebuild([
          ...holed,
          extrude(
            "Pins",
            "NEW",
            choice("endBound", "BoundingType", bound),
            flag("oppositeDirection", true),
            written("endBoundEntityBody", 'qCreatedBy(makeId("Wide"), EntityType.BODY)'),
          ),
        ]).why,
        bound,
      ).toMatch(/whole profile lands on flat faces/);
    // Two terraces 0.2 micrometers apart, each with a pin above it.
    const terraces = [
      sketch("Wide_sketch", TOP, rectangle(0, 0, 100, 40)),
      extrude("Wide", "NEW", ...blind("29.9998 mm")),
      sketch("Step_sketch", TOP, rectangle(0, 0, 40, 40)),
      extrude("Step", "ADD", ...blind("30 mm"), flag("defaultScope", true)),
      sketch("Gap_sketch", TOP, rectangle(35, -5, 20, 50)),
      extrude(
        "Gap",
        "NEW",
        ...blind("50 mm"),
        flag("startOffset", true),
        choice("startOffsetBound", "StartOffsetType", "BLIND"),
        amount("startOffsetDistance", "20 mm"),
        flag("startOffsetOppositeDirection", false),
      ),
      feature("Cut", "booleanBodies", [
        choice("operationType", "BooleanOperationType", "SUBTRACTION"),
        written("tools", 'qCreatedBy(makeId("Gap"), EntityType.BODY)'),
        written("targets", 'qCreatedBy(makeId("Wide"), EntityType.BODY)'),
        flag("keepTools", false),
      ]),
      plane("Above", "50 mm"),
    ];
    const onto = (...at: number[]) =>
      rebuild([
        ...terraces,
        sketch(
          "Pins_sketch",
          on("Above"),
          at.map((x) => circle(`c${x}`, [x, 20], 5)),
        ),
        extrude(
          "Pins",
          "NEW",
          choice("endBound", "BoundingType", "UP_TO_BODY"),
          flag("oppositeDirection", true),
          written("endBoundEntityBody", 'qCreatedBy(makeId("Wide"), EntityType.BODY)'),
        ),
      ]);
    expect(onto(15).volumes.at(-1)! / PIN).toBeCloseTo(20, 9);
    expect(onto(80).volumes.at(-1)! / PIN).toBeCloseTo(20.0002, 7);
    expect(onto(15, 80).why).toMatch(/whole profile lands on flat faces/);
    // A roof that slopes by 0.5 micrometers under the pin.
    const roof = [
      sketch("Block_sketch", 'qCreatedBy(makeId("Front"), EntityType.FACE)', [
        line("front", [0, 0], [40, 0]),
        line("right", [40, 0], [40, 29.998]),
        line("back", [40, 29.998], [0, 30]),
        line("left", [0, 30], [0, 0]),
      ]),
      extrude("Block", "NEW", ...blind("40 mm")),
      plane("Above", "50 mm"),
      sketch("Pin_sketch", on("Above"), rectangle(15, -25, 10, 10)),
    ];
    for (const bound of ["UP_TO_BODY", "UP_TO_NEXT"])
      expect(
        rebuild([
          ...roof,
          extrude(
            "Pin",
            "NEW",
            choice("endBound", "BoundingType", bound),
            flag("oppositeDirection", true),
            written("endBoundEntityBody", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
          ),
        ]).why,
      ).toMatch(/whole profile lands on flat faces/);
    // A plane that tilts by a millionth, ten meters from where it's measured.
    const tilted = [
      sketch("Tilt_sketch", 'qCreatedBy(makeId("Front"), EntityType.FACE)', [
        line("slope", [0, 10], [10000, 9.99]),
      ]),
      feature("Tilt", "cPlane", [
        choice("cplaneType", "CPlaneType", "LINE_ANGLE"),
        written(
          "entities",
          'sketchEntityQuery(makeId("Tilt_sketch"), EntityType.EDGE, "slope")',
          on("Front"),
        ),
        amount("angle", "90 deg"),
      ]),
    ];
    expect(pin(tilted, TOP, 9000, ...upTo(on("Tilt")))).toMatch(/square to the way/);
    // Behind it, along it, and round.
    expect(pin([plane("Low", "15 mm", true)], TOP, 0, ...upTo(on("Low")))).toMatch(
      /isn't ahead of the sketch/,
    );
    const side = `qContainsPoint(qCreatedBy(makeId("Block"), EntityType.FACE), vector(40, 20, 15) * millimeter)`;
    expect(pin(block, TOP, 100, ...upTo(side))).toMatch(/flat faces and planes square to the way/);
  });
});

describe("limits that are this engine's own", () => {
  it("says it can't extrude curves, instead of failing like Onshape", () => {
    const { why } = rebuild([
      sketch("Path", TOP, [line("a", [0, 0], [40, 0]), line("b", [40, 0], [40, 30])]),
      feature("Wall", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SURFACE"),
        choice("surfaceOperationType", "NewSurfaceOperationType", "NEW"),
        written("surfaceEntities", 'qCreatedBy(makeId("Path"), EntityType.EDGE)'),
        ...blind("10 mm"),
      ]),
    ]);
    expect(why).toMatch(/curves into a surface is not supported locally/);
  });
});

describe("a cut that made no new part", () => {
  const cut = [
    ...block,
    sketch("Tool_sketch", TOP, rectangle(10, 10, 5, 5)),
    extrude("Tool", "NEW", ...blind("30 mm")),
    feature("Cut", "booleanBodies", [
      choice("operationType", "BooleanOperationType", "SUBTRACTION"),
      written("tools", 'qCreatedBy(makeId("Tool"), EntityType.BODY)'),
      written("targets", 'qCreatedBy(makeId("Block"), EntityType.BODY)'),
      flag("keepTools", false),
    ]),
  ];
  const drop = (query: string) =>
    rebuild([...cut, feature("Drop", "deleteBodies", [written("entities", query)])]);

  it("adds nothing to a pick of several parts, and is no pick by itself", () => {
    const parts = (...ids: string[]) =>
      `qUnion([${ids.map((id) => `qCreatedBy(makeId("${id}"), EntityType.BODY)`).join(", ")}])`;
    expect(drop(parts("Block", "Cut"))).toEqual({ why: "", volumes: [] });
    expect(drop(parts("Cut")).why).toMatch(/finds nothing/);
    // A cut that did make parts, which are gone.
    const halved = [
      ...block,
      sketch("Tool_sketch", TOP, rectangle(18, -5, 4, 50)),
      extrude("Tool", "NEW", ...blind("30 mm")),
      cut.at(-1)!,
      feature("Clear", "deleteBodies", [written("entities", parts("Cut"))]),
      sketch("Pin_sketch", TOP, [circle("c", [100, 0], 5)]),
      extrude("Pin", "NEW", ...blind("10 mm")),
    ];
    expect(rebuild(halved)).toEqual({ why: "", volumes: [expect.closeTo(PIN * 10, 6)] });
    expect(
      rebuild([
        ...halved,
        feature("Drop", "deleteBodies", [written("entities", parts("Pin", "Cut"))]),
      ]).why,
    ).toMatch(/finds nothing/);
    // The tool is gone, and a feature that isn't there was never one.
    for (const gone of ["Tool", "Cat"])
      expect(drop(parts("Block", gone)).why).toMatch(/finds nothing/);
  });
});
