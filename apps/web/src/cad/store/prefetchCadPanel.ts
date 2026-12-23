import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { cadEnvironment } from "../panel/cadEnvironment";
import { modelRevision, openingSource, shapesOf } from "../panel/cadStage";
import { prepareCadModel } from "./CadModelView";

/**
 * Loads what a thread's CAD panel opens on, so its first frame has the model's picture. Holds the
 * thread's status until the returned function is called.
 */
export function prefetchCadPanel(threadRef: ScopedThreadRef): () => void {
  const { environmentId, threadId } = threadRef;
  const target = { environmentId, input: { threadId } };
  const localCopy = cadEnvironment.localCopy(target);
  const batch = cadEnvironment.batch(target);
  const localRebuild = cadEnvironment.localRebuild(target);
  let prepared: string | null = null;
  const prepare = () => {
    const copyResult = appAtomRegistry.get(localCopy);
    const batchResult = appAtomRegistry.get(batch);
    if (!AsyncResult.isSuccess(copyResult) || !AsyncResult.isSuccess(batchResult)) return;
    const { copy } = copyResult.value;
    if (copy === null) return;
    const rebuildResult = appAtomRegistry.get(localRebuild);
    if (copy.operationCount > 0 && AsyncResult.isInitial(rebuildResult)) return;
    const rebuild = AsyncResult.getOrElse(rebuildResult, () => null);
    const source = openingSource(shapesOf(copy, batchResult.value, rebuild));
    const revision = modelRevision(source, copy, batchResult.value);
    const model = `${source._tag} ${revision}`;
    if (model === prepared) return;
    prepared = model;
    // If this fails, opening the panel asks again and says why.
    prepareCadModel(threadRef, source, revision).catch(() => {});
  };
  const releases = [
    appAtomRegistry.subscribe(localCopy, prepare),
    appAtomRegistry.subscribe(batch, prepare),
    appAtomRegistry.subscribe(localRebuild, prepare),
    appAtomRegistry.mount(cadEnvironment.draft(target)),
  ];
  prepare();
  return () => {
    for (const release of releases) release();
  };
}
