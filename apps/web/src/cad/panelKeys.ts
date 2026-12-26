import { createContext, type RefObject, use, useEffect, useEffectEvent, useRef } from "react";

import { isMacPlatform } from "../lib/utils";

export type PanelStep = "undo" | "redo";

/** What the keys of the panel mean for what it shows now. */
interface PanelKeys extends Readonly<Record<PanelStep, () => void>> {
  /** Closes what is open. Returns whether there was something. */
  readonly escape?: () => boolean;
}

type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** Which of the two this key asks for, null for any other. */
export const panelStepOf = (event: Key): PanelStep | null => {
  const mac = isMacPlatform(navigator.platform);
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  return key === "y" && !mac && !event.shiftKey ? "redo" : null;
};

/** The keys as a button's tooltip shows them. */
export const panelStepKeys = (step: PanelStep) => {
  if (isMacPlatform(navigator.platform)) return step === "undo" ? "⌘Z" : "⇧⌘Z";
  return step === "undo" ? "Ctrl Z" : "Ctrl Shift Z";
};

/** Whether a key goes to a panel, one for each that is on screen. */
const panels = new Set<(event: KeyboardEvent) => boolean>();

/** Undo and redo belong to a CAD panel while the user is in it, also when it has nothing left to undo. */
export const isStepForPanel = (event: KeyboardEvent) =>
  panelStepOf(event) !== null && [...panels].some((isFor) => isFor(event));

export const PanelKeysContext = createContext<RefObject<PanelKeys | null> | null>(null);

/**
 * Listens to the keys that the whole panel has in common, and gives what the views in it need to say what
 * the keys do. A field with text of its own keeps them.
 */
export function usePanelKeysIn(panel: RefObject<HTMLElement | null>) {
  const keys = useRef<PanelKeys | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- after a click on the model, or when what had the focus is gone, keys land outside the panel
  useEffect(() => {
    const element = panel.current;
    const page = element?.ownerDocument;
    if (!element || !page) return;
    let clickedInside = false;
    const press = (event: PointerEvent) => {
      clickedInside = element.contains(event.target as Node | null);
    };
    const isFor = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      // A field whose text is already saved has nothing of its own to undo.
      const types = target.closest?.(
        "input:not([data-saved]), textarea, [contenteditable]:not([contenteditable=false])",
      );
      if (types) return false;
      // A click on the model leaves the focus on whatever holds the panel, or on nothing.
      return element.contains(target) || (clickedInside && target.contains(element));
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isFor(event)) return;
      if (event.key === "Escape") {
        // Otherwise the same key would stop the agent too.
        if (keys.current?.escape?.()) event.preventDefault();
        return;
      }
      const step = panelStepOf(event);
      if (step === null) return;
      event.preventDefault();
      // One press is one step, or a held key would go on long after it is let go.
      if (!event.repeat) keys.current?.[step]();
    };
    panels.add(isFor);
    page.addEventListener("pointerdown", press, true);
    page.addEventListener("keydown", keyDown);
    return () => {
      panels.delete(isFor);
      page.removeEventListener("pointerdown", press, true);
      page.removeEventListener("keydown", keyDown);
    };
  }, [panel]);
  return keys;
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
