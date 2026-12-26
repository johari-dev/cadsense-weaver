import { createFileRoute } from "@tanstack/react-router";

import { NoProjectsHero } from "../components/NoProjectsHero";

/** The first screen again, for whoever has projects and wants another one. */
export const Route = createFileRoute("/_chat/new")({ component: NoProjectsHero });
