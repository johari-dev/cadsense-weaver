import type { EnvironmentId } from "@t3tools/contracts";
import { AddProviderInstanceDialog } from "../settings/AddProviderInstanceDialog";

/** The Add provider wizard opened from the model picker's rail, loaded only when opened. */
export function ComposerAddProviderDialog(props: {
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  return (
    <AddProviderInstanceDialog
      open
      environmentId={props.environmentId}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    />
  );
}
