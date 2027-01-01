/**
 * A made-up serving cart in miniature, all plain boxes: four equal casters that come from another document, a base
 * plate, a mast and a tray that follow shared sizes, and vents that only Onshape can cut. At the end everything but
 * the casters is turned around by a mirror, and the originals are deleted.
 */
import { OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  syntheticGlb,
  type SyntheticPart,
  syntheticTessellation,
} from "../../../apps/server/src/cad/models/syntheticTessellation.ts";
import { blocks } from "../../../apps/server/src/mcp/toolkits/cad/plate.testkit.ts";

type Features = ReadonlyArray<OnshapeFeature>;
type Vector = SyntheticPart["size"];

export const CART = { mast: "mastHeight", tray: "trayThk", casters: "casters" } as const;
const MIRROR = "turnAround";
const CLEANUP = "removeOriginals";

const pick = (parameterId: string, query: string, ids: ReadonlyArray<string> = []) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [
    {
      btType: "BTMIndividualQuery-138",
      queryString: `query=${query};`,
      ...(ids.length > 0 && { deterministicIds: ids }),
    },
  ],
});
const choice = (parameterId: string, enumName: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
const feature = (
  featureId: string,
  featureType: string,
  name: string,
  parameters: ReadonlyArray<object> = [],
) => ({ btType: "BTMFeature-134", featureId, featureType, name, suppressed: false, parameters });

/** A box whose height is a shared size. */
const sized = (id: string, name: string, x: number, size: string) =>
  blocks(id, name, [x]).map((one) => ({
    ...one,
    parameters: one.parameters.map((parameter) =>
      "parameterId" in parameter && parameter.parameterId === "depth"
        ? { ...parameter, expression: `#${size}` }
        : parameter,
    ),
  }));

const madeBy = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.BODY)`;
const everythingElse = `qSubtraction(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), ${madeBy(CART.casters)})`;

/** What each box is before the mirror, in meters, from the feature that makes it. */
const originals = (sizeOf: (name: string) => number) =>
  [
    { id: "base", name: "Base plate", x: 0, height: 0.006 },
    { id: "mast", name: "Mast", x: 0.07, height: sizeOf(CART.mast) / 1000 },
    { id: "tray", name: "Tray", x: 0.14, height: sizeOf(CART.tray) / 1000 },
  ] as const;
const CASTER: Vector = [0.016, 0.012, 0.02];
/** Below the boxes on both sides of the mirror plane, so the mirror would not change how they look. */
const casterPlaces: ReadonlyArray<readonly [x: number, y: number]> = [
  [-0.1, -0.01],
  [0.1, -0.01],
  [-0.1, 0.05],
  [0.1, 0.05],
];
const originalIds = ["ORbase", "ORmast", "ORtray"];

export const cartFeatures: Features = Schema.decodeUnknownSync(Schema.Array(OnshapeFeature))([
  feature(CART.casters, "importDerived", "Casters", [
    {
      btType: "BTMParameterReferencePartStudio-3302",
      parameterId: "partStudio",
      namespace: `e${"b2".repeat(12)}::m${"b2".repeat(12)}`,
    },
  ]),
  ...blocks("base", "Base plate", [0]),
  ...sized("mast", "Mast", 0.07, CART.mast),
  ...sized("tray", "Tray", 0.14, CART.tray),
  { ...feature("vents", "ventPattern", "Tray vents"), namespace: "custom" },
  feature(MIRROR, "mirror", "Turn the cart around", [
    choice("patternType", "MirrorType", "PART"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    pick("entities", everythingElse, originalIds),
    pick("mirrorPlane", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
  ]),
  feature(CLEANUP, "deleteBodies", "Keep the turned cart", [
    pick("entities", `qSubtraction(${everythingElse}, ${madeBy(MIRROR)})`, originalIds),
  ]),
]);

interface CartPart extends SyntheticPart {
  readonly name: string;
  readonly madeBy: ReadonlyArray<string>;
}

/** The casters that deletions of the draft take away. */
const isGone = (features: Features, [x, y]: readonly [number, number]) =>
  features.some((one) => {
    if (one.featureType !== "deleteBodies" || one.featureId === CLEANUP) return false;
    // The tool picks by position: the caster nearest to a point in millimeters.
    const text = JSON.stringify(one.parameters);
    const point = /vector\(\s*([-\d.e]+)\s*,\s*([-\d.e]+)/.exec(text);
    if (point === null) throw new Error(`The cart does not know this deletion: ${text}`);
    const [atX, atY] = [Number(point[1]) / 1000, Number(point[2]) / 1000];
    const distance = ([a, b]: readonly [number, number]) => Math.hypot(a - atX, b - atY);
    const nearest = casterPlaces.toSorted((a, b) => distance(a) - distance(b))[0]!;
    return nearest[0] === x && nearest[1] === y;
  });

/** Every part that Onshape makes of these features. `sizeOf` is in millimeters. With `keepsCasters` no deletion takes one. */
export const cartParts = (
  features: Features,
  sizeOf: (name: string) => number,
  keepsCasters = false,
): ReadonlyArray<CartPart> => {
  const isTurned = features.some(({ featureId }) => featureId === MIRROR);
  const plain = { holes: 0, segments: 0, color: null } as const;
  return [
    ...casterPlaces.flatMap((place, at): ReadonlyArray<CartPart> =>
      !keepsCasters && isGone(features, place)
        ? []
        : [
            {
              ...plain,
              id: `CA${at}D`,
              name: "Caster module",
              size: CASTER,
              position: [...place, -CASTER[2] / 2],
              madeBy: [CART.casters],
            },
          ],
    ),
    ...originals(sizeOf).map(({ id, name, x, height }): CartPart => {
      const middle = x + 0.03;
      return {
        ...plain,
        // Onshape gives the copies of a mirror ids of their own.
        id: `${isTurned ? "TU" : "OR"}${id}`,
        name,
        size: [0.06, 0.04, height],
        position: [isTurned ? -middle : middle, 0.02, height / 2],
        mirrored: isTurned,
        // A copy is the mirror's alone, whoever made and cut the original.
        madeBy: isTurned ? [MIRROR] : [id, ...(id === "tray" ? ["vents"] : [])],
      };
    }),
  ];
};

export const cartShape = (parts: ReadonlyArray<CartPart>) => {
  const { faces, edges } = syntheticTessellation(parts);
  return { edges, glb: () => syntheticGlb(faces) };
};

/** Which feature made which face and body, as Onshape answers Weaver's script. */
export const cartMakers = (features: Features, parts: ReadonlyArray<CartPart>) => {
  const answer = (key: string, ids: ReadonlyArray<string>) => ({
    key: { value: key },
    value: { value: ids.map((value) => ({ value })) },
  });
  const ofFeature = (id: string) => parts.filter(({ madeBy }) => madeBy.includes(id));
  return {
    result: {
      value: [
        ...features.flatMap(({ featureId, featureType }) =>
          featureType === "newSketch"
            ? []
            : [
                answer(
                  featureId,
                  // The vents only cut the top of the tray.
                  ofFeature(featureId).flatMap(({ id }) =>
                    Array.from(
                      { length: featureId === "vents" ? 1 : 6 },
                      (_, face) => `${id}F${face}`,
                    ),
                  ),
                ),
                answer(
                  `:body:${featureId}`,
                  featureId === "vents" ? [] : ofFeature(featureId).map(({ id }) => id),
                ),
              ],
        ),
        answer(
          ":solids",
          parts.map(({ id }) => id),
        ),
      ],
    },
  };
};

export const casterId = OnshapeFeatureId.make(CART.casters);
