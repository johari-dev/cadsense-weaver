import type { ProviderDriverKind } from "@t3tools/contracts";
import { T } from "gt-react";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

export function CommandPaletteMetaDot() {
  return <span className="shrink-0 text-muted-foreground/50">·</span>;
}

export function ThreadCommandSubtitle(props: {
  project: ProjectFaviconProject | null;
  projectTitle: string | null;
  isCurrent: boolean;
  driverKind?: ProviderDriverKind | null;
  providerDisplayName?: string | null;
  className?: string;
}) {
  const showHarness = props.driverKind != null && props.providerDisplayName;

  const projectLabel = props.projectTitle?.trim() || null;

  if (!projectLabel && !props.isCurrent && !showHarness) {
    return null;
  }

  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground/70",
        props.className,
      )}
    >
      {projectLabel && props.project ? (
        <ProjectFavicon project={props.project} className="size-3 shrink-0" />
      ) : null}
      {projectLabel ? (
        <span className="max-w-max flex-1 truncate" dir={textDirection(projectLabel)}>
          {projectLabel}
        </span>
      ) : null}
      {showHarness && props.driverKind ? (
        <>
          {projectLabel ? <CommandPaletteMetaDot /> : null}
          <ProviderInstanceIcon
            driverKind={props.driverKind}
            displayName={props.providerDisplayName ?? props.driverKind}
            iconClassName="size-3 shrink-0 opacity-70"
          />
        </>
      ) : null}

      {props.isCurrent ? (
        <>
          {projectLabel || showHarness ? <CommandPaletteMetaDot /> : null}
          <span className="max-w-max flex-1 truncate">
            <T>Current thread</T>
          </span>
        </>
      ) : null}
    </span>
  );
}
