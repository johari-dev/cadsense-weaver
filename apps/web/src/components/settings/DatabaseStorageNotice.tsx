import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  databaseReclaimMinutes,
  type DatabaseStorageStatus,
  type EnvironmentId,
  shouldRecommendDatabaseCompaction,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useMessages, T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { formatFixed } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const DismissedEnvironmentIds = Schema.Array(Schema.String);

const formatGiB = (bytes: number) => `${formatFixed(bytes / 1024 ** 3, 1)} GiB`;

/** Offers to reclaim the space while the database still holds at least 1 GiB of freed pages. */
export function DatabaseStorageNotice({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const query = useAtomValue(serverEnvironment.databaseStorage({ environmentId, input: {} }));
  const canReclaim = useAtomValue(
    serverEnvironment.reclaimDatabaseSpace.permissionAtom(environmentId),
  );
  const [dismissed, setDismissed] = useLocalStorage(
    "database-storage-notice-dismissed",
    [],
    DismissedEnvironmentIds,
  );
  const status = query._tag === "Success" ? query.value : null;
  if (
    status === null ||
    !shouldRecommendDatabaseCompaction(status) ||
    status.canReclaim !== true ||
    !canReclaim ||
    dismissed.includes(environmentId)
  ) {
    return null;
  }
  return (
    <ReclaimSection
      environmentId={environmentId}
      status={status}
      onDismiss={() => setDismissed((current) => [...current, environmentId])}
    />
  );
}

function ReclaimSection({
  environmentId,
  status,
  onDismiss,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: DatabaseStorageStatus;
  readonly onDismiss: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const reclaim = useAtomCommand(serverEnvironment.reclaimDatabaseSpace);
  const [confirming, setConfirming] = useState(false);
  const [requested, setRequested] = useState(false);
  // A failed repair reports back after the restart, which ends the wait.
  const restarting = requested && status.reclaimFailure === undefined;
  const minutes = databaseReclaimMinutes(status);
  const amount = formatGiB(status.reclaimableBytes);
  const start = async () => {
    setConfirming(false);
    setRequested(true);
    const result = await reclaim({ environmentId, input: {} });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Reclaiming ${{ amount }}`,
        description: gt`The server restarts and is back in about ${{ minutes }} min.`,
      });
      return;
    }
    setRequested(false);
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not reclaim database space`,
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`An error occurred.`,
    });
  };
  return (
    <SettingsSection id="storage-database" title={gt`Database`}>
      <SettingsRow
        title={gt`Reclaim ${{ amount }} of freed space`}
        description={
          status.reclaimFailure === undefined
            ? gt`The database still holds space freed by history cleanup. Reclaiming it restarts the server, which takes about ${{ minutes }} min.`
            : gt`The last attempt failed: ${{ reason: status.reclaimFailure }}`
        }
        control={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              disabled={restarting}
              onClick={() => setConfirming(true)}
            >
              {restarting ? gt`Restarting…` : gt`Reclaim`}
            </Button>
            <Button variant="ghost" size="xs" onClick={onDismiss}>
              <T>Dismiss</T>
            </Button>
            <AlertDialog open={confirming} onOpenChange={setConfirming}>
              <AlertDialogPopup>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    <T>
                      Reclaim <Var>{amount}</Var>?
                    </T>
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    <T>
                      The server stops, rebuilds its database, and starts again in about{" "}
                      <Var>{minutes}</Var> min. Running agents stop when it restarts.
                    </T>
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose render={<Button variant="outline" />}>
                    <T>Cancel</T>
                  </AlertDialogClose>
                  <Button onClick={() => void start()}>
                    <T>Restart and reclaim</T>
                  </Button>
                </AlertDialogFooter>
              </AlertDialogPopup>
            </AlertDialog>
          </div>
        }
      />
    </SettingsSection>
  );
}
