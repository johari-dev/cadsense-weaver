import {
  CAD_WS_METHODS,
  CadAssemblyRpcGroup,
  CadBatchRpcGroup,
  CadLinkRpcGroup,
  CadLocalRpcGroup,
  CadMirrorRpcGroup,
  CadModelRpcGroup,
  CadNotAvailableError,
  CadSessionRpcGroup,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { issueCadEstimate } from "../assets/AssetAccess.ts";
import { AssetSigner } from "../assets/AssetSigner.ts";
import * as CadAssemblies from "./assembly/CadAssemblies.ts";
import * as CadBoughtParts from "./assembly/CadBoughtParts.ts";
import * as CadPartAndRobot from "./assembly/CadPartAndRobot.ts";
import * as CadPlacedDrawing from "./assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "./assembly/CadPlacedParts.ts";
import * as CadPlacedSends from "./assembly/CadPlacedSends.ts";
import * as CadBatches from "./batch/CadBatches.ts";
import { CAD_PLACING_ENABLED } from "./enabled.ts";
import * as CadLinkProjects from "./links/CadLinkProjects.ts";
import * as CadLinks from "./links/CadLinks.ts";
import * as CadLocalRebuilds from "./local/CadLocalRebuilds.ts";
import { withDrawingWarnings } from "./local/drawingWarnings.ts";
import * as CadDrives from "./mechanism/CadDrives.ts";
import * as CadMirror from "./mirror/CadMirror.ts";
import * as CadRequests from "./mirror/CadRequests.ts";
import * as CadModels from "./models/CadModels.ts";
import * as OnshapeBridge from "./OnshapeBridge.ts";

/** Built once per connection, so anything shared between clients lives in the services. */
export const layer = Layer.mergeAll(
  CadSessionRpcGroup.toLayer(
    Effect.map(OnshapeBridge.OnshapeBridge, (bridge) =>
      CadSessionRpcGroup.of({ [CAD_WS_METHODS.subscribeSession]: () => bridge.session }),
    ),
  ),
  CadLinkRpcGroup.toLayer(
    Effect.gen(function* () {
      const links = yield* CadLinks.CadLinks;
      const together = yield* CadPartAndRobot.CadPartAndRobot;
      const linkProjects = yield* CadLinkProjects.CadLinkProjects;
      return CadLinkRpcGroup.of({
        [CAD_WS_METHODS.preloadAssembly]: together.preload,
        [CAD_WS_METHODS.readLink]: (input) => links.read(input),
        [CAD_WS_METHODS.openLink]: (input) => linkProjects.open(input),
      });
    }),
  ),
  CadMirrorRpcGroup.toLayer(
    Effect.gen(function* () {
      const mirror = yield* CadMirror.CadMirror;
      const batches = yield* CadBatches.CadBatches;
      const together = yield* CadPartAndRobot.CadPartAndRobot;
      const placed = yield* CadPlacedParts.CadPlacedParts;
      return CadMirrorRpcGroup.of({
        [CAD_WS_METHODS.importPartStudio]: (input) =>
          together.openPart(input, (replace) =>
            input.onlyOver === undefined
              ? replace
              : placed.whileAsSeen(
                  { threadId: input.threadId, ...input.onlyOver.placing },
                  replace,
                ),
          ),
        [CAD_WS_METHODS.startPart]: (input) => Effect.asVoid(mirror.startPart(input, "user")),
        [CAD_WS_METHODS.sync]: (input) => batches.sync(input),
        [CAD_WS_METHODS.readDraft]: (input) => mirror.readDraft(input),
        [CAD_WS_METHODS.updateDraft]: (input) => mirror.updateDraft(input, "user"),
        [CAD_WS_METHODS.readHistory]: (input) => mirror.readHistory(input),
        [CAD_WS_METHODS.readDraftVersion]: (input) => mirror.readDraftVersion(input),
        [CAD_WS_METHODS.saveMilestone]: (input) => mirror.saveMilestone(input, "user"),
        [CAD_WS_METHODS.readMilestone]: (input) => mirror.readMilestone(input),
        [CAD_WS_METHODS.restoreMilestone]: (input) => mirror.restoreMilestone(input),
        [CAD_WS_METHODS.subscribeMilestones]: (input) => mirror.milestones(input),
        [CAD_WS_METHODS.subscribeRequests]: (input) => mirror.requests(input),
        [CAD_WS_METHODS.subscribeLocalCopy]: (input) => together.partStatus(input),
      });
    }),
  ),
  CadBatchRpcGroup.toLayer(
    Effect.map(CadBatches.CadBatches, (batches) =>
      CadBatchRpcGroup.of({
        [CAD_WS_METHODS.setTarget]: (input) => batches.setTarget(input),
        [CAD_WS_METHODS.apply]: (input) => batches.apply(input),
        [CAD_WS_METHODS.merge]: (input) => batches.merge(input),
        [CAD_WS_METHODS.checkMerge]: (input) => batches.checkMerge(input),
        [CAD_WS_METHODS.discard]: (input) => batches.discard(input),
        [CAD_WS_METHODS.stopSend]: (input) => batches.stopSend(input),
        [CAD_WS_METHODS.subscribeBatch]: (input) => batches.latest(input),
      }),
    ),
  ),
  CadLocalRpcGroup.toLayer(
    Effect.gen(function* () {
      const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
      const signer = yield* AssetSigner;
      const random = yield* SecureRandom.SecureRandom;
      const batches = yield* CadBatches.CadBatches;
      const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
      const bridge = yield* OnshapeBridge.OnshapeBridge;
      return CadLocalRpcGroup.of({
        [CAD_WS_METHODS.subscribeLocalRebuild]: (input) =>
          input.preview
            ? bridge.session.pipe(
                Stream.map((session) => (session._tag === "signed-in" ? session.accountId : null)),
                Stream.catch(() => Stream.empty),
                // A saved sign-in can take seconds to check. Start the local drawing now.
                Stream.prepend([null]),
                Stream.changes,
                Stream.switchMap(() =>
                  rebuilds
                    .withEstimates(
                      input,
                      drawing.withDraft(input, batches.watchDraft(input), batches.previewFor),
                      (bytes) =>
                        issueCadEstimate(bytes).pipe(
                          Effect.provideService(AssetSigner, signer),
                          Effect.provideService(SecureRandom.SecureRandom, random),
                        ),
                    )
                    .pipe(withDrawingWarnings),
                ),
              )
            : rebuilds.watch(input).pipe(withDrawingWarnings),
        [CAD_WS_METHODS.rebuildMilestone]: (input) => rebuilds.rebuildMilestone(input),
      });
    }),
  ),
  CadModelRpcGroup.toLayer(
    Effect.map(CadModels.CadModels, (models) =>
      CadModelRpcGroup.of({
        [CAD_WS_METHODS.readModel]: (input) => models.read(input),
      }),
    ),
  ),
  CadAssemblyRpcGroup.toLayer(
    Effect.gen(function* () {
      const assemblies = yield* CadAssemblies.CadAssemblies;
      const drives = yield* CadDrives.CadDrives;
      const placed = yield* CadPlacedParts.CadPlacedParts;
      const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
      const bought = yield* CadBoughtParts.CadBoughtParts;
      const together = yield* CadPartAndRobot.CadPartAndRobot;
      return CadAssemblyRpcGroup.of({
        [CAD_WS_METHODS.openAssembly]: (input) => together.openRobot(input),
        [CAD_WS_METHODS.syncAssembly]: (input) => together.syncRobot(input),
        [CAD_WS_METHODS.cancelAssembly]: (input) => assemblies.cancel(input),
        [CAD_WS_METHODS.readAssembly]: (input) => assemblies.read(input),
        [CAD_WS_METHODS.readAssemblyThumbnail]: (input) => assemblies.readThumbnail(input),
        [CAD_WS_METHODS.readAssemblyModel]: (input) => assemblies.readModel(input),
        [CAD_WS_METHODS.subscribeAssembly]: (input) => together.robotStatus(input),
        [CAD_WS_METHODS.subscribeDrive]: (input) => drives.watch(input),
        [CAD_WS_METHODS.reviewDrive]: ({ threadId, revision, change }) =>
          Effect.asVoid(
            change.action === "accept"
              ? drives.accept({ threadId, revision })
              : drives.propose({ threadId, revision, proposal: change.proposal }),
          ),
        [CAD_WS_METHODS.updatePlacing]: (input) => placed.edit(input, "user"),
        [CAD_WS_METHODS.stepPlacing]: (input) => placed.step(input),
        [CAD_WS_METHODS.subscribePlacing]: (input) =>
          Stream.merge(placed.status(input), drawing.follow(input)),
        // Without it the panel offers no field, because nothing could come of it.
        [CAD_WS_METHODS.loadBoughtPart]: (input) =>
          CAD_PLACING_ENABLED ? bought.load(input) : Effect.fail(new CadNotAvailableError()),
        [CAD_WS_METHODS.forgetBoughtPart]: (input) => bought.forget(input),
        [CAD_WS_METHODS.subscribeBoughtParts]: (input) =>
          CAD_PLACING_ENABLED ? bought.status(input) : Stream.fail(new CadNotAvailableError()),
      });
    }),
  ),
);

/** The CAD services behind the RPCs and the agent tools, one instance each for the whole server. */
export const layerServices = Layer.merge(CadBatches.layer, CadDrives.layer).pipe(
  Layer.provideMerge(CadPlacedSends.layer),
  Layer.provideMerge(CadPlacedDrawing.layer),
  Layer.provideMerge(CadPlacedParts.layer),
  Layer.provideMerge(CadBoughtParts.layer),
  Layer.provideMerge(Layer.mergeAll(CadLinks.layer, CadLinkProjects.layer)),
  Layer.provideMerge(CadPartAndRobot.layer),
  Layer.provideMerge(CadLocalRebuilds.layer),
  Layer.provideMerge(CadAssemblies.layer),
  Layer.provideMerge(CadMirror.layer.pipe(Layer.provide(CadRequests.layer))),
  Layer.provideMerge(CadModels.layer),
  Layer.provideMerge(OnshapeBridge.layer),
);
