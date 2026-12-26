import { createFileRoute, useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

import { StartScreen } from "../cad/start/StartScreen";
import { startSlots } from "../cad/start/startSlots";
import { NoProjectsHero } from "../components/NoProjectsHero";
import { WelcomePage } from "../components/onboarding/WelcomePage";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useEnvironmentCatalogReady, usePrimaryEnvironmentId } from "../state/environments";

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

export const Route = createFileRoute("/welcome")({
  // `setup` names an agent to start setting up, as a chat banner's Set up button asks.
  // `agents` asks for the page that sets them up, which the first start only shows without CAD.
  validateSearch: (
    raw: Record<string, unknown>,
  ): { setup?: ProviderInstanceId | undefined; agents?: true | undefined } => ({
    setup: Option.getOrUndefined(decodeProviderInstanceId(raw.setup)),
    agents: raw.agents === true ? true : undefined,
  }),
  component: WelcomeRouteView,
});

function WelcomeRouteView() {
  const navigate = useNavigate();
  const { setup: setupInstanceId, agents } = Route.useSearch();
  const environmentId = usePrimaryEnvironmentId();
  const catalogReady = useEnvironmentCatalogReady();
  // The root can remount this pending outlet after navigation; do not reopen setup.
  const isWelcomeRoute = useLocation({ select: ({ pathname }) => /^\/welcome\/?$/.test(pathname) });
  const [dismissed, setDismissed] = useState(false);
  const openNewThread = useNewThreadHandler();
  if (environmentId === null && !catalogReady) return null;
  if (environmentId === null || !isWelcomeRoute || dismissed) return <NoProjectsHero />;
  if (startSlots.isOffered && setupInstanceId === undefined && agents === undefined)
    return <StartScreen environmentId={environmentId} />;
  return (
    <WelcomePage
      environmentId={environmentId}
      setupInstanceId={setupInstanceId}
      onDone={async (projectRef) => {
        setDismissed(true);
        if (projectRef !== undefined) {
          await openNewThread(projectRef, { replace: true }).catch(() =>
            navigate({ to: "/", replace: true }),
          );
          return;
        }
        await navigate({ to: "/", replace: true });
      }}
    />
  );
}
