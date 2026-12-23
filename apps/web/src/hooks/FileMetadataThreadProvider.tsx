import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { createContext, useEffect, useRef, type ReactNode } from "react";

import { readThreadTurnItems } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { environmentThreadDetails } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

export const FileMetadataThreadContext = createContext<ScopedThreadRef | null>(null);
const EMPTY_RETENTION = Atom.make(undefined);
const NO_MUTATION = Atom.make<string | null>(null);

/** The paths of each finished file edit in the thread's loaded timeline, by item. */
function readFileEdits(threadRef: ScopedThreadRef) {
  return new Map(
    readThreadTurnItems(threadRef).flatMap(({ item }) =>
      item.type === "file_change" && item.status === "completed"
        ? [[item.id, item.changes?.map((change) => change.path) ?? [item.fileName]] as const]
        : [],
    ),
  );
}

/**
 * Keeps fetched metadata across virtualized message-row unmounts, and reads it again for files
 * the agent edits.
 */
export function FileMetadataThreadProvider(props: {
  threadRef: ScopedThreadRef | null;
  cwd: string | undefined;
  children?: ReactNode;
}) {
  const { threadRef, cwd, children } = props;
  useAtomValue(threadRef ? projectEnvironment.fileMetadataThread(threadRef) : EMPTY_RETENTION);
  const mutationId = useAtomValue(
    threadRef ? environmentThreadDetails.workspaceMutationIdAtom(threadRef) : NO_MUTATION,
  );
  const invalidate = useAtomCommand(projectEnvironment.invalidateFileMetadata, {
    reportFailure: false,
  });
  const seen = useRef<{ threadKey: string; edits: ReadonlyMap<string, unknown> } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates the server file metadata cache for files the agent just edited
  useEffect(() => {
    if (!threadRef || !cwd || mutationId === null) return;
    const edits = readFileEdits(threadRef);
    const previous = seen.current;
    seen.current = { threadKey: threadKey(threadRef), edits };
    if (previous?.threadKey !== seen.current.threadKey) return;
    const paths = [...edits].flatMap(([itemId, itemPaths]) =>
      previous.edits.has(itemId)
        ? []
        : itemPaths.map((path) => resolveWorkspaceFilePath(path, cwd)),
    );
    if (paths.length > 0) {
      void invalidate({ environmentId: threadRef.environmentId, input: { paths } });
    }
  }, [threadRef, cwd, mutationId, invalidate]);

  return <FileMetadataThreadContext value={threadRef}>{children}</FileMetadataThreadContext>;
}
