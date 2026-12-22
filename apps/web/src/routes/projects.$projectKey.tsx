import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/projects/$projectKey")({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/settings/projects",
      search: { project: params.projectKey },
      replace: true,
    });
  },
});
