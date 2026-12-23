import { idleCompactionModeLabel } from "@t3tools/client-runtime/contract-labels";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  IdleCompactionMode,
  type ServerSettings,
} from "@t3tools/contracts";
import { CheckIcon, LayersIcon } from "lucide-react";
import * as Equal from "effect/Equal";
import { mSource, msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import type { EnvironmentPresentation } from "../../state/environments";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import type { ProjectOverrideEntry, ScopedSettingsTarget } from "./scopedSettings";
import { isProjectScopedSettingKey } from "./scopedSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface InheritanceLayer {
  readonly key: "project" | "environment" | "built-in";
  readonly label: string;
  readonly value: string;
  readonly effective: boolean;
  readonly set: boolean;
}

const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<string, string | Msg> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
  custom: msg({ context: "background activity power profile" })`Advanced`,
};

function formatValue(
  key: keyof ServerSettings,
  value: unknown,
  resolve: MessageResolver = mSource,
): string {
  if (value === null || value === undefined) {
    return key === "sidebarAutoSettleAfterDays"
      ? resolve(msg("Never"))
      : key === "defaultModelSelection"
        ? resolve(msg("Automatic"))
        : resolve(msg("Not set"));
  }
  if (typeof value === "boolean") {
    return value
      ? resolve(msg({ context: "setting value" })`On`)
      : resolve(msg({ context: "setting value" })`Off`);
  }
  if (typeof value === "number") {
    return key === "sidebarAutoSettleAfterDays"
      ? resolve(
          msg`${plural(
            { count: value },
            {
              one: part`${{ count: value }} day`,
              other: part`${{ count: value }} days`,
            },
          )}`,
        )
      : String(value);
  }
  if (typeof value === "string") {
    if (key === "idleCompaction" || key === "compactIdleThreads") {
      const mode = IdleCompactionMode.literals.find((candidate) => candidate === value);
      if (mode) return idleCompactionModeLabel(mode, resolve);
    }
    return value === "" ? resolve(msg("Empty")) : value;
  }
  if (Array.isArray(value)) {
    return resolve(
      msg`${plural(
        { count: value.length },
        {
          one: part`${{ count: value.length }} item`,
          other: part`${{ count: value.length }} items`,
        },
      )}`,
    );
  }
  if (typeof value === "object") {
    if (key === "backgroundActivity" && "profile" in value && typeof value.profile === "string") {
      const label = BACKGROUND_ACTIVITY_PROFILE_LABELS[value.profile];
      return label ? resolve(label) : value.profile;
    }
    if ("model" in value && typeof value.model === "string") return value.model;
    if ("mode" in value && typeof value.mode === "string") return value.mode;
  }
  return resolve(msg({ context: "setting value" })`Custom`);
}

function settingValueForLayer(settings: ServerSettings, key: keyof ServerSettings): unknown {
  return key === "idleCompaction" || key === "compactIdleThreads"
    ? globalIdleCompaction(settings)
    : settings[key];
}

export function isEnvironmentSettingCustomized(
  settings: ServerSettings,
  key: keyof ServerSettings,
): boolean {
  return !Equal.equals(
    settingValueForLayer(settings, key),
    settingValueForLayer(DEFAULT_SERVER_SETTINGS, key),
  );
}

/** Matches resolveProjectSettings order. */
export function settingInheritanceLayers(
  target: ScopedSettingsTarget,
  environmentSettings: ServerSettings,
  key: keyof ServerSettings,
  resolve: MessageResolver = mSource,
): readonly InheritanceLayer[] {
  const environmentValue = settingValueForLayer(environmentSettings, key);
  const defaultValue = settingValueForLayer(DEFAULT_SERVER_SETTINGS, key);
  const source = isProjectScopedSettingKey(key) ? target.sources[key] : "environment";
  const environmentSet = !Equal.equals(environmentValue, defaultValue);
  const layers: InheritanceLayer[] = [];
  if (target.projectId !== null && isProjectScopedSettingKey(key)) {
    layers.push({
      key: "project",
      label: resolve(msg("Project")),
      value:
        source === "project"
          ? formatValue(key, target.settings[key], resolve)
          : resolve(msg("Inherits")),
      effective: source === "project",
      set: source === "project",
    });
  }
  layers.push({
    key: "environment",
    label: resolve(msg("All projects")),
    value: environmentSet ? formatValue(key, environmentValue, resolve) : resolve(msg("Inherits")),
    effective: source === "environment" && environmentSet,
    set: environmentSet,
  });
  layers.push({
    key: "built-in",
    label: resolve(msg({ context: "built-in default value" })`Default`),
    value: formatValue(key, defaultValue, resolve),
    effective: source === "environment" && !environmentSet,
    set: true,
  });
  return layers;
}

export type SettingInheritanceState =
  | "default"
  | "environment"
  | "inherited"
  | "overridden"
  | "mixed";

export interface SettingOverridingProject extends ProjectOverrideEntry {
  readonly label: string;
  readonly open: () => void;
}

export function SettingInheritance({
  state,
  summary,
  targets,
  environments,
  keys,
  overridingProjects = [],
  onClearOverrides,
}: {
  state: SettingInheritanceState;
  summary: string;
  targets: readonly ScopedSettingsTarget[];
  environments: readonly Pick<EnvironmentPresentation, "environmentId" | "serverConfig">[];
  keys: readonly (keyof ServerSettings)[];
  overridingProjects?: readonly SettingOverridingProject[];
  onClearOverrides?: (entries: readonly ProjectOverrideEntry[]) => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const scopeContext = useOptionalSettingsScope();
  const key = keys[0];
  if (!key || targets.length === 0) return null;
  const overrideSummary =
    overridingProjects.length > 0
      ? gt`${{ summary }} · ${plural(
          { count: overridingProjects.length },
          {
            one: part`${{ count: overridingProjects.length }} project override`,
            other: part`${{ count: overridingProjects.length }} project overrides`,
          },
        )}`
      : summary;
  const settingsOf = (environmentId: EnvironmentId) =>
    environments.find((candidate) => candidate.environmentId === environmentId)?.serverConfig
      ?.settings;
  const overrideValue = (project: SettingOverridingProject) =>
    isProjectScopedSettingKey(key)
      ? formatValue(
          key,
          settingsOf(project.environmentId)?.projectSettingsOverrides[project.projectId]?.[key],
          messages,
        )
      : null;
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`${{ overrideSummary }}. Show where this value comes from`}
              />
            }
          />
        }
        label={overrideSummary}
      >
        <LayersIcon
          className={cn(
            "size-3",
            state === "overridden" && "text-primary",
            state === "mixed" && "text-warning",
          )}
        />
      </SharedTooltipTrigger>
      <PopoverPopup align="start" width="md" padding="none">
        <div className="divide-y divide-border/60">
          {targets.map((target) => {
            const settings = settingsOf(target.environmentId);
            if (settings === undefined) return null;
            const folder =
              targets.length > 1
                ? scopeContext?.scope.members.find((member) => member.id === target.projectId)
                    ?.workspaceRoot
                : undefined;
            return (
              <section key={target.projectId ?? "all"} className="px-3 py-2.5">
                {folder === undefined ? null : (
                  <h4 className="truncate pb-1.5 text-xs font-medium text-muted-foreground">
                    {folder}
                  </h4>
                )}
                <ol role="list" className="text-sm">
                  {settingInheritanceLayers(target, settings, key, messages).map((layer) => (
                    <li
                      key={layer.key}
                      className={cn(
                        "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                        layer.effective && "bg-foreground/[0.06]",
                      )}
                    >
                      <span
                        className={cn(
                          "min-w-0 truncate",
                          layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {layer.label}
                      </span>
                      <span
                        className={cn(
                          "flex items-center gap-1.5 tabular-nums",
                          layer.effective
                            ? "text-foreground"
                            : layer.set
                              ? "text-muted-foreground"
                              : "text-muted-foreground/60",
                        )}
                      >
                        <span className="max-w-32 truncate">{layer.value}</span>
                        {layer.effective ? (
                          <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                        ) : (
                          <span aria-hidden className="size-3.5 shrink-0" />
                        )}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            );
          })}
          {overridingProjects.length > 0 ? (
            <section className="px-3 py-2.5">
              <div className="flex items-center justify-between gap-3 px-2 text-xs text-muted-foreground">
                <span>
                  <T>Overridden by</T>
                </span>
                {onClearOverrides ? (
                  <InlineButton onClick={() => onClearOverrides(overridingProjects)}>
                    {overridingProjects.length === 1 ? gt`Reset it` : gt`Reset all`}
                  </InlineButton>
                ) : null}
              </div>
              <ul role="list" className="mt-0.5 max-h-48 overflow-y-auto text-sm">
                {overridingProjects.map((project) => (
                  <li
                    key={project.projectId}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1"
                  >
                    <InlineButton
                      className="min-w-0 max-w-full justify-start"
                      onClick={project.open}
                    >
                      <span className="truncate">{project.label}</span>
                    </InlineButton>
                    <span className="max-w-32 truncate text-muted-foreground tabular-nums">
                      {overrideValue(project)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
