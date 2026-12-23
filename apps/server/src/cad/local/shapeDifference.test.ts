import { assert, it } from "@effect/vitest";
import { OnshapeFeature } from "@t3tools/contracts";
import { FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Schema from "effect/Schema";

import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { makeBuilder } from "./buildDraft.ts";
import { shapeDifference } from "./shapeDifference.ts";

// Failures these guard against: a hole or fillet of another size passes, or one of the right size in
// another place; a wrong part hides behind others; the same shape is refused; a file read from disk,
// which is a view into a larger buffer, is misread.

const decodeFeatures = Schema.decodeSync(Schema.fromJsonString(Schema.Array(OnshapeFeature)));
const text = JSON.stringify(recorded.features);
/** The bracket with the first `from` after this feature's name replaced. */
const changed = (name: string, from: string, to: string) => {
  const at = text.indexOf(from, text.indexOf(`"name":"${name}"`));
  assert.isAbove(at, 0, `${name} has no ${from}`);
  return text.slice(0, at) + to + text.slice(at + from.length);
};

it("notices another size or place of any face, and accepts the same shape", async () => {
  const build = makeBuilder(await FeatureScriptRuntime.withGeometry(), {
    onFeature: () => undefined,
    onDrawing: () => undefined,
  });
  const shapeOf = (features: string) => {
    const { model, stop } = build({
      draft: features,
      features: decodeFeatures(features),
      references: [],
      mayFail: [],
    });
    assert.isNull(stop, JSON.stringify(stop));
    return model!;
  };
  const real = shapeOf(text);
  // As Node reads a small file: somewhere in the middle of a buffer that others share.
  const shared = Buffer.concat([Buffer.alloc(24, 7), real, Buffer.alloc(64, 7)]);
  const onshape = shared.subarray(24, 24 + real.length);

  assert.isNull(shapeDifference(shapeOf(`${text} `), onshape));
  for (const [name, from, to] of [
    ["Bore", "8 mm", "8.5 mm"],
    ["Corner fillet", "5 mm", "6 mm"],
    ["Root fillet", "2 mm", "2.5 mm"],
    // The same four holes, two of them a millimeter further.
    ["Drill pattern", "60 mm", "61 mm"],
  ] as const)
    assert.isString(shapeDifference(shapeOf(changed(name, from, to)), onshape), name);
  assert.isString(shapeDifference(null, onshape));
  assert.isString(shapeDifference(real, null));
  assert.isNull(shapeDifference(null, null));
});
