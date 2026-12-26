import { T } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { Button } from "../../components/ui/button";
import { Kbd } from "../../components/ui/kbd";
import { isEditableFocused } from "../../lib/editableFocus";
import { hasCommandForKeyDown } from "../../shortcuts/dispatcher";
import type { InUse } from "./followAgent";

const KEY = "b";
/** They have their own use for letters, such as going to an entry that begins with one. */
const POPUPS = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

/**
 * Shows the other one of a version and the draft for as long as this is held down, or B anywhere outside a
 * text field. It has to go away when there is no other one to show, and then lets go by itself.
 */
export function CadHoldToSee(props: {
  /** What it shows while it is held. */
  readonly shows: "version" | "now";
  readonly isHeld: boolean;
  readonly onHold: (isHeld: boolean) => void;
}) {
  const { shows, isHeld, onHold } = props;
  const button = useRef<HTMLButtonElement>(null);
  /** The key and the pointers that are down on it. The last one that lets go ends it. */
  const down = useRef(new Set<string | number>());
  const press = (by: string | number) => {
    down.current.add(by);
    if (down.current.size === 1) onHold(true);
  };
  const letGo = (by: string | number) => {
    if (down.current.delete(by) && down.current.size === 0) onHold(false);
  };
  const letAllGo = () => {
    if (down.current.size === 0) return;
    down.current.clear();
    onHold(false);
  };
  const onKey = useEffectEvent((isDown: boolean) => (isDown ? press(KEY) : letGo(KEY)));
  const onLeave = useEffectEvent(letAllGo);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the key is for the whole page, and it can be let go where only the window hears of it
  useEffect(() => {
    const page = button.current?.ownerDocument;
    const view = page?.defaultView;
    if (!page || !view) return;
    const keyDown = (event: KeyboardEvent) => {
      const { key, target } = event;
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.shiftKey || key.toLowerCase() !== KEY || isEditableFocused(target)) return;
      // Down since before this was here, or since it was let go for another reason.
      if (event.repeat) return;
      // In a narrow window the panel is in a dialog itself.
      const popup = (target as Element).closest(POPUPS);
      if (popup !== null && !popup.contains(button.current)) return;
      if (button.current?.checkVisibility() !== true) return;
      // The user can have given the key to something else.
      if (hasCommandForKeyDown(event)) return;
      event.preventDefault();
      onKey(true);
    };
    const keyUp = ({ key }: KeyboardEvent) => {
      if (key.toLowerCase() === KEY) onKey(false);
    };
    const leave = () => onLeave();
    page.addEventListener("keydown", keyDown);
    page.addEventListener("keyup", keyUp, true);
    view.addEventListener("blur", leave);
    return () => {
      page.removeEventListener("keydown", keyDown);
      page.removeEventListener("keyup", keyUp, true);
      view.removeEventListener("blur", leave);
      leave();
    };
  }, []);
  const isPressKey = (key: string) => key === " " || key === "Enter";
  return (
    <Button
      ref={button}
      size="xs"
      variant="outline"
      // Nothing else may take the panel for as long as it is held.
      data-cad-in-use={(isHeld ? "tool" : undefined) satisfies InUse}
      aria-pressed={isHeld}
      aria-keyshortcuts="B"
      // A finger that rests on it neither scrolls the card nor selects its text.
      className="touch-none select-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        // It is let go wherever the pointer is by then.
        event.currentTarget.setPointerCapture(event.pointerId);
        press(event.pointerId);
      }}
      onPointerUp={({ pointerId }) => letGo(pointerId)}
      // Also when the browser takes the pointer away, as for a gesture of its own.
      onPointerCancel={({ pointerId }) => letGo(pointerId)}
      onLostPointerCapture={({ pointerId }) => letGo(pointerId)}
      onKeyDown={(event) => {
        const { key, nativeEvent } = event;
        if (!isPressKey(key) || hasCommandForKeyDown(nativeEvent)) return;
        event.preventDefault();
        if (!event.repeat) press(key);
      }}
      onKeyUp={({ key }) => {
        if (isPressKey(key)) letGo(key);
      }}
      onBlur={() => {
        letGo(" ");
        letGo("Enter");
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {shows === "now" ? <T>Hold to see now</T> : <T>Hold to see before</T>}
      <Kbd aria-hidden>B</Kbd>
    </Button>
  );
}
