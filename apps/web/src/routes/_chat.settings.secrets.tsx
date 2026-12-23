import { createFileRoute, Navigate } from "@tanstack/react-router";

import { SecretsSettingsPanel } from "../components/settings/SecretsSettings";
import { useHasSecretProviders } from "../components/settings/useAvailableSettingsSearchItems";
import { usePrimaryEnvironment } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/secrets")({
  component: SecretsSettingsRoute,
});

function SecretsSettingsRoute() {
  const enabled = useHasSecretProviders();
  // The server's flags are unknown until its config loads.
  const flagsLoaded = usePrimaryEnvironment()?.serverConfig != null;
  if (!enabled && flagsLoaded) return <Navigate to="/settings/general" replace />;
  return <SecretsSettingsPanel />;
}
