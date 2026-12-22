import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type EditorId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useMessages, T, useGT, Var } from "gt-react";

import { useEnvironmentScope } from "../state/session";
import { shellEnvironment } from "../state/shell";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function KeybindingsConfigWarning({
  message,
  environmentId,
  configPath,
  availableEditors,
}: {
  message: string;
  environmentId: EnvironmentId | null;
  configPath: string | null;
  availableEditors: readonly EditorId[];
}) {
  const m = useMessages();
  const gt = useGT();
  const canOpenFile = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });

  return (
    <>
      {message}
      <span className="mt-2 flex justify-end">
        <Button
          size="xs"
          variant="outline"
          disabled={!canOpenFile || !configPath || !availableEditors.includes("file-manager")}
          onClick={async () => {
            if (!configPath || environmentId === null) return;
            const result = await openInEditor({
              environmentId,
              input: { cwd: configPath, editor: "file-manager" },
            });
            if (result._tag === "Success") return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Unable to open keybindings file`,
                description: thrownErrorMessage(error, m) ?? gt`Unknown error opening file.`,
              }),
            );
          }}
        >
          <T>
            Open <Var>keybindings.json</Var>
          </T>
        </Button>
      </span>
    </>
  );
}
