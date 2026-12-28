import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { CAD_WS_METHODS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";

const localCopy = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:cad:local-copy",
  tag: CAD_WS_METHODS.subscribeLocalCopy,
});

const assembly = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:cad:assembly",
  tag: CAD_WS_METHODS.subscribeAssembly,
});

/** For what changes only with the draft. The local copy's status says when that is. */
const rereadOnNewRevision = {
  staleTimeMs: Number.POSITIVE_INFINITY,
  refreshTrigger: (target: Parameters<typeof localCopy>[0]) =>
    Atom.map(
      localCopy(target),
      (result) => AsyncResult.getOrElse(result, () => null)?.copy?.draftRevision ?? null,
    ),
};

/**
 * The CAD calls a client makes. Only `preloadAssembly`, `readLink`, `openLink`, `importPartStudio`, `setTarget`, `sync`, `apply`, `merge`, `checkMerge`,
 * `discard`, `openAssembly`, `readAssemblyThumbnail`, `syncAssembly` and the visible panel’s preview subscription reach Onshape.
 */
export const cadEnvironment = {
  session: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:session",
    tag: CAD_WS_METHODS.subscribeSession,
  }),
  localCopy,
  assembly,
  reviewDrive: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:review-drive",
    tag: CAD_WS_METHODS.reviewDrive,
  }),
  drive: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:drive",
    tag: CAD_WS_METHODS.subscribeDrive,
    idleTtlMs: 0,
  }),
  /** What it is made of, read again when the assembly's status names another revision. */
  assemblyPieces: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:assembly-pieces",
    tag: CAD_WS_METHODS.readAssembly,
    staleTimeMs: Number.POSITIVE_INFINITY,
    refreshTrigger: (target) =>
      Atom.map(
        assembly(target),
        (result) => AsyncResult.getOrElse(result, () => null)?.revision ?? null,
      ),
  }),
  assemblyThumbnail: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:assembly-thumbnail",
    tag: CAD_WS_METHODS.readAssemblyThumbnail,
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 0,
  }),
  preloadAssembly: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:preload-assembly",
    tag: CAD_WS_METHODS.preloadAssembly,
  }),
  /** What a pasted link leads to. Changes nothing. */
  readLink: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:read-link",
    tag: CAD_WS_METHODS.readLink,
  }),
  /** Opens it in a thread that need not exist yet, and gives the project of its document. */
  openLink: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:open-link",
    tag: CAD_WS_METHODS.openLink,
  }),
  openAssembly: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:open-assembly",
    tag: CAD_WS_METHODS.openAssembly,
  }),
  syncAssembly: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:sync-assembly",
    tag: CAD_WS_METHODS.syncAssembly,
  }),
  cancelAssembly: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:cancel-assembly",
    tag: CAD_WS_METHODS.cancelAssembly,
  }),
  /** Only for whoever shows the robot: the server draws the placed parts for as long as somebody listens. */
  placing: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:placing",
    tag: CAD_WS_METHODS.subscribePlacing,
    idleTtlMs: 5_000,
  }),
  /** Fails with `CadNotAvailableError` where parts cannot be placed yet. */
  boughtParts: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:bought-parts",
    tag: CAD_WS_METHODS.subscribeBoughtParts,
  }),
  loadBoughtPart: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:load-bought-part",
    tag: CAD_WS_METHODS.loadBoughtPart,
  }),
  forgetBoughtPart: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:forget-bought-part",
    tag: CAD_WS_METHODS.forgetBoughtPart,
  }),
  updatePlacing: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:update-placing",
    tag: CAD_WS_METHODS.updatePlacing,
  }),
  stepPlacing: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:step-placing",
    tag: CAD_WS_METHODS.stepPlacing,
  }),
  batch: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:batch",
    tag: CAD_WS_METHODS.subscribeBatch,
  }),
  /** Fails with `CadNotAvailableError` where the server cannot rebuild a draft itself. */
  localRebuild: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:local-rebuild",
    tag: CAD_WS_METHODS.subscribeLocalRebuild,
  }),
  /** Stop requesting remote work as soon as the last visible panel closes. */
  preview: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:preview",
    tag: CAD_WS_METHODS.subscribeLocalRebuild,
    idleTtlMs: 0,
  }),
  draft: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:draft",
    tag: CAD_WS_METHODS.readDraft,
    staleTimeMs: Number.POSITIVE_INFINITY,
    refreshTrigger: (target) =>
      Atom.map(localCopy(target), (result) => {
        const copy = AsyncResult.getOrElse(result, () => null)?.copy;
        return copy ? `${copy.draftRevision}/${copy.tableUsersKnown ?? false}` : null;
      }),
  }),
  history: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:history",
    tag: CAD_WS_METHODS.readHistory,
    ...rereadOnNewRevision,
  }),
  /** Oldest first, from every Part Studio this thread has had. */
  milestones: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:milestones",
    tag: CAD_WS_METHODS.subscribeMilestones,
  }),
  /** The messages that changed the draft, oldest first. */
  requests: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:requests",
    tag: CAD_WS_METHODS.subscribeRequests,
  }),
  /** As going back to it now would give it. That depends on the base, so a sync can change it. */
  milestone: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:cad:milestone",
    tag: CAD_WS_METHODS.readMilestone,
    ...rereadOnNewRevision,
  }),
  /** Ends with the call, which can take minutes. See `useMilestoneShape`. */
  rebuildMilestone: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:rebuild-milestone",
    tag: CAD_WS_METHODS.rebuildMilestone,
  }),
  saveMilestone: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:save-milestone",
    tag: CAD_WS_METHODS.saveMilestone,
  }),
  restoreMilestone: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:restore-milestone",
    tag: CAD_WS_METHODS.restoreMilestone,
  }),
  readDraftVersion: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:read-draft-version",
    tag: CAD_WS_METHODS.readDraftVersion,
  }),
  updateDraft: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:update-draft",
    tag: CAD_WS_METHODS.updateDraft,
  }),
  importPartStudio: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:import",
    tag: CAD_WS_METHODS.importPartStudio,
  }),
  startPart: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:start-part",
    tag: CAD_WS_METHODS.startPart,
  }),
  setTarget: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:set-target",
    tag: CAD_WS_METHODS.setTarget,
  }),
  sync: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:sync",
    tag: CAD_WS_METHODS.sync,
  }),
  apply: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:apply",
    tag: CAD_WS_METHODS.apply,
  }),
  merge: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:merge",
    tag: CAD_WS_METHODS.merge,
  }),
  checkMerge: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:check-merge",
    tag: CAD_WS_METHODS.checkMerge,
  }),
  stopSend: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:stop-send",
    tag: CAD_WS_METHODS.stopSend,
  }),
  discard: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:cad:discard",
    tag: CAD_WS_METHODS.discard,
  }),
};
