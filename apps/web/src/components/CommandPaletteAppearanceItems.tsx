import { msg, T, useGT, useMessages } from "gt-react";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";

import { useTheme } from "../hooks/useTheme";
import type { MessageResolver } from "../i18n/messages";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

export const APPEARANCE_OPTIONS = [
  { mode: "system", label: msg("System"), icon: MonitorIcon },
  { mode: "light", label: msg("Light"), icon: SunIcon },
  { mode: "dark", label: msg("Dark"), icon: MoonIcon },
] as const;

export function notifyAppearanceSaveFailure(m: MessageResolver): void {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Couldn't save color scheme")),
      description: m(msg("Try again.")),
    }),
  );
}

export function useCommandPaletteAppearanceItem(): CommandPaletteSubmenuItem {
  const { appearanceMode, setAppearanceMode } = useTheme();
  const gt = useGT();
  const messages = useMessages();

  return {
    kind: "submenu",
    value: "action:change-appearance",
    searchTerms: ["change appearance", "light", "dark", "system", "mode", "toggle"],
    title: gt`Change appearance`,
    icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <MonitorIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "appearance.cycle",
    groups: [
      {
        value: "appearance",
        label: gt`Change appearance`,
        items: APPEARANCE_OPTIONS.map(({ mode, label, icon: Icon }) => ({
          kind: "action",
          value: `appearance:${mode}`,
          title: messages(label),
          searchTerms: [messages(label), label, "appearance", "mode"],
          icon: <Icon className={ITEM_ICON_CLASS} />,
          titleTrailingContent:
            appearanceMode === mode ? (
              <span className="text-xs text-muted-foreground/70">
                <T context="the theme or mode in use now">Current</T>
              </span>
            ) : undefined,
          run: async () => {
            if (!setAppearanceMode(mode)) notifyAppearanceSaveFailure(messages);
          },
        })),
      },
    ],
  };
}
