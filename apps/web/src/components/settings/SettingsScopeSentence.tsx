import { foldSearchText } from "@t3tools/shared/path";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { T, useGT, Var } from "gt-react";

import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { textDirection } from "../../textDirection";
import { ProjectFavicon } from "../ProjectFavicon";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { PickerRowContent } from "../ui/picker-row-content";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { countProjectDisplayNames, type SettingsScopeSearch } from "./settingsScope";
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";

/** Pages whose settings no project can override; they show no project picker. */
export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/chat",
  "/settings/keybindings",
  "/settings/secrets",
  "/settings/storage",
  "/settings/diagnostics",
  "/settings/about",
  "/settings/open-source-licenses",
]);

export function SettingsScopeSentence() {
  const scope = useOptionalSettingsScope();
  const pathname = useRenderedSettingsPathname();
  if (scope === null || SETTINGS_DEVICE_ONLY_PATHS.has(pathname)) return null;
  const project = (
    <ProjectScopeMenu value={scope.search} groups={scope.groups} onChange={scope.selectScope} />
  );
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4">
      <T context="settings scope sentence; the variable is a menu">
        <span className="shrink-0">Applying settings for</span>
        <Var>{project}</Var>
      </T>
    </p>
  );
}

interface ScopeOption {
  value: string;
  label: string;
  secondary?: string;
  icon?: ReactNode;
}

const ALL_PROJECTS_VALUE = "all";

const EMPTY_SCOPE_OPTIONS: readonly ScopeOption[] = [];
const EMPTY_SCOPE_OPTION_MAP: ReadonlyMap<string, ScopeOption> = new Map();

function getScopeOptionValue(option: ScopeOption) {
  return option.value;
}

function ScopeOptionLabel({ option }: { option: ScopeOption }) {
  return (
    <PickerRowContent
      icon={option.icon}
      title={
        <span className="truncate" dir={textDirection(option.label)}>
          {option.label}
        </span>
      }
      description={
        option.secondary ? (
          <span className="truncate text-xs text-muted-foreground">{option.secondary}</span>
        ) : null
      }
    />
  );
}

function ScopeMenu({
  ariaLabel,
  icon,
  label,
  value,
  optionValues,
  getOptions,
  allOption,
  searchLabel,
  onChange,
}: {
  ariaLabel: string;
  icon: ReactNode;
  label: string;
  value: string;
  optionValues: readonly string[];
  getOptions: () => readonly ScopeOption[];
  allOption: ScopeOption | null;
  searchLabel: string;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = open || popupMounted;
  const [query, setQuery] = useState("");
  const combobox = useVirtualizedCombobox();
  const rawOptions = hasPopupContent ? getOptions() : EMPTY_SCOPE_OPTIONS;
  const orderedOptions = useOrderWhileOpen(rawOptions, getScopeOptionValue, hasPopupContent);
  const useCombobox = optionValues.length > 6;
  const Trigger = useCombobox ? ComboboxTrigger : MenuTrigger;
  const trigger = (
    <Trigger
      aria-label={`${ariaLabel}: ${label}`}
      render={<Button variant="outline" size="sm" />}
      // A percentage max-width is ignored when sizing the wrapping group, so the group would
      // reserve the full label width. A fixed cap plus shrink keeps narrow rows inside the page.
      className="min-w-0 max-w-72 shrink"
    >
      {icon}
      <span className="min-w-0 truncate" dir={textDirection(label)}>
        {label}
      </span>
      <ChevronDownIcon
        aria-hidden
        strokeWidth={1.75}
        className="-me-0.5 size-3.5 shrink-0 text-muted-foreground opacity-70"
      />
    </Trigger>
  );

  const choices: readonly ScopeOption[] = hasPopupContent
    ? allOption
      ? [allOption, ...orderedOptions]
      : orderedOptions
    : EMPTY_SCOPE_OPTIONS;

  if (useCombobox) {
    // Keeping string values available while closed lets Base UI track selectedIndex before open
    // without calling getOptions() or building row metadata while closed.
    const choiceValues: readonly string[] = hasPopupContent
      ? choices.map(getScopeOptionValue)
      : allOption
        ? [allOption.value, ...optionValues]
        : optionValues;
    const optionByValue: ReadonlyMap<string, ScopeOption> = hasPopupContent
      ? new Map(choices.map((option) => [option.value, option] as const))
      : EMPTY_SCOPE_OPTION_MAP;
    const needle = hasPopupContent ? foldSearchText(query.trim()) : "";
    const filteredValues =
      !hasPopupContent || needle.length === 0
        ? choiceValues
        : choiceValues.filter((choiceValue) => {
            const option = optionByValue.get(choiceValue);
            if (!option) return false;
            return foldSearchText(
              `${option.label} ${option.secondary ?? ""} ${option.value}`,
            ).includes(needle);
          });
    const selectedValue = choiceValues.includes(value) ? value : null;
    const initialSelectedIndex =
      hasPopupContent && selectedValue !== null ? choiceValues.indexOf(selectedValue) : -1;
    const estimatedItemSize =
      hasPopupContent && choices.some((option) => Boolean(option.secondary)) ? 44 : 32;
    const commitSelection = (choiceValue: string) => {
      setOpen(false);
      setQuery("");
      combobox.clearHighlight();
      onChange(choiceValue);
    };
    const listExtraData = { value, needle };

    return (
      <Combobox
        items={choiceValues}
        filteredItems={filteredValues}
        filter={null}
        autoHighlight
        virtualized
        open={open}
        itemToStringLabel={(choiceValue) => optionByValue.get(choiceValue)?.label ?? choiceValue}
        value={selectedValue}
        onItemHighlighted={(choiceValue, eventDetails) => {
          combobox.onItemHighlighted(open, choiceValue, eventDetails);
        }}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen) {
            setPopupMounted(true);
          } else {
            setQuery("");
            combobox.clearHighlight();
          }
        }}
        onOpenChangeComplete={(nextOpen) => {
          if (!nextOpen) setPopupMounted(false);
        }}
        onValueChange={(choiceValue) => {
          if (choiceValue) commitSelection(choiceValue);
        }}
      >
        {trigger}
        <ComboboxPopup align="start" className="w-80 overflow-hidden">
          <ComboboxSearchInput
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ComboboxEmpty>
            <T>No matches found.</T>
          </ComboboxEmpty>
          <VirtualizedComboboxList
            items={filteredValues}
            controller={combobox}
            estimatedItemSize={estimatedItemSize}
            extraData={listExtraData}
            initialSelectedIndex={initialSelectedIndex}
            searchQuery={query}
            renderItem={(choiceValue, index) => {
              const option = optionByValue.get(choiceValue);
              if (!option) return null;
              return (
                <ComboboxItem
                  key={option.value}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredValues.length}
                  value={choiceValue}
                >
                  <ScopeOptionLabel option={option} />
                  {option.value === value ? (
                    <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                  ) : null}
                </ComboboxItem>
              );
            }}
          />
        </ComboboxPopup>
      </Combobox>
    );
  }
  return (
    <Menu
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) setPopupMounted(true);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setPopupMounted(false);
      }}
    >
      {trigger}
      <MenuPopup align="start">
        <div className="w-72 max-w-full">
          <MenuRadioGroup
            value={value}
            onValueChange={(next) => {
              if (typeof next === "string") onChange(next);
            }}
          >
            {choices.map((option, index) => (
              <Fragment key={option.value}>
                <MenuRadioItem value={option.value} closeOnClick>
                  <span className="flex min-w-0 items-center gap-2">
                    <ScopeOptionLabel option={option} />
                    <MenuRadioItemIndicator />
                  </span>
                </MenuRadioItem>
                {index === 0 && allOption ? <MenuSeparator /> : null}
              </Fragment>
            ))}
          </MenuRadioGroup>
        </div>
      </MenuPopup>
    </Menu>
  );
}

function ProjectScopeMenu({
  value,
  groups,
  onChange,
}: {
  readonly value: SettingsScopeSearch;
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly onChange: (next: SettingsScopeSearch) => void;
}) {
  const gt = useGT();
  const selected = groups.find((group) => group.projectKey === value.project);
  return (
    <ScopeMenu
      ariaLabel={gt`Project scope`}
      icon={selected ? <ProjectFavicon project={selected} className="size-3.5 shrink-0" /> : null}
      label={selected?.displayName ?? (value.project ? gt`Unavailable project` : gt`All projects`)}
      value={value.project ?? ALL_PROJECTS_VALUE}
      onChange={(next) => onChange(next === ALL_PROJECTS_VALUE ? {} : { project: next })}
      searchLabel={gt`Search projects`}
      allOption={{ value: ALL_PROJECTS_VALUE, label: gt`All projects` }}
      optionValues={groups.map((group) => group.projectKey)}
      getOptions={() => {
        const nameCounts = countProjectDisplayNames(groups);
        return groups.map((group) => ({
          value: group.projectKey,
          label: group.displayName,
          secondary: [
            ...(group.archived ? [gt({ context: "project state" })`Archived`] : []),
            ...((nameCounts.get(group.displayName) ?? 0) > 1 ? [group.workspaceRoot] : []),
          ].join(" · "),
          icon: (
            <ProjectFavicon
              project={group}
              className="size-3.5 shrink-0"
              defer={groups.length > 6}
            />
          ),
        }));
      }}
    />
  );
}
