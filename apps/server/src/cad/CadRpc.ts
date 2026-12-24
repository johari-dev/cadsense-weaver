import {
  CAD_WS_METHODS,
  CadAssemblyRpcGroup,
  CadBatchRpcGroup,
  CadLocalRpcGroup,
  CadMirrorRpcGroup,
  CadModelRpcGroup,
  CadSessionRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CadAssemblies from "./assembly/CadAssemblies.ts";
import * as CadPlacedDrawing from "./assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "./assembly/CadPlacedParts.ts";
import * as CadPlacedSends from "./assembly/CadPlacedSends.ts";
import * as CadBatches from "./batch/CadBatches.ts";
import * as CadLocalRebuilds from "./local/CadLocalRebuilds.ts";
import * as CadMirror from "./mirror/CadMirror.ts";
import * as CadModels from "./models/CadModels.ts";
import * as OnshapeBridge from "./OnshapeBridge.ts";

/** Built once per connection, so anything shared between clients lives in the services. */
export const layer = Layer.mergeAll(
  CadSessionRpcGroup.toLayer(
    Effect.map(OnshapeBridge.OnshapeBridge, (bridge) =>
      CadSessionRpcGroup.of({ [CAD_WS_METHODS.subscribeSession]: () => bridge.session }),
    ),
  ),
  CadMirrorRpcGroup.toLayer(
    Effect.gen(function* () {
      const mirror = yield* CadMirror.CadMirror;
      const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
      return CadMirrorRpcGroup.of({
        [CAD_WS_METHODS.importPartStudio]: (input) => mirror.importPartStudio(input),
        [CAD_WS_METHODS.startPart]: (input) => Effect.asVoid(mirror.startPart(input, "user")),
        [CAD_WS_METHODS.sync]: (input) =>
          mirror.sync(input).pipe(
            // Parts placed on a robot follow the draft to the ids that it may have got just now.
            Effect.tap(() =>
              drawing
                .adoptIds(input)
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Placed parts did not follow the draft.", { error }),
                  ),
                ),
            ),
          ),
        [CAD_WS_METHODS.readDraft]: (input) => mirror.readDraft(input),
        [CAD_WS_METHODS.updateDraft]: (input) => mirror.updateDraft(input, "user"),
        [CAD_WS_METHODS.readHistory]: (input) => mirror.readHistory(input),
        [CAD_WS_METHODS.readDraftVersion]: (input) => mirror.readDraftVersion(input),
        [CAD_WS_METHODS.saveMilestone]: (input) => mirror.saveMilestone(input, "user"),
        [CAD_WS_METHODS.readMilestone]: (input) => mirror.readMilestone(input),
        [CAD_WS_METHODS.restoreMilestone]: (input) => mirror.restoreMilestone(input),
        [CAD_WS_METHODS.subscribeMilestones]: (input) => mirror.milestones(input),
        [CAD_WS_METHODS.subscribeLocalCopy]: (input) => mirror.status(input),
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
        [CAD_WS_METHODS.subscribeBatch]: (input) => batches.latest(input),
      }),
    ),
  ),
  CadLocalRpcGroup.toLayer(
    Effect.map(CadLocalRebuilds.CadLocalRebuilds, (rebuilds) =>
      CadLocalRpcGroup.of({
        [CAD_WS_METHODS.subscribeLocalRebuild]: (input) => rebuilds.watch(input),
        [CAD_WS_METHODS.rebuildMilestone]: (input) => rebuilds.rebuildMilestone(input),
      }),
    ),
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
      const placed = yield* CadPlacedParts.CadPlacedParts;
      const drawing = yield* CadPlacedDrawing.CadPlacedDrawing;
      return CadAssemblyRpcGroup.of({
        [CAD_WS_METHODS.openAssembly]: (input) => assemblies.open(input),
        [CAD_WS_METHODS.syncAssembly]: (input) => assemblies.sync(input),
        [CAD_WS_METHODS.readAssembly]: (input) => assemblies.read(input),
        [CAD_WS_METHODS.readAssemblyModel]: (input) => assemblies.readModel(input),
        [CAD_WS_METHODS.subscribeAssembly]: (input) => assemblies.status(input),
        [CAD_WS_METHODS.updatePlacing]: (input) => placed.edit(input, "user"),
        [CAD_WS_METHODS.stepPlacing]: (input) => placed.step(input),
        [CAD_WS_METHODS.subscribePlacing]: (input) =>
          Stream.merge(placed.status(input), drawing.follow(input)),
      });
    }),
  ),
);

/** The CAD services behind the RPCs and the agent tools, one instance each for the whole server. */
export const layerServices = CadBatches.layer.pipe(
  Layer.provideMerge(CadPlacedSends.layer),
  Layer.provideMerge(CadPlacedDrawing.layer),
  Layer.provideMerge(CadPlacedParts.layer),
  Layer.provideMerge(Layer.mergeAll(CadAssemblies.layer, CadLocalRebuilds.layer)),
  Layer.provideMerge(CadMirror.layer),
  Layer.provideMerge(CadModels.layer),
  Layer.provideMerge(OnshapeBridge.layer),
);
