import { createFileRoute } from "@tanstack/react-router";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        <T>Providers load once the app's server is ready.</T>
      </p>
    );
  }
  return (
    <ProviderSettingsPanel
      environment={environment}
      instanceId={target.instanceId}
      projectIds={scope.members.map((member) => member.id)}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { instanceId?: ProviderInstanceId | undefined } => ({
    // An explicit undefined stops an invalid raw id from surviving the router's search merge.
    instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
  }),
  component: SettingsProvidersRoute,
});
