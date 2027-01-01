// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- a TLS server and its certificate, outside the app
/**
 * A local Onshape for the CAD panel run: one bracket whose shape follows its sizes, one that gets its
 * width from a Variable Studio, and two documents with an empty Part Studio. The documents, their branches and merges are the batch tests' stand-in,
 * behind the desktop tests' TLS site.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import {
  type OnshapeCall,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Site from "../../../apps/desktop/src/onshape/testing/standIn.ts";
import * as Fake from "../../../apps/server/src/cad/batch/FakeOnshape.testkit.ts";
import { syntheticGlb } from "../../../apps/server/src/cad/models/syntheticTessellation.ts";
import recordedFeatures from "../../../apps/web/src/cad/edit/fixtures/bracket-features.json" with { type: "json" };
import bracket from "./bracket.json" with { type: "json" };
import {
  lift,
  liftFeatures,
  plateFeatures,
  plateShape,
  sizes,
  type PreviewCase,
} from "../robot-flow/fixture.ts";
import { CART, cartFeatures, cartMakers, cartParts, cartShape } from "./cart.ts";
import { makeRobot, ROBOT_TAB } from "./robot.ts";

const { DID, EID, WID } = Site;
const linkTo = (documentId: string, tab: string = EID) =>
  `https://cad.onshape.com/documents/${documentId}/w/${WID}/e/${tab}`;
export const PART_STUDIO_LINK = linkTo(DID);
const EMPTY = { first: "1".repeat(24), second: "2".repeat(24) } as const;
/** Of a document that this account cannot open. */
export const PRIVATE_LINK = linkTo("9".repeat(24));
export const EMPTY_LINKS = { first: linkTo(EMPTY.first), second: linkTo(EMPTY.second) } as const;
const SIZED_ROBOT = "6".repeat(24);
export const SIZED_ROBOT_LINK = linkTo(SIZED_ROBOT, ROBOT_TAB.id);
const SHARED = "3".repeat(24);
export const SHARED_LINK = linkTo(SHARED);
const SERVING_CART = "c".repeat(24);
export const CART_LINK = linkTo(SERVING_CART);
const ROBOT = "4".repeat(24);
/** The assembly of a document whose first Part Studio is the bracket. */
export const ROBOT_LINK = linkTo(ROBOT, ROBOT_TAB.id);
const NEW_ROBOT = "5".repeat(24);
/** The same robot without the bracket. Its document has an empty Part Studio instead, for a new part. */
export const NEW_ROBOT_LINKS = {
  assembly: linkTo(NEW_ROBOT, ROBOT_TAB.id),
  emptyStudio: linkTo(NEW_ROBOT),
} as const;
/** The Variable Studio of that document, and a Part Studio that breaks when the plate gets too wide. */
const SIZES = { tab: "b".repeat(24), name: "Sizes" } as const;
/** The one that the robot's bracket uses. It has the other one inside, whose rows come without expressions. */
const TEAM_SIZES = { tab: "8".repeat(24), name: "Team sizes" } as const;
const SIDE_PLATE = { tab: "7".repeat(24), name: "Side plate", widest: 150 } as const;
const PLATE_WIDTH = "plate_width";
export const FEATURES = {
  width: "FXgBGO8gfl9rvYX_0",
  thickness: "F5AxEyxIiaK465S_0",
  bore: "FXEi5JvwYdi27Gf_1",
} as const;

/** How long the local Onshape's limits last. */
export const LIMIT_SECONDS = 2;

const decodeFeatures = Schema.decodeSync(Schema.Array(OnshapeFeature));
type Features = ReadonlyArray<OnshapeFeature>;
type Point = readonly [x: number, y: number, z: number];

/**
 * The same bracket, sent as a new part, has ids that Onshape made. Its features have the names they had,
 * which is how this finds the recorded id of each. Null for any other part.
 */
const recordedIds = (features: Features) => {
  const recorded = new Map(
    decodeFeatures(recordedFeatures).map((one) => [one.name, one.featureId]),
  );
  const ids = new Map(features.map((one) => [one.featureId, recorded.get(one.name)]));
  const known = new Set(ids.values());
  return Object.values(FEATURES).every((id) => known.has(OnshapeFeatureId.make(id))) ? ids : null;
};

const asRecorded = (part: Features) => {
  const ids = recordedIds(part);
  return part.map((one) => ({ ...one, featureId: ids?.get(one.featureId) ?? one.featureId }));
};

/** Which input holds each size. */
const PARAMETERS = {
  width: "lengthValue",
  thickness: "lengthValue",
  bore: "holeDiameterV3",
} as const satisfies Record<keyof typeof FEATURES, string>;

/** A size in millimeters, in any feature list. */
export const sizeOf = (features: Features, name: keyof typeof FEATURES) => {
  const [featureId, parameterId] = [FEATURES[name], PARAMETERS[name]];
  const feature = features.find((candidate) => candidate.featureId === featureId);
  const size = Number.parseFloat(String(Fake.valueOf(feature, parameterId)));
  if (!Number.isFinite(size)) throw new Error(`${featureId} has no size in ${parameterId}.`);
  return size;
};

type Tables = ReturnType<ReturnType<typeof Fake.makeFakeOnshape>["main"]>["tables"];
/** What a size in the Variable Studio comes to, in millimeters. It knows `80 mm` and `#other / 2`. */
const sharedSize = (tables: Tables, name: string): number => {
  const expression = tables[SIZES.tab]?.find((row) => row.name === name)?.expression ?? "";
  const [, other, divisor] = /^#(\w+) \/ (\d+)$/.exec(expression) ?? [];
  return other === undefined
    ? Number.parseFloat(expression)
    : sharedSize(tables, other) / Number(divisor);
};
/** The features with the width as a plain size, which is all that the shape here can follow. */
/** The version of a tab alone: another one exactly when something in it is. */
const versionOf = (content: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 24);
const withSharedSizes = (features: Features, tables: Tables): Features =>
  tables[SIZES.tab] === undefined
    ? features
    : features.map((feature) => {
        const ref = Fake.valueOf(feature, PARAMETERS.width);
        if (ref !== `#${PLATE_WIDTH}` && ref !== `#${lift.size}`) return feature;
        return Fake.withParameter(feature, PARAMETERS.width, {
          expression: `${sharedSize(tables, ref.slice(1))} mm`,
        });
      });

const SEGMENTS = 32;
/** Holes that were added on top of the plate: where, how wide, and the feature that made them. */
const newHoles = (features: Features) =>
  features.flatMap((feature) => {
    if (feature.featureType !== "hole" || feature.featureId === FEATURES.bore) return [];
    const text = JSON.stringify(feature.parameters);
    const sketchId = /makeId\(\\"([^"\\]+)\\"\)/.exec(text)?.[1];
    const sketch = features.find(({ featureId }) => featureId === sketchId);
    const { x, y } =
      /"x":(?<x>[-\d.e]+),"y":(?<y>[-\d.e]+)/.exec(JSON.stringify(sketch))?.groups ?? {};
    const radius = Number.parseFloat(String(Fake.valueOf(feature, "holeDiameterV3"))) / 2_000;
    return [{ featureId: feature.featureId, x: Number(x), y: Number(y), radius }];
  });

/** The rounding at the foot of the boss: its feature, its face, and the edge between it and the boss. */
const ROUNDING = { feature: "FEvBCnzgXP9N4WH_1", face: "JXC", edge: "JXB" } as const;
/** The flat faces of the plate, which a hole opens. */
const PLATE = { top: "JXK", bottom: "JWm" } as const;
/** What Onshape can make of the very same features. */
interface Whims {
  /** New holes start inside the part, as was seen once. */
  readonly sealsHoles: boolean;
  /** It drills one more, that nobody asked for. */
  readonly addsHole: boolean;
}
const STRAY = { featureId: FEATURES.bore, x: 0.022, y: -0.004, radius: 0.003 };

/** What is left of a flat triangle outside of a convex outline that goes counterclockwise from above. */
const outsideOf = (triangle: ReadonlyArray<Point>, outline: ReadonlyArray<Point>) => {
  const pieces: Array<ReadonlyArray<Point>> = [];
  let rest = triangle;
  for (const [at, from] of outline.entries()) {
    const to = outline[(at + 1) % outline.length]!;
    const side = ([x, y]: Point) =>
      (to[0] - from[0]) * (y - from[1]) - (to[1] - from[1]) * (x - from[0]);
    const keep = (inside: boolean) =>
      rest.flatMap((point, index) => {
        const next = rest[(index + 1) % rest.length]!;
        const [here, there] = [side(point), side(next)].map((value) =>
          inside ? value : -value,
        ) as [number, number];
        const share = here / (here - there);
        const crossing = point.map((value, axis) => value + share * (next[axis]! - value));
        return [
          ...(here >= 0 ? [point] : []),
          ...(here > 0 !== there > 0 && here !== 0 && there !== 0
            ? [crossing as unknown as Point]
            : []),
        ];
      });
    const outside = keep(false);
    if (outside.length > 2) pieces.push(outside);
    rest = keep(true);
    if (rest.length < 3) break;
  }
  return pieces;
};

/** The recorded bracket is 80 mm wide and 12 mm thick, with an 8 mm bore. This moves its points to match. */
const shapeOf = (part: Features, { sealsHoles, addsHole }: Whims, name = bracket.name) => {
  const features = asRecorded(part);
  const wider = (sizeOf(features, "width") - 80) / 2000;
  const thicker = (sizeOf(features, "thickness") - 12) / 1000;
  const bore = sizeOf(features, "bore") / 8;
  const isRounded = features.some(({ featureId }) => featureId === ROUNDING.feature);
  /** Without the rounding, the boss goes down to the plate, and the plate up to the boss. */
  const unrounded = (point: Point): Point => {
    const [x, y, z] = point;
    const out = Math.hypot(x, y);
    if (isRounded || Math.abs(z - 0.013) > 0.0011) return point;
    if (Math.abs(out - 0.012) < 1e-4) return [x, y, 0.012];
    return Math.abs(out - 0.014) < 1e-4 ? [(x * 12) / 14, (y * 12) / 14, z] : point;
  };
  const move = (recorded: Point): Point => {
    const [x, y, z] = unrounded(recorded);
    const scale = Math.abs(Math.hypot(x, y) - 0.004) < 1e-4 ? bore : 1;
    return [
      // The lift is mounted by its lower end. Only its top moves.
      x * scale +
        (Math.abs(x) > 0.0349 ? Math.sign(x) * wider : 0) +
        (name === lift.part ? wider : 0),
      y * scale,
      z > 0.006 ? z + thicker : z,
    ];
  };
  const points = (bracket.points as unknown as ReadonlyArray<Point>).map(move);
  const vector = ([x, y, z]: Point) => ({ x, y, z });
  const recorded = {
    faces: bracket.faces.filter(({ id }) => isRounded || id !== ROUNDING.face),
    edges: bracket.edges.filter(({ id }) => isRounded || id !== ROUNDING.edge),
  };
  const faces = recorded.faces.map((face) => {
    // Every recorded face is smooth, so a corner's normal is the average of the triangles around it.
    const normals = new Map<number, [number, number, number]>();
    for (const corners of face.triangles) {
      const [a, b, c] = corners.map((corner) => points[corner]!) as [Point, Point, Point];
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
      const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
      const normal = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
      ] as const;
      for (const corner of corners) {
        const sum = normals.get(corner) ?? [0, 0, 0];
        normals.set(corner, [sum[0] + normal[0], sum[1] + normal[1], sum[2] + normal[2]]);
      }
    }
    const unit = (corner: number) => {
      const [x, y, z] = normals.get(corner)!;
      const length = Math.hypot(x, y, z);
      return vector([x / length, y / length, z / length]);
    };
    const facets = face.triangles.map((indices) => ({ indices, normals: indices.map(unit) }));
    return { id: face.id, appearance: null, facets };
  });
  const lines = recorded.edges.map((edge) => ({
    id: edge.id,
    points: (edge.points as unknown as ReadonlyArray<Point>).map(move),
  }));
  /** Adds a flat or round face made of these corners, each with its normal. */
  const addFace = (
    id: string,
    triangles: ReadonlyArray<ReadonlyArray<Point>>,
    normalAt: (point: Point) => Point,
  ) => {
    const facets = triangles.map((corners) => {
      const indices = corners.map((corner) => points.push(corner) - 1);
      return { indices, normals: corners.map((corner) => vector(normalAt(corner))) };
    });
    return { id, appearance: null, facets };
  };
  const fan = (corners: ReadonlyArray<Point>) =>
    corners.slice(2).map((corner, at) => [corners[0]!, corners[at + 1]!, corner]);
  const drilled = [...newHoles(features), ...(addsHole ? [STRAY] : [])];
  for (const [index, { featureId, x, y, radius }] of drilled.entries()) {
    const thickness = sizeOf(features, "thickness") / 1_000;
    const isStray = index === drilled.length - 1 && addsHole;
    const top = sealsHoles && !isStray ? thickness / 2 : thickness;
    const rim = (z: number) =>
      Array.from({ length: SEGMENTS }, (_, at): Point => {
        const angle = (at / SEGMENTS) * Math.PI * 2;
        return [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, z];
      });
    const name = `NEW${featureId}${isStray ? "stray" : ""}`;
    const [upper, lower] = [rim(top), rim(0)];
    const wall = upper.flatMap((from, at) => {
      const next = (at + 1) % SEGMENTS;
      return [
        [from, upper[next]!, lower[next]!],
        [from, lower[next]!, lower[at]!],
      ];
    });
    const inward = ([px, py]: Point): Point => [(x - px) / radius, (y - py) / radius, 0];
    faces.push(addFace(name, wall, inward));
    for (const [id, up] of [
      [PLATE.top, 1],
      [PLATE.bottom, -1],
    ] as const) {
      if (up === 1 && top !== thickness) {
        faces.push(addFace(`${name}end`, fan(upper.toReversed()), () => [0, 0, -1]));
        continue;
      }
      const at = faces.findIndex((face) => face.id === id);
      const triangles = faces[at]!.facets.flatMap(({ indices }) =>
        outsideOf(
          indices.map((index) => points[index]!),
          upper,
        ).flatMap(fan),
      );
      faces[at] = addFace(id, triangles, () => [0, 0, up]);
    }
    for (const [at, ring] of [upper, lower].entries())
      lines.push({ id: `${name}rim${at}`, points: [...ring, ring[0]!] });
  }
  const body = { id: bracket.body, name, appearance: null, faces };
  return {
    glb: () => syntheticGlb({ facetPoints: points.map(vector), bodies: [body] }),
    edges: {
      errorEnum: "NO_ERROR",
      bodies: [
        {
          id: bracket.body,
          edges: lines.map(({ id, points: along }) => ({ id, vertices: along.map(vector) })),
        },
      ],
    },
  };
};

const faceMakers = (features: Features) => {
  const facesOf = new Map<string, Array<string>>();
  const sent = new Map([...(recordedIds(features) ?? [])].map(([id, recorded]) => [recorded, id]));
  for (const { id, madeBy } of bracket.faces) {
    for (const recorded of madeBy) {
      const maker = sent.get(OnshapeFeatureId.make(recorded)) ?? recorded;
      facesOf.set(maker, [...(facesOf.get(maker) ?? []), id]);
    }
  }
  for (const { featureId } of newHoles(asRecorded(features)))
    facesOf.set(featureId, [`NEW${featureId}`]);
  return {
    result: {
      value: [...facesOf].map(([featureId, ids]) => ({
        key: { value: featureId },
        value: { value: ids.map((value) => ({ value })) },
      })),
    },
  };
};

const bodyOf = async (request: NodeHttp.IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text === "" ? undefined : (JSON.parse(text) as Schema.Json);
};

export const makeCertificate = (folder: string) => {
  const [key, cert] = [NodePath.join(folder, "key.pem"), NodePath.join(folder, "cert.pem")];
  NodeChildProcess.execFileSync(
    "openssl",
    `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=cad.onshape.com`
      .split(" ")
      .concat("-keyout", key, "-out", cert),
    { stdio: "ignore" },
  );
  return { key, cert };
};

const length = (name: string, expression: string) =>
  ({ name, type: "LENGTH", expression, description: "" }) as const;

/** The robot's document. The corners of its bracket are as round as a table inside another one says. */
const robotDocument = (fullSize: boolean, preview?: PreviewCase) => {
  if (fullSize) {
    const features = preview ? plateFeatures : liftFeatures;
    const fake = Fake.makeFakeOnshape(features(decodeFeatures(recordedFeatures)), () => [
      bracket.body,
    ]);
    fake.editTable(fake.mainId, SIZES.tab, () => (preview ? sizes.slice(0, 1) : sizes));
    return fake;
  }
  const fake = Fake.makeFakeOnshape(
    decodeFeatures(recordedFeatures).map((feature) =>
      feature.name === "Corner fillet"
        ? Fake.withParameter(feature, "radius", { expression: "#corner" })
        : feature,
    ),
    () => [bracket.body],
  );
  fake.editTable(fake.mainId, SIZES.tab, () => [length("corner", "5 mm")]);
  fake.editTable(fake.mainId, TEAM_SIZES.tab, () => [length("wall", "3 mm")]);
  fake.putInside(TEAM_SIZES.tab, SIZES.tab);
  return fake;
};

const sharedDocument = () => {
  const fake = Fake.makeFakeOnshape(
    decodeFeatures(recordedFeatures).map((feature) =>
      feature.featureId === FEATURES.width
        ? Fake.withParameter(feature, PARAMETERS.width, { expression: `#${PLATE_WIDTH}` })
        : feature,
    ),
  );
  fake.editTable(fake.mainId, SIZES.tab, () => [
    { ...length(PLATE_WIDTH, "80 mm"), description: "Width across the base plate" },
    length("half_width", `#${PLATE_WIDTH} / 2`),
  ]);
  fake.addStudio({
    ...SIDE_PLATE,
    uses: [SIZES.tab],
    feature: { parameters: [{ parameterId: "depth", expression: `#${PLATE_WIDTH}` }] },
    status: (tables) => (sharedSize(tables, PLATE_WIDTH) > SIDE_PLATE.widest ? "ERROR" : "OK"),
  });
  fake.addAssembly({ name: "Gearbox", copies: [] });
  return fake;
};

const cartSizes = [
  { ...length(CART.mast, "90 mm"), description: "Height of the mast" },
  { ...length(CART.tray, "6 mm"), description: "Thickness of the tray" },
];
const cartDocument = () => {
  const fake = Fake.makeFakeOnshape(cartFeatures, (features) =>
    cartParts(features, () => 1).map(({ id }) => id),
  );
  fake.editTable(fake.mainId, SIZES.tab, () => cartSizes);
  return fake;
};

export const start = async (options: {
  readonly folder: string;
  readonly port: number;
  /** How many bolts the robot has beside its larger parts. */
  readonly bolts?: number;
  readonly preview?: PreviewCase;
  /** Installs the lift fixture and gives its local service control over response times. */
  readonly robotFlow?: (request: {
    method: string;
    path: string;
    main: string;
    version: string | undefined;
    isLift: boolean;
    level: string | null;
    done: (finish: (status: number) => void) => void;
  }) => number | Promise<number>;
}) => {
  const documents = {
    [DID]: { name: "Bracket", fake: Fake.makeFakeOnshape(decodeFeatures(recordedFeatures)) },
    [SERVING_CART]: { name: "Serving cart", fake: cartDocument() },
    [EMPTY.first]: { name: "First place", fake: Fake.makeFakeOnshape([]) },
    [EMPTY.second]: { name: "Second place", fake: Fake.makeFakeOnshape([]) },
    [SIZED_ROBOT]: { name: "Bracket", fake: sharedDocument() },
    [SHARED]: { name: "Shared bracket", fake: sharedDocument() },
    [ROBOT]: {
      name: options.robotFlow ? lift.part : "Bracket",
      fake: robotDocument(!!options.robotFlow, options.preview),
    },
    [NEW_ROBOT]: {
      name: "Gusset",
      fake: Fake.makeFakeOnshape([], ({ length }) => (length === 0 ? [] : [bracket.body])),
    },
  };
  const layout = !options.preview ? "full" : options.preview === "nested" ? "nested" : "flat";
  const robotIn = (documentId: string, hasBracket: boolean) =>
    makeRobot(
      { documentId, tab: EID, partId: bracket.body },
      options.bolts,
      hasBracket,
      options.robotFlow && documentId === ROBOT ? layout : undefined,
    );
  const robot = robotIn(ROBOT, true);
  const robots: Readonly<Record<string, typeof robot>> = {
    [SIZED_ROBOT]: robotIn(SIZED_ROBOT, true),
    [ROBOT]: robot,
    [NEW_ROBOT]: robotIn(NEW_ROBOT, false),
  };
  /** What the app has put on a robot in main, with where each is in millimeters. */
  const placedIn = (documentId: string) =>
    (documents[documentId]!.fake.main().robots[ROBOT_TAB.id] ?? []).map(({ partId, transform }) => {
      const rows = typeof transform === "function" ? [] : transform;
      return `${partId} at ${[3, 7, 11].map((at) => Math.round(rows[at]! * 1000)).join(", ")}`;
    });
  const { fake } = documents[DID]!;
  /** Every state that ever was, since the app reads the model at a fixed one. */
  const states = new Map<string, Features>();
  /** What the bracket was called and looked like in each. */
  const looks = new Map<string, Fake.FakeLook | undefined>();
  const remember = () => {
    for (const [documentId, { fake }] of Object.entries(documents)) {
      for (const { microversion, studio, tables, looks: now } of [
        fake.main(),
        ...fake.branches(),
      ]) {
        looks.set(`${documentId} ${microversion}`, now[bracket.body]);
        states.set(`${documentId} ${microversion}`, withSharedSizes(studio.features, tables));
      }
    }
  };
  remember();
  let person: Site.User | undefined;
  let keepsCasters = false;
  const cartOf = (features: typeof cartFeatures, tables: Parameters<typeof sharedSize>[0]) =>
    cartParts(features, (size) => sharedSize(tables, size), keepsCasters);
  let sealsHoles = false;
  let addsHole = false;
  let refusesScripts = false;
  let cutNextWrite: (() => void) | undefined;
  // The first message releases two more existing tabs. Count each preparation GET
  // once, even if it races the opening. A duplicate or a call for the new part still counts.
  const openingVersion = documents[NEW_ROBOT]!.fake.main().microversion;
  const preparation = new Set(
    robot.tabs
      .filter(({ name }) => ["Frame rail", "Belly pan", "Bumper"].includes(name))
      .flatMap(({ id }) => [
        `/partstudios/d/${NEW_ROBOT}/m/${openingVersion}/e/${id}/features`,
        `/variables/d/${NEW_ROBOT}/w/${WID}/e/${id}/variables`,
      ]),
  );
  let prepared = 0;
  let asked = 0;
  let robotDelay = 0;
  let everyDelay = 0;
  let withholdsShape = false;
  /** What the app read directly, which the document's own log does not have. */
  const reads: Array<string> = [];
  /** Part Studio ids at request time, including calls cancelled before their reply. */
  const shapeRequests: string[] = [];

  const site = await Site.start({
    port: options.port,
    ...makeCertificate(options.folder),
    sessionsFile: NodePath.join(options.folder, "sessions.json"),
    // Refuses nothing here: a value only gets old when this server starts again, and only the app does.
    refuseOldValues: true,
    signInAs: () => person,
    api: async (path, request, response) => {
      const headers = { "set-cookie": site.cookiesFor(request) };
      asked += 1;
      if (request.method === "GET" && preparation.delete(path)) prepared += 1;
      if (path.endsWith("/gltf")) shapeRequests.push(path.split("/").at(-2)!);
      if (everyDelay > 0) await new Promise((resolve) => setTimeout(resolve, everyDelay).unref());
      const body = await bodyOf(request);
      const documentId = /\/(?:d|documents)\/([0-9a-f]{24})/.exec(path)?.[1] ?? DID;
      const itsRobot = robots[documentId];
      const level = new URL(request.url ?? "", "https://cad.onshape.com").searchParams.get(
        "precomputedLevelOfDetail",
      );
      if (options.robotFlow) {
        const fake = documents[ROBOT]!.fake;
        const workspace = /\/w\/([0-9a-f]{24})(?:\/|$)/.exec(path)?.[1];
        const version = workspace
          ? fake.workspace(OnshapeWorkspaceId.make(workspace))?.microversion
          : /\/m\/([0-9a-f]{24})(?:\/|$)/.exec(path)?.[1];
        const delay = await options.robotFlow({
          method: request.method ?? "GET",
          path,
          version,
          main: fake.main().microversion,
          isLift: documentId === ROBOT && path.includes(`/e/${EID}/`),
          level,
          done: (finish) => response.once("finish", () => finish(response.statusCode)),
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (itsRobot !== undefined || documentId === robot.shopId) {
        const found = robot.answerTo(path, level);
        if (found !== null) {
          const delay = robotDelay + robot.delayOf(path);
          await new Promise((resolve) => setTimeout(resolve, delay).unref());
          reads.push(path.split("/").at(-1)!);
          if ("json" in found) {
            const workspaceId = /\/w\/([0-9a-f]{24})\//.exec(path)?.[1];
            const at = workspaceId && path.endsWith("/features") && documents[documentId]?.fake;
            const version = at && at.workspace(OnshapeWorkspaceId.make(workspaceId))?.microversion;
            // As for the bracket's own tab, a list from a workspace says which version it is of.
            const json = version ? { ...found.json, sourceMicroversion: version } : found.json;
            return site.json(response, found.status ?? 200, json, headers);
          }
          const type = { "content-type": "model/gltf-binary", "x-api-version": "v17" };
          response.writeHead(200, { ...type, ...headers });
          return void response.end(found.glb);
        }
      }
      // Private or deleted: Onshape does not say which.
      if (documents[documentId] === undefined)
        return site.json(response, 404, { message: "Not found.", status: 404 }, headers);
      const { name, fake } = documents[documentId]!;
      const pinned = /\/m\/([0-9a-f]{24})\//.exec(`${path}/`)?.[1];
      const features = pinned === undefined ? undefined : states.get(`${documentId} ${pinned}`);
      const look = looks.get(`${documentId} ${pinned}`);
      const answer = (value: unknown) => site.json(response, 200, value, headers);
      if (itsRobot !== undefined && request.method === "GET" && path.startsWith("/assemblies/")) {
        const workspaceId = /\/w\/([0-9a-f]{24})\//.exec(path)?.[1];
        const workspace = workspaceId
          ? fake.workspace(OnshapeWorkspaceId.make(workspaceId))
          : pinned
            ? fake.atVersion(pinned)
            : undefined;
        if (workspace === undefined)
          return site.json(response, 404, { message: "Not found.", status: 404 }, headers);
        const placed = workspace.robots[ROBOT_TAB.id] ?? [];
        const height =
          options.robotFlow && documentId === ROBOT ? sharedSize(workspace.tables, lift.size) : 0;
        return answer(itsRobot.definition(workspace.microversion, placed, height));
      }
      if (request.method === "GET" && path === `/documents/${documentId}`) {
        // As Onshape's API description has it. Nobody has recorded one yet.
        return answer({
          jsonType: "document",
          id: documentId,
          name: itsRobot === undefined ? name : ROBOT_TAB.name,
          defaultWorkspace: { id: WID, name: "Main" },
          permission: "OWNER",
        });
      }
      if (pinned !== undefined && features === undefined) {
        return site.json(response, 404, { message: "Not found.", status: 404 }, headers);
      }
      if (features !== undefined && !path.endsWith("/features")) {
        reads.push(path.split("/").at(-1) === EID ? "parts" : path.split("/").at(-1)!);
        const isLift = options.robotFlow && documentId === ROBOT && path.includes(`/e/${EID}`);
        if (isLift && path.endsWith("/configuration"))
          return answer({ configurationParameters: [], sourceMicroversion: pinned });
        if (path.endsWith("/elements")) {
          return answer([
            {
              id: EID,
              name,
              elementType: "PARTSTUDIO",
              microversionId: versionOf([features, looks.get(`${documentId} ${pinned}`)]),
            },
            ...(documentId === SERVING_CART
              ? [{ id: SIZES.tab, name: SIZES.name, elementType: "VARIABLESTUDIO" }]
              : []),
            ...(documentId === SHARED || documentId === SIZED_ROBOT
              ? [
                  { id: SIZES.tab, name: SIZES.name, elementType: "VARIABLESTUDIO" },
                  { id: SIDE_PLATE.tab, name: SIDE_PLATE.name, elementType: "PARTSTUDIO" },
                ]
              : []),
            ...(options.robotFlow && documentId === ROBOT
              ? [{ id: SIZES.tab, name: SIZES.name, elementType: "VARIABLESTUDIO" }]
              : []),
            ...(itsRobot?.tabs ?? []),
            ...fake.assemblyTabs(),
          ]);
        }
        if (documentId === SERVING_CART) {
          const { tables } = fake.atVersion(pinned!)!;
          const parts = cartOf(features, tables);
          if (path.startsWith("/parts/"))
            return answer(
              parts.map(({ id, name }) => ({
                partId: id,
                name,
                bodyType: "solid",
                elementId: EID,
                microversionId: pinned,
                partIdentity: `identity of ${id}`,
                configurationId: "",
              })),
            );
          if (path.endsWith("/featurescript")) return answer(cartMakers(features, parts));
          if (path.endsWith("/tessellatededges")) return answer(cartShape(parts).edges);
          if (path.endsWith("/gltf")) {
            response.writeHead(200, {
              "content-type": "model/gltf-binary",
              "x-api-version": "v17",
              ...headers,
            });
            return void response.end(cartShape(parts).glb());
          }
        }
        if (path.startsWith("/parts/")) {
          const [red, green, blue] = Buffer.from(bracket.color, "base64");
          const appearance = { color: { red, green, blue }, opacity: 255 };
          return answer(
            features.length === 0
              ? []
              : [
                  {
                    partId: bracket.body,
                    // Send can prove that no lift parts were lost without waiting for geometry.
                    ...(isLift && {
                      elementId: EID,
                      microversionId: pinned,
                      partIdentity: `identity of ${bracket.body}`,
                      configurationId: "",
                    }),
                    name: isLift ? lift.part : bracket.name,
                    bodyType: "solid",
                    appearance,
                    ...look,
                  },
                ],
          );
        }
        const partName =
          look?.name ?? (options.robotFlow && documentId === ROBOT ? lift.part : bracket.name);
        const shape = () =>
          isLift && options.preview
            ? plateShape(bracket.body, sizeOf(features, "thickness"), options.preview)
            : shapeOf(features, { sealsHoles, addsHole }, partName);
        if (path.endsWith("/tessellatededges")) return answer(shape().edges);
        if (path.endsWith("/gltf") && withholdsShape) {
          const message = "An illegal argument was provided, check your request.";
          return site.json(response, 400, { message, status: 400 }, headers);
        }
        if (path.endsWith("/gltf")) {
          response.writeHead(200, {
            "content-type": "model/gltf-binary",
            "x-api-version": "v17",
            ...headers,
          });
          return void response.end(shape().glb());
        }
        if (path.endsWith("/featurescript")) {
          if (!refusesScripts) return answer(faceMakers(features));
          const limit = { ...headers, "retry-after": String(LIMIT_SECONDS) };
          return site.json(response, 429, { message: "Too many requests.", status: 429 }, limit);
        }
      }
      const tab = /\/e\/([0-9a-f]{24})\/variables$/.exec(path)?.[1];
      if (request.method === "GET" && (tab === EID || tab === SIZES.tab)) {
        const workspaceId = /\/w\/([0-9a-f]{24})\//.exec(path)?.[1] ?? "";
        const { studio, tables } =
          fake.workspace(OnshapeWorkspaceId.make(workspaceId)) ?? fake.main();
        const shared = (tables[SIZES.tab] ?? []).map((row) => ({
          ...row,
          value: `${sharedSize(tables, row.name) / 1000} meter`,
        }));
        if (tab === SIZES.tab)
          return answer([{ variableStudioReference: null, variables: shared }]);
        const features = withSharedSizes(studio.features, tables);
        const hasBracket =
          documentId === DID ||
          documentId === SHARED ||
          documentId === SIZED_ROBOT ||
          documentId === ROBOT;
        const variables = (hasBracket ? (["width", "thickness"] as const) : []).map((name) => ({
          name: name === "width" ? "width" : "thk",
          type: "LENGTH",
          description: name === "width" ? "Bracket width" : "Plate thickness",
          expression: `${sizeOf(features, name)} mm`,
          value: `${sizeOf(features, name) / 1000} meter`,
        }));
        const outer = tables[TEAM_SIZES.tab];
        const used = outer === undefined ? SIZES : TEAM_SIZES;
        const reference = { referenceElementId: used.tab, referenceVersionId: "" };
        // As recorded: of a table inside another one, Onshape gives the values and no expressions.
        const rows =
          outer === undefined
            ? shared
            : [
                ...shared.map((row) => ({ ...row, expression: null })),
                ...outer.map((row) => ({ ...row, value: "0.003 meter" })),
              ];
        return answer([
          ...(rows.length === 0 ? [] : [{ variableStudioReference: reference, variables: rows }]),
          { variableStudioReference: null, variables },
        ]);
      }
      // The document's stand-in knows workspaces only, which is where a fixed state still is or was.
      const holder = [fake.main(), ...fake.branches()].find((one) => one.microversion === pinned);
      if (pinned !== undefined && holder === undefined) {
        return site.json(response, 404, { message: "Not found.", status: 404 }, headers);
      }
      const call = {
        method: request.method,
        path: holder === undefined ? path : path.replace(`/m/${pinned}/`, `/w/${holder.id}/`),
        ...(body === undefined ? {} : { body }),
      } as OnshapeCall;
      const result = await Effect.runPromise(Effect.result(fake.call(call)));
      remember();
      if (cutNextWrite !== undefined && request.method !== "GET") {
        cutNextWrite();
        cutNextWrite = undefined;
        return void request.socket.destroy();
      }
      if (Result.isFailure(result)) {
        // Cut off inside the answer. Before it, Chromium would send the call again by itself.
        response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
        response.write("{");
        return void setTimeout(() => request.socket.destroy(), 50);
      }
      const { status, body: value } = result.success;
      const isList = Fake.isListRead(call) && status === 200;
      return site.json(
        response,
        status,
        isList
          ? { ...(value as object), serializationVersion: "1.2.26", libraryVersion: 3149 }
          : value,
        {
          ...headers,
          ...result.success.headers,
          ...(status === 429 ? { "retry-after": String(LIMIT_SECONDS) } : {}),
        },
      );
    },
  });

  return {
    site,
    fake,
    changeOtherTab: () => {
      const { fake } = documents[SIZED_ROBOT]!;
      fake.editElsewhere(fake.mainId);
      remember();
    },
    assemblyWidth: () => sharedSize(documents[SIZED_ROBOT]!.fake.main().tables, PLATE_WIDTH),
    /** The two documents that start with an empty Part Studio. */
    empty: { first: documents[EMPTY.first]!.fake, second: documents[EMPTY.second]!.fake },
    /** The document whose bracket gets its width from a Variable Studio. */
    shared: {
      fake: documents[SHARED]!.fake,
      /** The plate's width in main, as the table has it. */
      width: () => sharedSize(documents[SHARED]!.fake.main().tables, PLATE_WIDTH),
      /** Someone else types another width into the table. */
      editWidth: (expression: string) => {
        const { fake } = documents[SHARED]!;
        fake.editTable(fake.mainId, SIZES.tab, (rows) =>
          rows.map((row) => (row.name === PLATE_WIDTH ? { ...row, expression } : row)),
        );
        remember();
      },
    },
    robot: {
      partCount: robot.partCount,
      kindCount: robot.kindCount,
      countOf: robot.countOf,
      withhold: robot.withhold,
      slowEdges: robot.slowEdges,
      fake: documents[ROBOT]!.fake,
      /** Somebody moves its battery, in Onshape. */
      moveBattery: () => {
        const { fake } = documents[ROBOT]!;
        robot.moveBattery();
        fake.editElsewhere(fake.mainId);
        remember();
      },
      /** Somebody changes its bracket's width, in Onshape. */
      setWidth: (expression: string) => {
        const { fake } = documents[ROBOT]!;
        fake.edit(fake.mainId, `sets the width to ${expression}`, (features) =>
          features.map((one) =>
            one.featureId === FEATURES.width
              ? Fake.withParameter(one, PARAMETERS.width, { expression })
              : one,
          ),
        );
        remember();
      },
      /** Shared lift height in Main, in millimeters. */
      height: () => sharedSize(documents[ROBOT]!.fake.main().tables, lift.size),
      editHeight: (mm: number) => {
        const { fake } = documents[ROBOT]!;
        fake.editTable(fake.mainId, SIZES.tab, (rows) =>
          rows.map((row) => (row.name === lift.size ? { ...row, expression: `${mm} mm` } : row)),
        );
        remember();
      },
      width: () => sizeOf(documents[ROBOT]!.fake.main().studio.features, "width"),
      placed: () => placedIn(ROBOT),
      /** The version that each of them is from, none for the robot's own document. */
      versions: () =>
        (documents[ROBOT]!.fake.main().robots[ROBOT_TAB.id] ?? []).map(({ source }) =>
          source?.versionId === undefined
            ? "own"
            : source.versionId === robot.shopVersionId
              ? "V4"
              : "?",
        ),
      /** Every answer about one of its parts takes this long from now on. */
      slowDown: (milliseconds: number) => void (robotDelay = milliseconds),
    },
    /** The robot whose document has an empty Part Studio. */
    newRobot: {
      fake: documents[NEW_ROBOT]!.fake,
      placed: () => placedIn(NEW_ROBOT),
      preparationReads: () => prepared,
    },
    reads,
    shapeRequests,
    /** How many calls the app has made, to any document. */
    asked: () => asked,
    /** What was asked of each document and what others did in it, oldest first. */
    logs: Object.values(documents).map(({ name, fake }) => ({ name, events: fake.events })),
    /** Who signs in on Onshape's page from now on. Nobody does until this is set. */
    sitDown: (user: Site.User | undefined) => void (person = user),
    /**
     * Closes the connection after this write took effect and before its answer, which makes Chromium
     * send it again by itself. `between` happens after the first and before the second.
     */
    repeatWrite: (on: Fake.Interference["on"], between = () => {}) =>
      fake.interfere({ on, before: Effect.sync(() => void (cutNextWrite = between)) }),
    /** How long every answer takes from now on, as with the real one. */
    slowDown: (milliseconds: number) => void (everyDelay = milliseconds),
    /** From now on new holes start inside the part, and Onshape still says that they are fine. */
    sealHoles: (seals: boolean) => void (sealsHoles = seals),
    /** Whether it drills a hole through the plate that nobody asked for, in every shape from now on. */
    addHole: (adds: boolean) => void (addsHole = adds),
    /** From now on Onshape lists the bracket and gives no shape for it, or gives it again. */
    withholdShape: (withholds: boolean) => void (withholdsShape = withholds),
    /** From now on Onshape does not say which feature made a face. */
    refuseScripts: (refuses: boolean) => void (refusesScripts = refuses),
    cart: documents[SERVING_CART]!.fake,
    /** From now on Onshape leaves the casters in the cart that a draft deletes, and says that all is fine. */
    keepCasters: (keeps: boolean) => void (keepsCasters = keeps),
    /** Main is as it was made, whatever an earlier chapter merged. */
    resetCart: () => {
      const { fake } = documents[SERVING_CART]!;
      fake.edit(fake.mainId, "starts over", () => cartFeatures);
      fake.editTable(fake.mainId, SIZES.tab, () => cartSizes);
      keepsCasters = false;
    },
    /** The cart as someone looking at main in Onshape would see it. */
    cartInMain: () => {
      const { studio, tables } = documents[SERVING_CART]!.fake.main();
      const parts = cartOf(studio.features, tables);
      return {
        casters: parts.filter(({ name }) => name === "Caster module").map(({ id }) => id),
        top: Math.round(Math.max(...parts.map((one) => one.position[2] + one.size[2] / 2)) * 1_000),
      };
    },
    /** The size main has now, as someone looking at Onshape would see it. */
    mainSize: (name: keyof typeof FEATURES) => sizeOf(fake.main().studio.features, name),
    /** Someone else changes a size in main, in Onshape itself. */
    editMain: (feature: keyof typeof FEATURES, expression: string) => {
      const parameterId = PARAMETERS[feature];
      fake.edit(OnshapeWorkspaceId.make(WID), `sets ${feature} to ${expression}`, (features) =>
        features.map((one) =>
          one.featureId === FEATURES[feature]
            ? Fake.withParameter(one, parameterId, { expression })
            : one,
        ),
      );
      remember();
    },
  };
};
export type Onshape = Awaited<ReturnType<typeof start>>;
