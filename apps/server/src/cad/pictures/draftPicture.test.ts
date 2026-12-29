// oxlint-disable effecttsgo/node-builtin-import -- finds the web build and keeps the pictures for people to look at
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type CadOperation, OnshapeFeature, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { importParts } from "../../mcp/toolkits/cad/localCopies.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DesktopBrowserChannel from "../../preview/DesktopBrowserChannel.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as CadModels from "../models/CadModels.ts";
import * as CadPictures from "./CadPictures.ts";
import { localShape } from "./localShape.ts";
import { milestoneShape } from "./milestoneShape.ts";

// From an edit to a picture of it, with nothing stood in for but Onshape: the draft, the engine that
// rebuilds it, the model file, also the first one on a computer, and the built page in the real browser. Runs where CadPictures.test.ts does.

const BROWSER = process.env.T3CODE_TEST_HEADLESS_SHELL;
const WEB_BUILD = NodeURL.fileURLToPath(new URL("../../../../web/dist", import.meta.url));
const KEEP_IN = process.env.T3CODE_TEST_PICTURES;
const thread = ThreadId.make("thread-draft-picture");

const bracket = Schema.decodeSync(Schema.Array(OnshapeFeature))(recorded.features);
const BOSS = bracket.find(({ name }) => name === "Boss")!.featureId;
const decodeFeature = Schema.decodeSync(Schema.fromJsonString(OnshapeFeature));
/** The variable that the thickness of the bracket's base follows. */
const thickness = (expression: string): CadOperation => {
  const variable = bracket.find(({ name }) => name.includes("thk"))!;
  return {
    _tag: "update-feature",
    feature: decodeFeature(JSON.stringify(variable).replace('"12 mm"', JSON.stringify(expression))),
  };
};

it.live.skipIf(!BROWSER)("shows a part and an edit of it that Onshape has not seen", () =>
  Effect.gen(function* () {
    const { mirror, editAsUser, drawAsUser, calls } = yield* importParts(new Map([[thread, []]]));
    const config = { ...(yield* ServerConfig.ServerConfig), staticDir: WEB_BUILD };
    const layerConfig = Layer.succeed(ServerConfig.ServerConfig)(config);
    const layerMirror = Layer.succeed(CadMirror.CadMirror)(mirror);
    const context = yield* Layer.build(
      Layer.mergeAll(
        CadPictures.layer.pipe(
          Layer.provide(DesktopBrowserChannel.layer),
          Layer.provide(
            Layer.succeed(PreviewBrowser.PreviewBrowser)({
              executable: Effect.succeed(BROWSER!),
              installed: Effect.succeedSome(BROWSER!),
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(HostProcess.Environment)({ T3CODE_SERVER_BROWSER_SANDBOX: "0" }),
          ),
        ),
        CadLocalRebuilds.layer.pipe(Layer.provideMerge(layerMirror)),
      ).pipe(
        Layer.provideMerge(CadModels.layer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(layerConfig),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(NodeServices.layer),
      ),
    );
    const pictures = Context.get(context, CadPictures.CadPictures);
    const callsBefore = calls.length;
    const look = Effect.fn("look")(function* (name: string, milestone?: string) {
      const looking =
        milestone === undefined ? localShape(thread) : milestoneShape(thread, milestone);
      const local = yield* looking.pipe(Effect.provide(context));
      if (local.shape === null) throw new Error(local.reason ?? "No shape.");
      const { shape } = local;
      const picture = yield* pictures.draw(shape.modelId, {
        views: ["isometric", { azimuth: 135, elevation: -35 }, "top", "front"],
        fit: [],
        only: [],
        hide: [],
        highlight: [{ id: BOSS, name: "Boss" }],
        highlightCaption: "",
        names: false,
        caption: [{ text: `LOCAL PREVIEW: ${name}`, warning: true }],
      });
      if (KEEP_IN)
        NodeFS.writeFileSync(
          NodePath.join(KEEP_IN, `draft-${name}.jpg`),
          Buffer.from(picture.jpeg, "base64"),
        );
      return { ...picture, shape };
    });

    // A whole part in a Part Studio that is still empty in Onshape.
    yield* drawAsUser(thread, bracket);
    yield* editAsUser(thread, [thickness("20 mm")]);
    const thick = yield* look("20 mm");
    expect(thick.shape.missing).toEqual([]);
    expect(thick.shape.doubts).toEqual([]);
    // The shape says which faces a feature made, or none could be marked.
    expect(thick.unknown).toEqual([]);

    const { revision } = yield* mirror.readDraft({ threadId: thread });
    yield* mirror.saveMilestone({ threadId: thread, revision, name: "Thick" }, "agent");
    yield* editAsUser(thread, [thickness("8 mm")]);
    const thin = yield* look("8 mm");
    // The same bracket but for the 12 mm between them, along one axis.
    const less = thick.size.map((side, axis) => Math.round((side - thin.size[axis]!) * 10) / 10);
    expect(less.toSorted((a, b) => a - b)).toEqual([0, 0, 12]);

    // The milestone is still as it was, and looking at it leaves the draft's own shape alone.
    const kept = yield* look("milestone", "Thick");
    expect(kept.size).toEqual(thick.size);
    expect(kept.shape.doubts).toEqual([]);
    const { revision: draftRevision } = yield* mirror.readDraft({ threadId: thread });
    const { modelId } = thin.shape;
    const source = { _tag: "local", draftRevision, modelId } as const;
    // Fails when that is no longer the draft's shape. Looking at the draft would only build it again.
    yield* Context.get(context, CadModels.CadModels).read({ threadId: thread, source });
    expect(calls.length).toBe(callsBefore);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "cad-draft-picture-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
