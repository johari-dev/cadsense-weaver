import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";

import { usePrimaryEnvironment } from "~/state/environments";
import { isProviderSettingsEnvironmentAvailable } from "./ProviderSettingsPanel.logic";
import { filterAvailableSettingsSearchItems } from "./settingsSearch";

/** Whether the server enables secret providers; gates the Secrets page, nav and search. */
export function useHasSecretProviders() {
  return hasFeatureFlag(usePrimaryEnvironment()?.serverConfig ?? null, "secretProviders");
}

export function useAvailableSettingsSearchItems() {
  const environment = usePrimaryEnvironment();
  const hasProviderSettings =
    environment !== null &&
    isProviderSettingsEnvironmentAvailable({
      connectionPhase: environment.connection.phase,
      hasServerConfig: environment.serverConfig !== null,
    });
  const hasSecretProviders = useHasSecretProviders();
  return filterAvailableSettingsSearchItems({ hasProviderSettings, hasSecretProviders });
}
