import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "../composerDraftStore";
import { useRightPanelStore } from "../rightPanelStore";
import { cadEnvironment } from "./panel/cadEnvironment";

/**
 * Notes on every chat without a message what its CAD tab has open, so that it does not count as empty. Of
 * the whole app and not of the panel, because a part can still be loading when the user goes elsewhere.
 */
export function DraftCads() {
  const withCadTab = useRightPanelStore(
    useShallow(({ byThreadKey }) =>
      Object.entries(byThreadKey).flatMap(([key, { surfaces }]) =>
        surfaces.some(({ kind }) => kind === "cad") ? [key] : [],
      ),
    ),
  );
  // Also without the tab once something is noted: what was loading when it closed can still fail.
  const drafts = useComposerDraftStore(
    useShallow(({ draftThreadsByThreadKey }) =>
      Object.values(draftThreadsByThreadKey).flatMap(
        ({ environmentId, threadId, promotedTo, cad }) => {
          const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
          return !promotedTo && (cad !== undefined || withCadTab.includes(key)) ? [key] : [];
        },
      ),
    ),
  );
  return drafts.map((key) => {
    const threadRef = parseScopedThreadKey(key);
    return threadRef && <DraftCad key={key} {...threadRef} />;
  });
}

function DraftCad({ environmentId, threadId }: ScopedThreadRef) {
  const target = { environmentId, input: { threadId } };
  const localCopy = useAtomValue(cadEnvironment.localCopy(target));
  const assembly = useAtomValue(cadEnvironment.assembly(target));
  const isKnown = AsyncResult.isSuccess(localCopy) && AsyncResult.isSuccess(assembly);
  const status = AsyncResult.getOrElse(localCopy, () => null);
  const robot = AsyncResult.getOrElse(assembly, () => null);
  // One that still loads has no name yet, and neither has one that was started here.
  const isThere = robot !== null || (status !== null && (status.copy !== null || status.syncing));
  const name = robot?.name ?? status?.copy?.onshape?.name ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the part is on the server and the chat only here, and without this the app would use it again or drop it as an empty one
  useEffect(() => {
    // Not known is no reason to forget what is noted.
    if (!isThere && !isKnown) return;
    useComposerDraftStore
      .getState()
      .setDraftCad(scopeThreadRef(environmentId, threadId), isThere ? { name } : null);
  }, [isThere, isKnown, name, environmentId, threadId]);
  return null;
}
