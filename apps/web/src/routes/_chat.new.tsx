import { createFileRoute, useLocation } from "@tanstack/react-router";

import { StartScreen } from "../cad/start/StartScreen";
import { startSlots } from "../cad/start/startSlots";
import { NoProjectsHero } from "../components/NoProjectsHero";
import { usePrimaryEnvironmentId } from "../state/environments";

/** Where the app starts without a project, and where somebody who has some makes another one. */
export const Route = createFileRoute("/_chat/new")({ component: NewProjectView });

function NewProjectView() {
  const environmentId = usePrimaryEnvironmentId();
  const handedOver = useLocation({ select: ({ state }) => state.startLink });
  return startSlots.isOffered && environmentId !== null ? (
    <StartScreen environmentId={environmentId} handedOver={handedOver} />
  ) : (
    <NoProjectsHero />
  );
}
