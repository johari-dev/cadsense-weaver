import { describe, expect, it } from "vite-plus/test";
import { partStudio, solidVolumes, type Step } from "./partStudio.ts";

/**
 * One cut through several parts at once, as `opBoolean` and `opHole` do it. Sizes are worked out by
 * hand.
 *
 * Ways this goes wrong: parts that share space (a pin modelled into a block with no hole) cut each
 * other too; parts that only touch are joined, or share a face afterwards; a part the tool doesn't
 * reach changes; a part comes out as another one, or with its attributes; a part the tool takes away
 * whole stays; the faces the tool left are found in only one of the parts; what the targets' order
 * is changes the result.
 */

const studio = await partStudio();
const block = (id: string, [x1, y1, z1]: number[], [x2, y2, z2]: number[]) =>
  `fCuboid(context, id + "${id}", { "corner1" : vector(${x1}, ${y1}, ${z1}) * millimeter, "corner2" : vector(${x2}, ${y2}, ${z2}) * millimeter });
   setAttribute(context, { "entities" : qCreatedBy(id + "${id}", EntityType.BODY), "name" : "${id}", "attribute" : 1 });`;
const pin = (id: string, [x, y]: number[], radius: number, [z1, z2]: number[]) =>
  `fCylinder(context, id + "${id}", { "bottomCenter" : vector(${x}, ${y}, ${z1}) * millimeter, "topCenter" : vector(${x}, ${y}, ${z2}) * millimeter, "radius" : ${radius} * millimeter });
   setAttribute(context, { "entities" : qCreatedBy(id + "${id}", EntityType.BODY), "name" : "${id}", "attribute" : 1 });`;
const targets = (ids: readonly string[]) =>
  `qUnion([${ids.map((id) => `qCreatedBy(id + "${id}", EntityType.BODY)`).join(", ")}])`;
const cut = (ids: readonly string[], operation = "SUBTRACTION") =>
  `opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "tool", EntityType.BODY), "targets" : ${targets(ids)}, "operationType" : BooleanOperationType.${operation} });`;
/** Prints each part's volume and face count by its own attribute, and the bodies its id finds. */
const report = (ids: readonly string[]) =>
  ids
    .map(
      (id) => `{
        const bodies = qHasAttribute("${id}");
        println("${id} " ~ size(evaluateQuery(context, bodies)) ~ " " ~ (isQueryEmpty(context, bodies) ? 0 : roundToPrecision(evVolume(context, { "entities" : bodies, "accuracy" : VolumeAccuracy.HIGH }) / millimeter ^ 3, 3)) ~ " " ~ size(evaluateQuery(context, qOwnedByBody(bodies, EntityType.FACE))) ~ " " ~ size(evaluateQuery(context, qCreatedBy(id + "${id}", EntityType.BODY))));
      }`,
    )
    .join("\n");

/** Runs the steps, and gives each part's bodies, volume, faces, and bodies found by its id. */
function run(ids: readonly string[], ...body: string[]) {
  const steps: Step[] = [{ body: [...body, report(ids)].join("\n") }];
  const result = studio.run(steps);
  const last = result.features.at(-1)!;
  expect(last.status, last.fault?.message ?? last.message ?? last.statusEnum ?? "").toBe("OK");
  const parts = Object.fromEntries(
    last.console.map((text) => {
      const [id, bodies, volume, faces, byId] = text.trim().split(" ");
      return [id!, [bodies, volume, faces, byId].map(Number)];
    }),
  );
  return { parts, volumes: solidVolumes(result), run: result };
}

/** A 30 x 20 x 10 block with a pin of radius 3 through it that stands 6 out. */
const PIN = Math.PI * 9;
const withPin = [block("block", [0, 0, 0], [30, 20, 10]), pin("pin", [15, 10], 3, [2, 16])];

describe("cutting several parts at once", () => {
  it("cuts overlapping parts as if each were alone", () => {
    for (const order of [
      ["block", "pin"],
      ["pin", "block"],
    ]) {
      // Only the pin's end is cut off.
      const top = run(
        ["block", "pin"],
        ...withPin,
        block("tool", [-5, -5, 13], [40, 40, 30]),
        cut(order),
      );
      expect(top.volumes).toHaveLength(2);
      expect(top.parts["block"]).toEqual([1, 6000, 6, 1]);
      expect(top.parts["pin"]).toEqual([1, expect.closeTo(PIN * 11, 2), 3, 1]);

      // Both are cut along the middle.
      const half = run(
        ["block", "pin"],
        ...withPin,
        block("tool", [-5, 10, -5], [40, 40, 30]),
        cut(order),
      );
      expect(half.volumes).toHaveLength(2);
      expect(half.parts["block"]).toEqual([1, 3000, 6, 1]);
      expect(half.parts["pin"]).toEqual([1, expect.closeTo((PIN * 14) / 2, 2), 4, 1]);
    }
  });

  it("keeps what lies in the tool of each, and drops what doesn't", () => {
    const { parts, volumes } = run(
      ["block", "pin", "far"],
      ...withPin,
      block("far", [100, 0, 0], [110, 10, 10]),
      block("tool", [-5, 10, -5], [40, 40, 30]),
      cut(["block", "pin", "far"], "SUBTRACT_COMPLEMENT"),
    );
    expect(volumes).toHaveLength(2);
    expect(parts["block"]).toEqual([1, 3000, 6, 1]);
    expect(parts["pin"]).toEqual([1, expect.closeTo((PIN * 14) / 2, 2), 4, 1]);
    expect(parts["far"]).toEqual([0, 0, 0, 0]);
  });

  it("leaves parts it doesn't reach, takes away ones it covers, and keeps touching ones apart", () => {
    const ids = ["left", "right", "small", "far"];
    const {
      parts,
      volumes,
      run: result,
    } = run(
      ids,
      block("left", [0, 0, 0], [10, 10, 10]),
      block("right", [10, 0, 0], [20, 10, 10]),
      block("small", [8, 2, 2], [12, 4, 4]),
      block("far", [50, 0, 0], [60, 10, 10]),
      pin("tool", [10, 5], 4, [-1, 11]),
      cut(ids),
    );
    const side = 1000 - Math.PI * 80;
    expect(volumes).toHaveLength(3);
    expect(parts["left"]).toEqual([1, expect.closeTo(side, 2), 8, 1]);
    expect(parts["right"]).toEqual([1, expect.closeTo(side, 2), 8, 1]);
    expect(parts["small"]).toEqual([0, 0, 0, 0]);
    expect(parts["far"]).toEqual([1, 1000, 6, 1]);
    // No face belongs to two parts.
    const faces = [...result.geometry!.entities.values()].filter(
      ({ type, bodyType }) => type === "FACE" && bodyType === "SOLID",
    );
    expect(faces.some((a) => faces.some((b) => a !== b && a.shape.IsSame(b.shape)))).toBe(false);
  });

  it("finds the walls the tool left in every part", () => {
    const { run: result } = run(
      ["block", "pin"],
      ...withPin,
      pin("tool", [15, 10], 1, [-5, 30]),
      cut(["block", "pin"]),
      `println("walls " ~ size(evaluateQuery(context, qGeometry(qCreatedBy(id + "tool", EntityType.FACE), GeometryType.CYLINDER))) ~ " 0 0 0");`,
    );
    const walls = result.features.at(-1)!.console.find((text) => text.startsWith("walls"));
    expect(walls?.trim()).toBe("walls 2 0 0 0");
  });

  it("drills one hole through overlapping parts", () => {
    const { parts, volumes } = run(
      ["block", "pin"],
      ...withPin,
      `opHole(context, id + "hole", {
        "holeDefinition" : holeDefinition([
          holeProfile(HolePositionReference.TARGET_START, -1 * millimeter, 0 * millimeter),
          holeProfile(HolePositionReference.TARGET_START, -1 * millimeter, 1 * millimeter),
          holeProfile(HolePositionReference.LAST_TARGET_END, 1 * millimeter, 1 * millimeter),
          holeProfile(HolePositionReference.LAST_TARGET_END, 1 * millimeter, 0 * millimeter)
        ]),
        "axes" : [line(vector(15, 10, 20) * millimeter, vector(0, 0, -1))],
        "targets" : ${targets(["block", "pin"])}
      });`,
    );
    expect(volumes).toHaveLength(2);
    expect(parts["block"]).toEqual([1, expect.closeTo(6000 - Math.PI * 10, 2), 7, 1]);
    expect(parts["pin"]).toEqual([1, expect.closeTo(PIN * 14 - Math.PI * 14, 2), 4, 1]);
  });
});
