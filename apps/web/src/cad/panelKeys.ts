import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import {
  createContext,
  type FocusEvent,
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { isMacPlatform } from "../lib/utils";

export type PanelStep = "undo" | "redo";

const TEXT = "input, textarea, [contenteditable]:not([contenteditable=false])";

/** What the keys of the panel mean for what it shows now. Each part of it says only what is its own. */
interface PanelKeys extends Partial<Readonly<Record<PanelStep, () => void>>> {
  /** Null while there is no model to fit. */
  readonly fit?: (() => void) | null;
  /** Whatever is typed over a pick is about that: its size, or a wish for the chat. */
  readonly hasPick?: boolean;
  /** Closes or lets go of one thing, the last first. Returns whether there was something. */
  readonly escape?: () => boolean;
}

/** Which of the two this key asks for, null for any other. The key counts, not what a layout types with it. */
export const panelStepOf = (event: KeyboardEvent): PanelStep | null => {
  const mac = isMacPlatform(navigator.platform);
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.altKey) return null;
  const pressed = resolveEventKeys(event);
  if (pressed.has("z")) return event.shiftKey ? "redo" : "undo";
  return pressed.has("y") && !mac && !event.shiftKey ? "redo" : null;
};

/** Not with Shift, which begins a sentence for the chat. */
const isFit = ({ key, shiftKey, ctrlKey, metaKey, altKey }: KeyboardEvent) =>
  key.toLowerCase() === "f" && !shiftKey && !ctrlKey && !metaKey && !altKey;

/** The keys as a button's tooltip shows them. */
export const panelStepKeys = (step: PanelStep) => {
  if (isMacPlatform(navigator.platform)) return step === "undo" ? "⌘Z" : "⇧⌘Z";
  return step === "undo" ? "Ctrl Z" : "Ctrl Shift Z";
};

/** One for each panel that is on screen. */
const panels = new Set<{
  /** Whether the user is in it, or in a menu or question of it. */
  readonly isIn: (event: KeyboardEvent) => boolean;
  /** Whether this is the key that fits its model. */
  readonly fits: (event: KeyboardEvent) => boolean;
  readonly keyDown: (event: KeyboardEvent) => void;
}>();

/**
 * Whether this undo or redo is pressed in a CAD panel, or in a menu or question of one. Nobody else may take
 * it then, also when the panel does nothing with it.
 */
export const isStepInPanel = (event: KeyboardEvent) =>
  panelStepOf(event) !== null && [...panels].some(({ isIn }) => isIn(event));

/** Whether this letter is for the model. Any other that is typed beside a field begins a message in the chat. */
export const isFitInPanel = (event: KeyboardEvent) => [...panels].some(({ fits }) => fits(event));

/** For whatever would close with the panel in it: whether something in there takes this Escape first. */
export const escapesInPanel = (event: KeyboardEvent) => {
  // Whoever hears it first does it, and the mark on the event says so to the others.
  for (const { keyDown } of panels) keyDown(event);
  return event.defaultPrevented;
};

export const PanelKeysContext = createContext<Set<() => PanelKeys> | null>(null);

/**
 * Listens to the keys that the whole panel has in common. `keys` is for the views in it, to say what the
 * keys do. The panel's element takes the other two, which React also calls for its menus and questions.
 */
export function usePanelKeysIn(panel: RefObject<HTMLElement | null>) {
  const [keys] = useState(() => new Set<() => PanelKeys>());
  const focusedRef = useRef<EventTarget | null>(null);
  /** Whether the last click or focus was in the panel, for when nothing has the focus after it. */
  const wasInRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- after a click on the model, or when what had the focus is gone, keys land outside the panel
  useEffect(() => {
    const element = panel.current;
    const page = element?.ownerDocument;
    if (!element || !page) return;
    /** Before React hears of it, which says so if it was in the panel after all. */
    const leave = () => {
      wasInRef.current = false;
    };
    /** In the panel itself, or nowhere since, as after a click on the model. */
    const isOn = (target: Node) =>
      element.contains(target) || (wasInRef.current && target.contains(element));
    const isIn = ({ target }: KeyboardEvent) =>
      isOn(target as Node) || (target !== null && focusedRef.current === target);
    const parts = () => [...keys].map((read) => read());
    const fits = (event: KeyboardEvent) =>
      isFit(event) &&
      isOn(event.target as Node) &&
      (event.target as HTMLElement).closest(TEXT) === null &&
      parts().some(({ fit }) => fit) &&
      !parts().some(({ hasPick }) => hasPick);
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // Text has an undo of its own, but not in a field that is already saved.
      const types = target.closest(`:is(${TEXT}):not([data-saved])`);
      if (event.defaultPrevented || types !== null || !isOn(target)) return;
      if (event.key === "Escape") {
        // Otherwise the same key would stop the agent too. One press closes one thing, however long it is held.
        if (event.repeat || parts().some(({ escape }) => escape?.())) event.preventDefault();
        return;
      }
      if (fits(event)) {
        event.preventDefault();
        for (const { fit } of parts()) fit?.();
        return;
      }
      const step = panelStepOf(event);
      if (step === null) return;
      event.preventDefault();
      // One press is one step, or a held key would go on long after it is let go.
      if (!event.repeat) for (const own of parts()) own[step]?.();
    };
    const mine = { isIn, fits, keyDown };
    panels.add(mine);
    page.addEventListener("pointerdown", leave, true);
    page.addEventListener("focusin", leave, true);
    page.addEventListener("keydown", keyDown);
    return () => {
      panels.delete(mine);
      page.removeEventListener("pointerdown", leave, true);
      page.removeEventListener("focusin", leave, true);
      page.removeEventListener("keydown", keyDown);
    };
  }, [panel, keys]);
  return {
    keys,
    noteFocus: (event: FocusEvent) => {
      focusedRef.current = event.target;
      wasInRef.current = true;
    },
    notePress: () => {
      wasInRef.current = true;
    },
  };
}

/** Says what the keys of the panel do for as long as the caller is on screen. */
export function usePanelKeys(own: PanelKeys) {
  const keys = use(PanelKeysContext);
  const read = useEffectEvent(() => own);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the listener is outside of what React renders
  useEffect(() => {
    if (keys === null) return;
    const mine = () => read();
    keys.add(mine);
    return () => void keys.delete(mine);
  }, [keys]);
}
