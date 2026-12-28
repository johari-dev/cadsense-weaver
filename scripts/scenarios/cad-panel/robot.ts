/**
 * A made-up robot for the local Onshape: plates and bars from a few Part Studios of its own, motors from
 * another document at a fixed version, and the bracket, which is the one part of it that can be edited.
 */
import type { FakeCopy } from "../../../apps/server/src/cad/batch/FakeOnshape.testkit.ts";
import { syntheticGlb } from "../../../apps/server/src/cad/models/syntheticTessellation.ts";

const id = (digits: string) => digits.repeat(24 / digits.length);
/** The document that the motors come from, and its version in the robot. */
const SHOP = { documentId: id("5"), versionId: id("6"), microversionId: id("8") } as const;
export const ROBOT_TAB = { id: id("a"), name: "Practice robot" } as const;
const PART = "PART";

type Point = readonly [x: number, y: number, z: number];
/** A flat outline with a round hole in the middle, made as thick as `size` says, around the origin. */
interface Shape {
  readonly name: string;
  readonly size: Point;
  /** Of its corners. Half of its size makes it round. */
  readonly radius: number;
  readonly hole?: number;
  readonly color: Point;
}
const [ALU, DARK, RED, GREEN, BLUE, STEEL]: ReadonlyArray<Point> = [
  [184, 192, 204],
  [70, 74, 84],
  [168, 44, 44],
  [70, 138, 92],
  [52, 96, 168],
  [150, 158, 170],
] as const;
/** What each Part Studio makes, by its tab. Lengths in meters. */
const HARDWARE = [
  "Washer",
  "Spacer",
  "Roller",
  "Bushing",
  "Shaft",
  "Nut",
  "Collar",
  "Bearing",
  "Hub",
];
const SHAPES: Readonly<Record<string, Shape>> = {
  [id("b1")]: { name: "Frame rail", size: [0.64, 0.05, 0.05], radius: 0.004, color: ALU! },
  [id("b2")]: {
    name: "Belly pan",
    size: [0.6, 0.6, 0.004],
    radius: 0.03,
    hole: 0.12,
    color: STEEL!,
  },
  [id("b3")]: {
    name: "Upright",
    size: [0.56, 0.12, 0.006],
    radius: 0.03,
    hole: 0.035,
    color: ALU!,
  },
  [id("b4")]: {
    name: "Arm plate",
    size: [0.52, 0.09, 0.008],
    radius: 0.044,
    hole: 0.028,
    color: GREEN!,
  },
  [id("b5")]: { name: "Bumper", size: [0.81, 0.08, 0.11], radius: 0.016, color: RED! },
  [id("b6")]: { name: "Cross tube", size: [0.29, 0.05, 0.03], radius: 0.004, color: ALU! },
  [id("b7")]: { name: "Battery", size: [0.18, 0.078, 0.165], radius: 0.01, color: DARK! },
  [id("b8")]: {
    name: "Bolt",
    size: [0.009, 0.009, 0.005],
    radius: 0.0045,
    hole: 0.002,
    color: STEEL!,
  },
};
const HARDWARE_SHAPES: Readonly<Record<string, Shape>> = Object.fromEntries(
  HARDWARE.map((name, n) => {
    const diameter = 0.012 + n * 0.0006;
    return [
      id(`f${n}`),
      {
        name,
        size: [diameter, diameter, 0.003 + n * 0.001],
        radius: diameter / 2,
        hole: 0.003,
        color: n % 2 ? STEEL! : DARK!,
      } satisfies Shape,
    ];
  }),
);
/** Where a teammate would copy it from: the shop's workspace, which can change any time. */
export const GAS_SPRING_LINK = `https://cad.onshape.com/documents/${SHOP.documentId}/w/${id("4")}/e/${id("c9")}`;
/** What the shop's document has. */
const BOUGHT: Readonly<Record<string, Shape>> = {
  /** On nobody's robot yet. */
  [id("c9")]: { name: "Gas spring", size: [0.26, 0.022, 0.022], radius: 0.011, color: STEEL! },
  [id("c1")]: {
    name: "Drive motor",
    size: [0.06, 0.06, 0.1],
    radius: 0.03,
    hole: 0.006,
    color: BLUE!,
  },
  [id("c2")]: { name: "Wheel", size: [0.1, 0.1, 0.04], radius: 0.05, hole: 0.012, color: DARK! },
};
/** As a large imported part: Onshape has no level of detail ready, and only draws it by tolerance. */
const UNPREPARED = "Arm plate";
/** Its faces are here at once, and its edges can take minutes. */
const SLOW_EDGES = "Bumper";
const SLOW_EDGES_MS = 3 * 60_000;
const NO_SUCH_LEVEL = {
  moreInfoUrl: "",
  code: 0,
  message: "Could not find requested precomputed level of detail.",
  status: 404,
};
const tabOf = (name: string) =>
  Object.entries({ ...SHAPES, ...HARDWARE_SHAPES, ...BOUGHT }).find(
    ([, shape]) => shape.name === name,
  )![0];

const CORNER_STEPS = 12;
/** What Onshape would say about the faces and edges of a shape. */
const tessellationOf = ({ name, size, radius, hole = 0, color }: Shape) => {
  const [x, y, z] = [size[0] / 2 - radius, size[1] / 2 - radius, size[2] / 2];
  const steps = Array.from({ length: 4 * CORNER_STEPS }, (_, at) => at);
  const angleAt = (at: number) => ((at + 0.5) / steps.length) * 2 * Math.PI;
  const outer = steps.map((at) => {
    const [cos, sin] = [Math.cos(angleAt(at)), Math.sin(angleAt(at))];
    return [Math.sign(cos) * x + cos * radius, Math.sign(sin) * y + sin * radius] as const;
  });
  const inner = steps.map(
    (at) => [Math.cos(angleAt(at)) * hole, Math.sin(angleAt(at)) * hole] as const,
  );
  const facetPoints: Array<{ x: number; y: number; z: number }> = [];
  const pointAt = ([px, py]: readonly [number, number], pz: number) =>
    facetPoints.push({ x: px, y: py, z: pz }) - 1;
  const vector = (nx: number, ny: number, nz: number) => ({ x: nx, y: ny, z: nz });
  /** A face for each side of the outline, and the two flat ones between it and the hole. */
  const strip = (
    corners: (at: number) => readonly [number, number, number, number],
    normal: (at: number) => ReturnType<typeof vector>,
  ) =>
    steps.flatMap((at) => {
      const [a, b, c, d] = corners(at);
      return [
        { indices: [a, b, c], normals: [normal(at), normal(at + 1), normal(at + 1)] },
        { indices: [a, c, d], normals: [normal(at), normal(at + 1), normal(at)] },
      ];
    });
  const next = (at: number) => (at + 1) % steps.length;
  const cap = (pz: number) => {
    const isTop = pz > 0;
    return strip(
      (at) => {
        const [from, to] = isTop ? [at, next(at)] : [next(at), at];
        return [
          pointAt(outer[from]!, pz),
          pointAt(outer[to]!, pz),
          pointAt(inner[to]!, pz),
          pointAt(inner[from]!, pz),
        ];
      },
      () => vector(0, 0, isTop ? 1 : -1),
    );
  };
  const wall = (ring: typeof outer, isOut: boolean) =>
    strip(
      (at) => {
        const [from, to] = isOut ? [at, next(at)] : [next(at), at];
        return [
          pointAt(ring[from]!, -z),
          pointAt(ring[to]!, -z),
          pointAt(ring[to]!, z),
          pointAt(ring[from]!, z),
        ];
      },
      (at) => {
        const angle = angleAt(isOut ? at : steps.length - at);
        const side = isOut ? 1 : -1;
        return vector(side * Math.cos(angle), side * Math.sin(angle), 0);
      },
    );
  const facets = [cap(z), cap(-z), wall(outer, true), ...(hole > 0 ? [wall(inner, false)] : [])];
  const appearance = { color: Buffer.from(color).toString("base64") };
  const ringAt = (ring: typeof outer, pz: number) =>
    [...ring, ring[0]!].map(([px, py]) =>
      vector(Math.fround(px), Math.fround(py), Math.fround(pz)),
    );
  const rings = [outer, ...(hole > 0 ? [inner] : [])].flatMap((ring) =>
    [z, -z].map((pz) => ringAt(ring, pz)),
  );
  return {
    faces: {
      facetPoints,
      bodies: [
        {
          id: PART,
          name,
          appearance,
          faces: facets.map((some, at) => ({ id: `F${at}`, facets: some, appearance: null })),
        },
      ],
    },
    edges: {
      errorEnum: "NO_ERROR",
      bodies: [{ id: PART, edges: rings.map((vertices, at) => ({ id: `E${at}`, vertices })) }],
    },
  };
};

/** By the axes that the part's own three then point along, and where its middle goes. Row by row. */
const placed = (at: Point, x: Point = [1, 0, 0], y: Point = [0, 1, 0]) => {
  const z = [
    x[1] * y[2] - x[2] * y[1],
    x[2] * y[0] - x[0] * y[2],
    x[0] * y[1] - x[1] * y[0],
  ] as const;
  return [0, 1, 2].flatMap((row) => [x[row]!, y[row]!, z[row]!, at[row]!]).concat([0, 0, 0, 1]);
};
const ALONG_Y = [
  [0, 1, 0],
  [-1, 0, 0],
] as const;
/** Standing up, with the thickness to the side. */
const UPRIGHT = [
  [0, 0, 1],
  [0, 1, 0],
] as const;

interface Piece {
  readonly name: string;
  readonly place: ReadonlyArray<number>;
  readonly onLift?: boolean;
}
/** Of the robot, by the group it is in. `bolts` is how many small parts it has beside those. */
const piecesOf = (
  bolts: number,
  lift: boolean,
  small: boolean,
): Readonly<Record<string, ReadonlyArray<Piece>>> => {
  const sides = [-1, 1] as const;
  const lean = (0.42 * Math.PI) / 2;
  const [cos, sin] = [Math.cos(lean), Math.sin(lean)];
  return {
    Drivetrain: [
      ...sides.map((side) => ({ name: "Frame rail", place: placed([0, side * 0.295, 0.07]) })),
      ...sides.map((side) => ({
        name: "Frame rail",
        place: placed([side * 0.295, 0, 0.07], ...ALONG_Y),
      })),
      { name: "Belly pan", place: placed([0, 0, 0.055]) },
      ...sides.flatMap((x) =>
        sides.flatMap((y) => [
          { name: "Wheel", place: placed([x * 0.25, y * 0.25, 0.05], [0, 0, 1], [0, 1, 0]) },
          { name: "Drive motor", place: placed([x * 0.25, y * 0.25, 0.14]) },
        ]),
      ),
    ],
    Bumpers: [
      ...sides.map((side) => ({ name: "Bumper", place: placed([0, side * 0.36, 0.1]) })),
      ...sides.map((side) => ({
        name: "Bumper",
        place: placed([side * 0.36, 0, 0.1], ...ALONG_Y),
      })),
    ],
    Tower: [
      ...sides.map((side) => ({
        name: "Upright",
        place: placed([side * 0.15, -0.15, 0.36], ...UPRIGHT),
      })),
      ...[0.13, 0.33].map((z) => ({ name: "Cross tube", place: placed([0, -0.15, z]) })),
      // In the small assembly the same tube braces the plates at their fixed lower ends.
      small
        ? { name: "Cross tube", place: placed([0, -0.05, 0.085]) }
        : lift
          ? { name: "Cross tube", place: placed([0, -0.05, 0.115]), onLift: true }
          : { name: "Cross tube", place: placed([0, -0.15, 0.56]) },
      ...sides.map((side) => ({
        name: "Bracket",
        place: small
          ? placed([side * 0.21, -0.05, 0.1])
          : placed([side * 0.21, -0.05, lift ? 0.14 : 0.2], ...UPRIGHT),
      })),
    ],
    Arm: sides.map((side) => ({
      name: "Arm plate",
      place: placed(
        [side * 0.09, -0.15 + cos * 0.2, 0.6 + sin * 0.2],
        [0, cos, sin],
        [0, -sin, cos],
      ),
    })),
    Electronics: [{ name: "Battery", place: placed([0, 0.13, 0.14]) }],
    Bolts: Array.from({ length: bolts }, (_, at) => ({
      name: lift ? (HARDWARE[at % 10] ?? "Bolt") : "Bolt",
      place: placed([
        ((at % 32) - 15.5) * 0.019,
        (Math.floor(at / 32) % 2 === 0 ? -1 : 1) * (0.275 + Math.floor(at / 64) * 0.012),
        lift ? 0.1 + Math.floor(at / 64) * 0.015 : 0.085,
      ]),
    })),
  };
};

/** The bracket lives in the document's first tab, which is served as in every other document. */
export interface RobotBracket {
  readonly documentId: string;
  readonly tab: string;
  readonly partId: string;
}

export const makeRobot = (
  bracket: RobotBracket,
  bolts = 24,
  hasBracket = true,
  lift?: "full" | "nested" | "flat",
) => {
  const flat = lift === "flat";
  const small = flat || lift === "nested";
  const shapes = lift
    ? {
        ...SHAPES,
        ...HARDWARE_SHAPES,
        [id("b6")]: { ...SHAPES[id("b6")]!, size: [0.42, 0.05, 0.03] as const },
      }
    : SHAPES;
  let isBatteryMoved = false;
  let withheld: string | null = null;
  let isSlow = false;
  const groups = Object.entries(piecesOf(bolts, !!lift, small))
    .map(([group, pieces]) => {
      const on = pieces.filter(({ name }) => hasBracket || name !== "Bracket");
      return [group, on] as const;
    })
    .filter(([, pieces]) => pieces.length > 0);
  /** The whole assembly as Onshape describes it at one version of the document. */
  const definition = (
    microversionId: string,
    more: ReadonlyArray<FakeCopy>,
    liftHeight: number,
  ) => {
    const own = (elementId: string) => ({
      documentId: bracket.documentId,
      documentMicroversion: microversionId,
      elementId,
      configuration: "default",
      fullConfiguration: "default",
    });
    const counts = new Map<string, number>();
    const occurrences: Array<object> = [];
    const parts = groups.map(([group, pieces], at) => {
      const groupId = `G${at}`;
      if (!flat) occurrences.push({ path: [groupId], transform: placed([0, 0, 0]), hidden: false });
      const instances = pieces.map(({ name, place, onLift }, index) => {
        const count = (counts.get(name) ?? 0) + 1;
        counts.set(name, count);
        const instance = flat ? `${groupId}P${index}` : `P${index}`;
        const isBracket = name === "Bracket";
        const isMoved = name === "Battery" && isBatteryMoved;
        const transform = onLift
          ? place.with(11, place[11]! + liftHeight / 1000)
          : isMoved
            ? place.with(7, place[7]! - 0.09)
            : place;
        occurrences.push({
          path: flat ? [instance] : [groupId, instance],
          transform,
          hidden: false,
          ...(small && { fixed: true }),
        });
        const tab = isBracket ? bracket.tab : tabOf(name);
        const from =
          tab in BOUGHT
            ? {
                ...own(tab),
                documentId: SHOP.documentId,
                documentMicroversion: SHOP.microversionId,
                documentVersion: SHOP.versionId,
              }
            : own(tab);
        return {
          ...from,
          id: instance,
          name: `${isBracket && lift ? "Lift plate" : name} <${count}>`,
          type: "Part",
          suppressed: false,
          partId: isBracket ? bracket.partId : PART,
        };
      });
      return { group, tab: id(`d${at}`), instances };
    });
    return {
      rootAssembly: {
        ...own(ROBOT_TAB.id),
        ...(small && { features: [], patterns: [] }),
        instances: [
          ...(flat
            ? parts.flatMap(({ instances }) => instances)
            : parts.map(({ group, tab }, at) => ({
                ...own(tab),
                id: `G${at}`,
                name: `${group} <1>`,
                type: "Assembly",
                suppressed: false,
              }))),
          // What the app put on it.
          ...more.map(({ id: instance, partId, source }, at) => ({
            ...own(source?.elementId ?? bracket.tab),
            ...(source?.versionId && {
              documentId: source.documentId,
              documentMicroversion: SHOP.microversionId,
              documentVersion: source.versionId,
            }),
            id: instance,
            name: `${partId} <${more.slice(0, at + 1).filter((one) => one.partId === partId).length}>`,
            type: "Part",
            suppressed: false,
            partId,
          })),
        ],
        occurrences: [
          ...occurrences,
          ...more.map(({ id: instance, transform }) => ({
            path: [instance],
            transform,
            hidden: false,
          })),
        ],
      },
      subAssemblies: flat
        ? []
        : parts.map(({ tab, instances }) => ({
            ...own(tab),
            instances,
            ...(small && { features: [], patterns: [] }),
          })),
    };
  };

  const shapeOf = (tab: string) => shapes[tab] ?? BOUGHT[tab];
  return {
    definition,
    /** Somebody moves the battery 90 mm to the front, in Onshape. */
    moveBattery: () => void (isBatteryMoved = true),
    /** The tabs beside the bracket's. */
    tabs: [
      { ...ROBOT_TAB, elementType: "ASSEMBLY" },
      ...Object.entries(shapes).map(([tab, { name }]) => ({
        id: tab,
        name,
        elementType: "PARTSTUDIO",
        // Nobody ever changes them.
        microversionId: tab,
      })),
    ],
    /** From now on Onshape lists the parts of this name and gives no shape for them, or gives it again. */
    withhold: (name: string | null) => void (withheld = name),
    countOf: (name: string) =>
      groups.flatMap(([, pieces]) => pieces).filter((piece) => piece.name === name).length,
    /** From now on the edges of the bumpers take minutes, or no time again. */
    slowEdges: (slow: boolean) => void (isSlow = slow),
    /** How long Onshape works on this, in milliseconds. */
    delayOf: (path: string) =>
      isSlow && path.endsWith(`/e/${tabOf(SLOW_EDGES)}/tessellatededges`) ? SLOW_EDGES_MS : 0,
    /** Onshape's answer about one of these parts, null for any other path. `level` is the level of detail. */
    answerTo: (path: string, level: string | null) => {
      // The shop's versions, of which the first comes with every document, and the newest one's tabs.
      if (path === `/documents/d/${SHOP.documentId}/versions`)
        return {
          json: [
            [id("7"), "Start", ""],
            [SHOP.versionId, "V4", id("7")],
          ].map(([id, name, parent], at) => ({
            id,
            name,
            parent,
            microversion: at === 0 ? id! : SHOP.microversionId,
            createdAt: `2026-03-1${at}T19:12:28.000+00:00`,
          })),
        };
      if (path === `/documents/d/${SHOP.documentId}/v/${SHOP.versionId}/elements`)
        return {
          json: Object.entries(BOUGHT).map(([id, { name }]) => ({
            id,
            name,
            elementType: "PARTSTUDIO",
          })),
        };
      const tab = /\/e\/([0-9a-f]{24})(?:\/|$)/.exec(path)?.[1];
      const isShape = path.endsWith("/gltf") || path.endsWith("/tessellatededges");
      // The editable lift, like the arm plate, must be built by tolerance.
      if (lift && tab === bracket.tab && isShape && level !== null)
        return { json: NO_SUCH_LEVEL, status: 404 };
      const shape = tab === undefined ? undefined : shapeOf(tab);
      if (shape === undefined) return null;
      if (isShape && (shape.name === withheld || (level !== null && shape.name === UNPREPARED)))
        return { json: NO_SUCH_LEVEL, status: 404 };
      if (path.endsWith("/gltf")) return { glb: syntheticGlb(tessellationOf(shape).faces) };
      if (path.endsWith("/tessellatededges")) return { json: tessellationOf(shape).edges };
      // Whoever opens one finds a part without features, which is all that a made-up one has.
      if (path.endsWith("/variables"))
        return { json: [{ variableStudioReference: null, variables: [] }] };
      if (path.endsWith("/features"))
        return {
          json: {
            features: [],
            featureStates: {},
            serializationVersion: "1.2.26",
            libraryVersion: 3149,
            rollbackIndex: 0,
            isComplete: true,
          },
        };
      if (!path.startsWith("/parts/")) return null;
      const [red, green, blue] = shape.color;
      const appearance = { color: { red, green, blue }, opacity: 255 };
      return { json: [{ partId: PART, name: shape.name, bodyType: "solid", appearance }] };
    },
    /** The shop's document, which is in nobody's list of tabs. */
    shopId: SHOP.documentId,
    shopVersionId: SHOP.versionId,
    partCount: groups.reduce((sum, [, pieces]) => sum + pieces.length, 0),
    kindCount: new Set(groups.flatMap(([, pieces]) => pieces.map(({ name }) => name))).size,
  };
};
