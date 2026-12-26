import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import {
  createContext,
  type FocusEvent,
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useRef,
} from "react";

import { isMacPlatform } from "../lib/utils";

export type PanelStep = "undo" | "redo";

/** What the keys of the panel mean for what it shows now. */
interface PanelKeys extends Readonly<Record<PanelStep, () => void>> {
  /** Closes what is open. Returns whether there was something. */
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

/** The keys as a button's tooltip shows them. */
export const panelStepKeys = (step: PanelStep) => {
  if (isMacPlatform(navigator.platform)) return step === "undo" ? "⌘Z" : "⇧⌘Z";
  return step === "undo" ? "Ctrl Z" : "Ctrl Shift Z";
};

/** Whether the user is in a panel, one for each that is on screen. */
const panels = new Set<(event: KeyboardEvent) => boolean>();

/**
 * Whether this undo or redo is pressed in a CAD panel, or in a menu or question of one. Nobody else may take
 * it then, also when the panel does nothing with it.
 */
export const isStepInPanel = (event: KeyboardEvent) =>
  panelStepOf(event) !== null && [...panels].some((isIn) => isIn(event));

export const PanelKeysContext = createContext<RefObject<PanelKeys | null> | null>(null);

/**
 * Listens to the keys that the whole panel has in common. `keysRef` is for the views in it, to say what the
 * keys do. The panel's element takes the other two, which React also calls for its menus and questions.
 */
export function usePanelKeysIn(panel: RefObject<HTMLElement | null>) {
  const keysRef = useRef<PanelKeys | null>(null);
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
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // Text has an undo of its own, but not in a field that is already saved.
      const types = target.closest(
        "input:not([data-saved]), textarea, [contenteditable]:not([contenteditable=false])",
      );
      if (event.defaultPrevented || types !== null || !isOn(target)) return;
      if (event.key === "Escape") {
        // Otherwise the same key would stop the agent too.
        if (keysRef.current?.escape?.()) event.preventDefault();
        return;
      }
      const step = panelStepOf(event);
      if (step === null) return;
      event.preventDefault();
      // One press is one step, or a held key would go on long after it is let go.
      if (!event.repeat) keysRef.current?.[step]();
    };
    panels.add(isIn);
    page.addEventListener("pointerdown", leave, true);
    page.addEventListener("focusin", leave, true);
    page.addEventListener("keydown", keyDown);
    return () => {
      panels.delete(isIn);
      page.removeEventListener("pointerdown", leave, true);
      page.removeEventListener("focusin", leave, true);
      page.removeEventListener("keydown", keyDown);
    };
  }, [panel]);
  return {
    keysRef,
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
  const keysRef = use(PanelKeysContext);
  const undo = useEffectEvent(own.undo);
  const redo = useEffectEvent(own.redo);
  const escape = useEffectEvent(() => own.escape?.() ?? false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the listener is outside of what React renders
  useEffect(() => {
    if (keysRef === null) return;
    const mine = { undo: () => undo(), redo: () => redo(), escape: () => escape() };
    keysRef.current = mine;
    return () => {
      if (keysRef.current === mine) keysRef.current = null;
    };
  }, [keysRef]);
}
