import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
} from "@t3tools/contracts";
import { isAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { msg, useMessages } from "gt-react";

import {
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "./components/preview/fileExplorerLabel";
import { toastManager } from "./components/ui/toast";
import type { MessageResolver } from "./i18n/messages";
import { readLocalApi } from "./localApi";
import { serverEnvironment } from "./state/server";
import { useEnvironmentScope } from "./state/session";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";

export type FileContextMenuAction = "reveal-in-folder" | "open";

export interface FileContextMenuTarget {
  readonly environmentId: EnvironmentId | null;
  /** Absolute, or relative to `workspaceRoot`. */
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly isDirectory?: boolean;
}

function resolveFileContextMenuAbsolutePath(target: FileContextMenuTarget): string | null {
  if (isAbsolutePath(target.filePath)) return target.filePath;
  return target.workspaceRoot === undefined
    ? null
    : resolveWorkspaceFilePath(target.filePath, target.workspaceRoot);
}

export interface FileContextMenuCapabilities {
  readonly revealLabel: string | undefined;
  readonly canOpenDefault: boolean;
}

function buildFileContextMenuItems(input: {
  readonly hasAbsolutePath: boolean;
  readonly capabilities: FileContextMenuCapabilities;
  readonly resolve: MessageResolver;
}): readonly ContextMenuItem<FileContextMenuAction>[] {
  if (!input.hasAbsolutePath) return [];
  const items: ContextMenuItem<FileContextMenuAction>[] = [];
  if (input.capabilities.canOpenDefault) {
    items.push({
      id: "open",
      label: input.resolve(msg({ context: "verb, opens a file" })`Open`),
      icon: "pencil",
    });
  }
  if (input.capabilities.revealLabel !== undefined) {
    items.push({
      id: "reveal-in-folder",
      label: input.capabilities.revealLabel,
      icon: "folder-tree",
    });
  }
  return items;
}

export function useFileContextMenu(environmentId: EnvironmentId | null) {
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const resolve = useMessages();

  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOpenDefault =
    useAtomValue(configAtom, (config) => config?.availableEditors.includes("file-manager")) ===
      true && canOperateHost;
  // WSL can reveal in Windows Explorer despite reporting Linux; use server wording.
  const revealLabel = useAtomValue(configAtom, (config) =>
    canOperateHost &&
    config?.shellRevealInFileManager === true &&
    config.availableEditors.includes("file-manager")
      ? config.shellRevealInFileManagerKind === undefined
        ? revealInFileExplorerLabelForOs(config.environment.platform.os, resolve)
        : revealInFileExplorerLabelForKind(config.shellRevealInFileManagerKind, resolve)
      : undefined,
  );
  const capabilities: FileContextMenuCapabilities = {
    revealLabel,
    canOpenDefault,
  };
  const activate = async (
    action: FileContextMenuAction,
    target: FileContextMenuTarget,
  ): Promise<void> => {
    const absolutePath = resolveFileContextMenuAbsolutePath(target);
    if (absolutePath === null || environmentId === null) return;

    const reveal = action === "reveal-in-folder";
    if (action === "open" && !capabilities.canOpenDefault) return;
    if (reveal && capabilities.revealLabel === undefined) return;
    const result = await openInEditor({
      environmentId,
      input: {
        cwd: absolutePath,
        editor: "file-manager",
        position: {},
        ...(reveal ? { reveal: true } : {}),
      },
    });
    if (result._tag !== "Failure") return;
    toastManager.add({
      type: "error",
      title: reveal ? resolve(msg("Unable to reveal file")) : resolve(msg("Could not open file")),
      description: absolutePath,
    });
  };

  const show = async (
    target: FileContextMenuTarget,
    position?: { x: number; y: number },
    source?: ContextMenuSource,
  ): Promise<void> => {
    const api = readLocalApi();
    const items = buildFileContextMenuItems({
      hasAbsolutePath: resolveFileContextMenuAbsolutePath(target) !== null,
      capabilities,
      resolve,
    });
    if (items.length === 0 || api === undefined) return;
    const clicked = await api.contextMenu.show(items, position, source);
    if (clicked === null) return;
    await activate(clicked as FileContextMenuAction, target);
  };

  return {
    buildItems: (target: FileContextMenuTarget) =>
      buildFileContextMenuItems({
        hasAbsolutePath: resolveFileContextMenuAbsolutePath(target) !== null,
        capabilities,
        resolve,
      }),
    capabilities,
    activate,
    show,
  };
}
