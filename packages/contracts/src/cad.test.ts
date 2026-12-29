import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CadLocalRebuild, CadLocalResult } from "./cadLocalRebuild.ts";
import { CadModelFile } from "./cadModel.ts";
import { OnshapeCall } from "./cadOnshape.ts";
import { CAD_WS_METHODS } from "./cadRpc.ts";
import { WsRpcGroup } from "./rpc.ts";

// Failures these guard against: a feature loses a field we do not type on its way to a client and
// back, so Apply writes a damaged feature; the read route accepts a write before the user clicked
// Apply, or the apply route takes a write for no particular account; a path reaches another host or slips past the bridge's allowlist.

const updateDraft = WsRpcGroup.requests.get(CAD_WS_METHODS.updateDraft);
if (updateDraft === undefined) throw new Error("cad.updateDraft is not registered");
const wire = Schema.toCodecJson(updateDraft.payloadSchema);
const decodeWire = Schema.decodeUnknownSync(wire);
const encodeWire = Schema.encodeUnknownSync(wire);
const decodeModelFile = Schema.decodeUnknownExit(CadModelFile);
const decodeLocalResult = Schema.decodeUnknownExit(CadLocalResult);
const decodeCall = Schema.decodeUnknownExit(OnshapeCall, { onExcessProperty: "error" });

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

const accountId = "0123456789abcdef01234567";
const source = {
  documentId: accountId,
  workspaceId: accountId,
  elementId: accountId,
  microversionId: accountId,
};

describe("CAD contracts", () => {
  it("carries a temporary size overlay separately from any readable model or rebuild result", () => {
    const estimate = {
      source,
      draftRevision: 4,
      baseModelId: "saved",
      relativeUrl: "/assets/temporary/estimate.cadm",
      byteLength: 128,
      modelId: "estimate-1",
    };
    const decode = Schema.decodeUnknownSync(CadLocalRebuild);
    const state = { rebuilding: 4, result: null };
    expect(decode({ ...state, estimate: { ...estimate, level: "proven" } })).toEqual({
      ...state,
      estimate,
    });
    expect(Exit.isFailure(decodeLocalResult(estimate))).toBe(true);
    expect(Exit.isFailure(decodeModelFile(estimate))).toBe(true);
  });

  it("keeps each drawing’s edits with its own revision", () => {
    const coverage = {
      source,
      features: [{ featureId: "F", name: "Mirror 1", drawn: false, reason: "No solid" }],
      sizes: [{ elementId: accountId, name: "height", drawn: true }],
    };
    const state = {
      rebuilding: 4,
      result: {
        draftRevision: 3,
        features: [],
        stop: null,
        leftOut: [],
        modelId: null,
        coverage: { source, features: [], sizes: [] },
      },
      estimate: {
        source,
        draftRevision: 4,
        baseModelId: "base",
        modelId: "temp",
        relativeUrl: "/temp",
        byteLength: 10,
        coverage,
      },
    };
    const codec = Schema.toCodecJson(CadLocalRebuild);
    expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(state))).toEqual(state);
  });

  it("binds shape comparisons to both models and accepts a failed feature without a shape", () => {
    const state = { rebuilding: null, result: null };
    const models = { localModelId: "local", onshapeModelId: "branch" };
    const cause = { _tag: "different", partId: "p", name: "Plate", off: 0.001 };
    const verdict = { _tag: "disagrees", draftRevision: 3, models, causes: [cause] };
    const codec = Schema.toCodecJson(CadLocalRebuild);
    const decode = Schema.decodeUnknownSync(codec);
    const encode = Schema.encodeSync(codec);
    const problem = {
      featureId: "F",
      featureType: "fillet",
      name: "Fillet 1",
      status: "ERROR",
      parameterId: null,
      operationIndex: 0,
      reason: null,
      brokenBefore: false,
    };
    const failed = { _tag: "disagrees", draftRevision: 3, causes: [{ _tag: "failed", problem }] };
    for (const message of [
      state,
      { ...state, verdict },
      { ...state, verdict: failed },
      { ...state, verdict: { _tag: "agrees", draftRevision: 3, models } },
    ]) {
      expect(encode(decode(message))).toEqual(message);
    }
    expect(() => decode({ ...state, verdict: { ...verdict, causes: [] } })).toThrow();
    expect(() => decode({ ...state, verdict: { ...failed, causes: [cause] } })).toThrow();
    expect(() =>
      decode({ ...state, verdict: { ...verdict, causes: [{ ...cause, name: "" }] } }),
    ).toThrow();
  });

  it("keeps every field of a feature across the RPC", () => {
    const payload = {
      threadId: "thread-1",
      revision: 3,
      operations: [
        { _tag: "add-feature", feature, afterFeatureId: null },
        { _tag: "update-feature", feature },
      ],
    };

    expect(encodeWire(decodeWire(payload))).toEqual(payload);
  });

  it("writes only on the apply route", () => {
    const accepts = (call: object) =>
      Exit.isSuccess(
        decodeCall({
          path: "/partstudios/d/1/w/2/e/3/features",
          ...call,
        }),
      );

    expect(accepts({ route: "read", method: "GET" })).toBe(true);
    expect(accepts({ route: "apply", accountId, method: "GET" })).toBe(true);
    expect(accepts({ route: "apply", accountId, method: "POST", body: { feature } })).toBe(true);
    expect(accepts({ route: "apply", method: "POST", body: { feature } })).toBe(false);
    expect(accepts({ route: "read", method: "POST", body: { feature } })).toBe(false);
    expect(accepts({ route: "read", method: "DELETE" })).toBe(false);
  });

  it("lets the read route POST only to evaluate FeatureScript", () => {
    const id = accountId;
    const studio = `/partstudios/d/${id}/w/${id}/e/${id}`;
    const accepts = (path: string, method = "POST") =>
      Exit.isSuccess(decodeCall({ route: "read", method, path, body: { script: "" } }));

    expect(accepts(`${studio}/featurescript`)).toBe(true);
    expect(accepts(`/partstudios/d/${id}/m/${id}/e/${id}/featurescript`)).toBe(true);
    for (const path of [
      `${studio}/features`,
      `${studio}/features/updates`,
      `${studio}/featurescript/x`,
      `${studio}/featurescript\n`,
      `${studio}/features/../featurescript`,
      `/x${studio}/featurescript`,
      `/partstudios/d/${id}/x/${id}/e/${id}/featurescript`,
      `/documents/${id}/workspaces/${id}/merge`,
    ]) {
      expect(accepts(path), path).toBe(false);
    }
    expect(accepts(`${studio}/featurescript`, "DELETE")).toBe(false);
  });

  // Guards against a shape built on this computer that passes for Onshape's, or claims to hold more
  // of the draft than it does.
  it("gives a version of Onshape's to its own shapes and to no local one", () => {
    const file = { modelId: "m", relativeUrl: "/m", byteLength: 1 };
    const synced = { ...file, source: { _tag: "synced", base: null } };
    const batch = { ...file, source: { _tag: "batch", batchId: "b" } };
    const local = { ...file, source: { _tag: "local", draftRevision: 3, modelId: "m" } };

    expect(Exit.isSuccess(decodeModelFile({ ...synced, microversionId: accountId }))).toBe(true);
    expect(Exit.isSuccess(decodeModelFile({ ...batch, microversionId: accountId }))).toBe(true);
    expect(Exit.isSuccess(decodeModelFile(synced))).toBe(false);
    expect(Exit.isSuccess(decodeModelFile(batch))).toBe(false);
    expect(decodeModelFile({ ...local, microversionId: accountId })).toEqual(Exit.succeed(local));
  });

  it("refuses a local rebuild that contradicts itself", () => {
    const built = (featureId: string, status = "OK") => ({
      featureId,
      status,
      message: null,
      parameterId: null,
    });
    const complete = {
      draftRevision: 3,
      features: [built("A"), built("B")],
      stop: null,
      leftOut: [],
      modelId: "m",
    };
    const stop = { featureId: "B", reason: "not-supported", message: "Not yet." };
    const added = { featureId: "B", name: "B", change: "added" };
    const stopped = {
      ...complete,
      features: [built("A"), built("B", "NOT_BUILT")],
      stop,
      leftOut: [added],
    };
    const distrusted = {
      ...stopped,
      stop: { ...stop, featureId: null, reason: "differs-from-onshape" },
      modelId: null,
    };
    const accepts = (result: object) => Exit.isSuccess(decodeLocalResult(result));

    const failed = {
      ...stopped,
      features: [built("A", "ERROR"), built("B"), built("C", "ERROR"), built("D", "NOT_BUILT")],
      stop: { ...stop, featureId: "C", reason: "failed" },
      leftOut: [],
    };
    const crashed = { ...stopped, stop: { ...stop, featureId: null, reason: "crashed" } };
    const empty = { ...complete, features: [], modelId: null };

    for (const result of [complete, stopped, distrusted, failed, crashed, empty])
      expect(accepts(result)).toBe(true);
    expect(accepts({ ...stopped, stop: null, leftOut: [] })).toBe(false);
    expect(accepts({ ...complete, leftOut: [added] })).toBe(false);
    expect(accepts({ ...stopped, stop: { ...stop, featureId: "C" } })).toBe(false);
    expect(accepts({ ...distrusted, modelId: "m" })).toBe(false);
    // What is built is the start of the list, and ends at the stop.
    const [a, b] = [built("A"), built("B")];
    expect(accepts({ ...stopped, features: [built("A", "NOT_BUILT"), b] })).toBe(false);
    expect(accepts({ ...crashed, modelId: null, features: [built("A", "NOT_BUILT"), b] })).toBe(
      false,
    );
    expect(accepts({ ...stopped, features: [a, b] })).toBe(false);
    expect(accepts({ ...stopped, features: [a, built("B", "NOT_BUILT"), built("C")] })).toBe(false);
    expect(accepts({ ...stopped, features: [a, built("B", "ERROR")] })).toBe(false);
    expect(accepts({ ...stopped, stop: { ...stop, reason: "failed" } })).toBe(false);
    expect(accepts({ ...empty, modelId: "m" })).toBe(false);
    expect(accepts({ ...stopped, features: [built("B", "NOT_BUILT")] })).toBe(false);
  });

  it("only accepts paths below the API root", () => {
    const accepts = (path: string) =>
      Exit.isSuccess(decodeCall({ route: "read", method: "GET", path }));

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
