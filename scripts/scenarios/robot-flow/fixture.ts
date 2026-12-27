/** A tall lift driven by one shared dimension. All dimensions here are millimetres. */
import { OnshapeFeatureId, type OnshapeFeature } from "@t3tools/contracts";
import { withParameter } from "../../../apps/server/src/cad/batch/FakeOnshape.testkit.ts";

export const lift = { part: "Lift plate", size: "liftHeight", before: 900, after: 1500 } as const;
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
