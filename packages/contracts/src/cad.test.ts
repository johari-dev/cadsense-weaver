import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { OnshapeCall } from "./cadOnshape.ts";
import { CAD_WS_METHODS } from "./cadRpc.ts";
import { WsRpcGroup } from "./rpc.ts";

// Ways these contracts can fail their callers:
// - a feature loses or changes a field we do not type on its way to a client and back, so Apply
//   writes a damaged feature to Onshape
// - a write is accepted on the read route, before the user clicked Apply
// - a path reaches another host, or carries its own query past the bridge's allowlist

const feature = {
  btType: "BTMFeature-134",
  featureId: "FZeqgoiXwLDfiwT/+0",
  featureType: "extrude",
  name: " Extrude 1 ",
  suppressed: false,
  namespace: "",
  parameters: [
    {
      btType: "BTMParameterQuantity-147",
      parameterId: "depth",
      expression: "#width / 2",
      value: 0.012700000000000001,
      units: null,
    },
  ],
  subFeatures: [],
  suppressionState: null,
  addedByAFutureVersion: { nested: [1, "two", { three: true }] },
};

describe("CAD contracts", () => {
  it("keeps every field of a feature across the RPC", () => {
    const updateDraft = WsRpcGroup.requests.get(CAD_WS_METHODS.updateDraft);
    if (updateDraft === undefined) throw new Error("cad.updateDraft is not registered");
    const wire = Schema.toCodecJson(updateDraft.payloadSchema);
    const payload = {
      threadId: "thread-1",
      revision: 3,
      operations: [
        { _tag: "add-feature", feature, afterFeatureId: null },
        { _tag: "update-feature", feature },
      ],
    };

    const decoded = Schema.decodeUnknownSync(wire)(payload);
    expect(Schema.encodeUnknownSync(wire)(decoded)).toEqual(payload);
  });

  it("writes only on the apply route", () => {
    const accepts = (call: object) =>
      Exit.isSuccess(
        Schema.decodeUnknownExit(OnshapeCall, { onExcessProperty: "error" })({
          path: "/partstudios/d/1/w/2/e/3/features",
          ...call,
        }),
      );

    expect(accepts({ route: "read", method: "GET" })).toBe(true);
    expect(accepts({ route: "apply", method: "GET" })).toBe(true);
    expect(accepts({ route: "apply", method: "POST", body: { feature } })).toBe(true);
    expect(accepts({ route: "read", method: "POST", body: { feature } })).toBe(false);
    expect(accepts({ route: "read", method: "DELETE" })).toBe(false);
  });

  it("only accepts paths below the API root", () => {
    const accepts = (path: string) =>
      Exit.isSuccess(Schema.decodeUnknownExit(OnshapeCall)({ route: "read", method: "GET", path }));

    expect(accepts("/partstudios/d/1/w/2/e/3/features/featureid/F%2F0")).toBe(true);
    for (const path of [
      "https://other.example/x",
      "//other.example/x",
      "/\\other.example/x",
      "users/sessioninfo",
      "/documents/d/1?x=1",
      "/documents/d/1#x",
      "/documents/../../admin",
      "/documents/%2e%2E/admin",
      "/documents/.",
    ]) {
      expect(accepts(path), path).toBe(false);
    }
  });
});
