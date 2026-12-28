/** A tall lift driven by one shared dimension. All dimensions here are millimetres. */
import { OnshapeFeatureId, type OnshapeFeature } from "@t3tools/contracts";
import { withParameter } from "../../../apps/server/src/cad/batch/FakeOnshape.testkit.ts";
import {
  syntheticGlb,
  syntheticTessellation,
} from "../../../apps/server/src/cad/models/syntheticTessellation.ts";

export const lift = { part: "Lift plate", size: "liftHeight", before: 900, after: 1500 } as const;
export type PreviewCase = "same" | "different" | "nested";

// The recorded base sketch is a rectangle centered on the origin. Stand it on
// its end by extruding upwards. Only Onshape knows whether the custom feature
// reads the shared size, so this plate needs a check even when it builds here.
export function plateFeatures(template: ReadonlyArray<OnshapeFeature>): OnshapeFeature[] {
  const [width, thickness, sketch, pad] = template;
  return [
    {
      ...pad!,
      name: "Prepare stock",
      namespace: "d0123::e4567",
      featureId: OnshapeFeatureId.make("Fstock_0"),
      featureType: "prepareStock",
      parameters: [],
    },
    withParameter(width!, "lengthValue", { expression: "12 mm" }),
    withParameter(thickness!, "lengthValue", { expression: `#${lift.size}` }),
    sketch!,
    pad!,
  ];
}

/** The stand-in's independent answer. In one case the shop cuts the new stock short. */
export function plateShape(id: string, mm: number, preview: PreviewCase) {
  const height = (preview === "different" && mm === lift.after ? mm - 200 : mm) / 1000;
  const { faces, edges } = syntheticTessellation([
    {
      id,
      name: lift.part,
      size: [0.012, 0.05, height],
      position: [0, 0, height / 2],
      holes: 0,
      segments: 0,
      color: null,
    },
  ]);
  return { edges, glb: () => syntheticGlb(faces) };
}
const length = (name: string, mm: number) =>
  ({ name, type: "LENGTH", expression: `${mm} mm`, description: "" }) as const;

export const sizes = [
  { ...length(lift.size, lift.before), description: "Height of the lift plate" },
  ...Array.from({ length: 199 }, (_, n) => length(`station${n}`, 10 + n * 4)),
];

/** Keep the real sketch, pad, bore and fillets. The last operations require a remote preview. */
export function liftFeatures(template: ReadonlyArray<OnshapeFeature>) {
  const width = template.find((one) => one.name === "#width")!;
  const base = template.map((one) =>
    one === width ? withParameter(one, "lengthValue", { expression: `#${lift.size}` }) : one,
  );
  const stations = Array.from({ length: 197 - base.length }, (_, n) => {
    const name = `mount${n}`;
    const size = withParameter(width, "name", { value: name });
    return {
      ...withParameter(size, "lengthValue", { expression: `#station${n} + 2 mm` }),
      name: `#${name}`,
      featureId: OnshapeFeatureId.make(`Fmount${n}_0`),
    };
  });
  const finish = ["importDerived", "pocketArray", "finishLift"].map((featureType, n) => ({
    ...width,
    featureId: OnshapeFeatureId.make(`Ffinish${n}_0`),
    featureType,
    name: ["Derived rail", "Lightening pockets", "Finish edges"][n]!,
    parameters:
      n === 0
        ? [
            {
              btType: "BTMParameterReferencePartStudio-3302",
              parameterId: "partStudio",
              namespace: `e${"b1".repeat(12)}::m${"b1".repeat(12)}`,
            },
          ]
        : [],
  }));
  return [...base, ...stations, ...finish];
}
