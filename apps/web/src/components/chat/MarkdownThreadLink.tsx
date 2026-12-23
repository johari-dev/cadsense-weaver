import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  formatThreadLink,
  threadLinkCandidates,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";
import { unknownThreadLinkLabel } from "@t3tools/shared/threadLinksCopy";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadShells } from "../../state/threads";
import { UnresolvedChip } from "../contextChipParts";
import { ThreadContextChip } from "../ThreadContextChip";

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title;
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;

function useThreadLinkShellSummary(ref: ScopedThreadRef) {
  const shellAtom = environmentThreadShells.quietThreadShellAtom(ref);
  const title = useAtomValue(shellAtom, selectShellTitle);
  const projectId = useAtomValue(shellAtom, selectShellProjectId);
  return title === null ? null : { title, projectId };
}

/** `label` is the link's written text; an autolink has none. */
export function MarkdownThreadLink(props: {
  readonly environmentId: EnvironmentId;
  readonly link: ThreadLink;
  readonly label: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const candidates = threadLinkCandidates(props.link, props.environmentId);
  const writtenRef = candidates[0]!;
  const written = useThreadLinkShellSummary(writtenRef);
  // A link from another installation names an environment this app never has.
  const reachable = writtenRef.environmentId === props.environmentId;
  const lookup = useEnvironmentQuery(
    written === null && reachable
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId: writtenRef.environmentId,
          input: { threadIds: candidates.map((ref) => ref.threadId) },
        })
      : null,
  );
  const settled = lookup.isSuccess && !lookup.isPending;
  const target =
    written !== null
      ? { ref: writtenRef, metadata: written }
      : (candidates.flatMap((ref) => {
          const metadata = lookup.data?.[ref.threadId];
          return metadata ? [{ ref, metadata }] : [];
        })[0] ?? null);
  if (target === null && (settled || !reachable)) {
    const unknown = unknownThreadLinkLabel(props.link, props.environmentId, messages);
    return <UnresolvedChip label={props.label ?? unknown} tooltip={unknown} />;
  }
  const ref = target?.ref ?? writtenRef;
  const title = target?.metadata.title.trim() || props.label || gt`Thread`;
  return (
    <ThreadContextChip
      record={{ ...ref, title }}
      projectId={target?.metadata.projectId ?? null}
      copyMarkdown={formatThreadLink(ref, title)}
    />
  );
}
