import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

export type ProjectFolderDot = "attention" | "failed" | "unread" | "working";

export const PROJECT_FOLDER_PREVIEW_COUNT = 6;

/** The most urgent state among a collapsed folder's hidden threads. */
export function resolveProjectFolderDot(
  threads: ReadonlyArray<ThreadListRowStatusInput>,
): ProjectFolderDot | null {
  let hasFailed = false;
  let hasUnread = false;
  let hasWorking = false;
  for (const thread of threads) {
    const status = resolveThreadListRowStatus(thread);
    if (status === "input" || status === "action" || status === "approval" || status === "limited")
      return "attention";
    if (status === "failed") hasFailed = true;
    else if (status === "ready" && hasUnseenCompletion(thread)) hasUnread = true;
    else if (status === "working" || status === "preparing" || status === "waiting")
      hasWorking = true;
  }
  return hasFailed ? "failed" : hasWorking ? "working" : hasUnread ? "unread" : null;
}
