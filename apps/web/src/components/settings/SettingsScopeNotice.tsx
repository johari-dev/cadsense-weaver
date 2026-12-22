import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronRightIcon, LayersIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { ProjectFavicon } from "../ProjectFavicon";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import type { SettingsScopeSearch } from "./settingsScope";
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ScopeChoice {
  label: string;
  secondary?: string;
  icon: ReactNode;
  search: SettingsScopeSearch;
}

/** Offers the projects, or all of them, that a setting can be changed for. */
export function SettingsScopeNotice({
  children,
  target,
  targetId,
  inline = false,
}: {
  /** A line above the choices; leave it out when the page already says what to pick. */
  children?: string;
  /** Renders inside a section instead of as its own page. */
  inline?: boolean;
  target: "all" | "project";
  targetId?: string;
}) {
  const gt = useGT();
  const { selectScope, groups } = useSettingsScope();
  const navigate = useNavigate({ from: "/settings" });
  const pathname = useRenderedSettingsPathname();
  const choices: ScopeChoice[] =
    target === "project"
      ? groups.map((group) => ({
          label: group.displayName,
          secondary: [
            ...(group.archived ? [gt({ context: "project state" })`Archived`] : []),
            group.workspaceRoot,
          ].join(" · "),
          icon: <ProjectFavicon project={group} className="size-4 shrink-0" defer />,
          search: { project: group.projectKey },
        }))
      : [
          {
            label: gt`Open all projects`,
            icon: <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />,
            search: {},
          },
        ];
  const notice = (
    <div className="space-y-3">
      {children ? (
        <p role="status" className="px-3 text-sm text-muted-foreground sm:px-4">
          {children}
        </p>
      ) : null}
      <SettingsGroup>
        {choices.map((choice) => (
          <button
            key={choice.search.project ?? "all"}
            type="button"
            className={cn(
              ITEM_ROW_CLASSNAME,
              "flex w-full min-w-0 cursor-pointer items-center gap-3 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              target === "project" &&
                "[content-visibility:auto] [contain-intrinsic-block-size:auto_44px]",
            )}
            onClick={() => {
              if (targetId)
                void navigate({
                  to: pathname,
                  search: () => ({ project: choice.search.project }),
                  hash: targetId,
                });
              else selectScope(choice.search);
            }}
          >
            {choice.icon}
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span
                className="min-w-0 truncate text-sm font-medium"
                dir={textDirection(choice.label)}
              >
                {choice.label}
              </span>
              {choice.secondary ? (
                <SharedTooltipTrigger
                  render={
                    <span className="min-w-16 flex-1 truncate text-xs text-muted-foreground" />
                  }
                  label={choice.secondary}
                >
                  {choice.secondary}
                </SharedTooltipTrigger>
              ) : null}
            </span>
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </SettingsGroup>
    </div>
  );
  return inline ? notice : <SettingsPageContainer>{notice}</SettingsPageContainer>;
}
