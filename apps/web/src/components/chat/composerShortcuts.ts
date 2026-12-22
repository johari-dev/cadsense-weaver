import type { KeybindingCommand } from "@t3tools/contracts";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { closeOpenPopups } from "../ui/open-popups";
import type { ChatComposerHandle } from "./ChatComposer";
import type { ChatShortcutCommands, ChatShortcutHandler } from "./useChatShortcuts";

const COMPOSER_SHORTCUT_KEYS = [
  "modelPicker.toggle",
  "composer.increaseEffort",
  "composer.decreaseEffort",
  "composer.effort",
  "composer.mode",
] as const satisfies readonly KeybindingCommand[];

export const COMPOSER_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set(
  COMPOSER_SHORTCUT_KEYS,
);

const openControl =
  (composerRef: ComposerHandleRef, control: Parameters<ChatComposerHandle["openControl"]>[0]) =>
  ({ event }: { readonly event: KeyboardEvent }) => {
    if (!event.repeat) composerRef.current?.openControl(control);
  };

/** Chords that open or step the composer's controls. Held keys do not repeat them. */
export function composerShortcutCommands(composerRef: ComposerHandleRef): ChatShortcutCommands {
  return {
    "modelPicker.toggle": ({ event }) => {
      if (event.repeat || !composerRef.current) return;
      if (!composerRef.current.isModelPickerOpen()) closeOpenPopups();
      composerRef.current.toggleModelPicker();
    },
    "composer.increaseEffort": ({ event }) => {
      if (!event.repeat) composerRef.current?.stepReasoningEffort(1);
    },
    "composer.decreaseEffort": ({ event }) => {
      if (!event.repeat) composerRef.current?.stepReasoningEffort(-1);
    },
    "composer.effort": openControl(composerRef, "composer.effort"),
    "composer.mode": openControl(composerRef, "composer.mode"),
  } satisfies Record<(typeof COMPOSER_SHORTCUT_KEYS)[number], ChatShortcutHandler>;
}
