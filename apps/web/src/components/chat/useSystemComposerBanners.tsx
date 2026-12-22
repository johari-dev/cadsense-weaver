import { useGT, useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts";
import { WifiOffIcon } from "lucide-react";

import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentStateHeldFor } from "../../hooks/useEnvironmentDisconnectDelay";
import { useStableCallback } from "../../hooks/useStableCallback";
import { type EnvironmentPresentation } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly connection: EnvironmentConnectionPresentation;
};

/** The composer banner for the app's own server: stopped or reconnecting. */
export function useSystemComposerBanners(input: {
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentUnavailableState: EnvironmentUnavailableState | null;
}): ComposerBannerStackItem[] {
  const { activeEnvironment, activeEnvironmentUnavailableState } = input;
  const gt = useGT();
  const messages = useMessages();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const phase = activeEnvironment?.connection.phase ?? "available";
  // Each reconnect attempt gets its own grace period.
  const reconnectWarningGraceElapsed = useEnvironmentStateHeldFor(
    phase === "connecting" || phase === "reconnecting"
      ? (activeEnvironment?.environmentId ?? null)
      : null,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  const reconnect = useStableCallback(async (environmentId: EnvironmentId) => {
    const result = await retryEnvironment(environmentId);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: messages(msg("Could not reconnect")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          messages(msg("Failed to reconnect.")),
      }),
    );
  });
  if (activeEnvironmentUnavailableState === null) return [];
  const { environmentId, connection } = activeEnvironmentUnavailableState;
  const reconnecting = connection.phase === "connecting" || connection.phase === "reconnecting";
  if (reconnecting && !reconnectWarningGraceElapsed) return [];
  return [
    {
      id: `environment-unavailable:${environmentId}`,
      variant: connection.phase === "error" ? "error" : "warning",
      group: "environment",
      icon: <WifiOffIcon />,
      title: reconnecting ? gt`Reconnecting to the app's server` : gt`The app's server is offline`,
      description: connection.error ?? undefined,
      actions: (
        <Button
          size="xs"
          variant="ghost"
          disabled={connection.phase === "connecting"}
          onClick={() => void reconnect(environmentId)}
        >
          {reconnecting ? gt`Retry now` : gt`Reconnect`}
        </Button>
      ),
    },
  ];
}
