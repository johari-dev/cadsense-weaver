import { T } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { Button } from "../../components/ui/button";
import { Kbd } from "../../components/ui/kbd";
import { isEditableFocused } from "../../lib/editableFocus";

const KEY = "b";
/** They have their own use for letters, such as going to an entry that begins with one. */
const POPUPS = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

/**
 * Shows the other one of a version and the draft for as long as this is held down, or B anywhere outside a
 * text field. It has to go away when there is no other one to show, and then lets go by itself.
 */
export function CadHoldToSee(props: {
  /** The version is on screen while nothing is held. Else the draft is. */
  readonly isVersionShown: boolean;
  readonly isHeld: boolean;
  readonly onHold: (isHeld: boolean) => void;
}) {
  const { isVersionShown, isHeld, onHold } = props;
  const button = useRef<HTMLButtonElement>(null);
  const hold = useEffectEvent((isOn: boolean) => onHold(isOn));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the key is for the whole page, and it can be let go where only the window hears of it
  useEffect(() => {
    const page = button.current?.ownerDocument;
    const view = page?.defaultView;
    if (!page || !view) return;
    const press = (event: KeyboardEvent) => {
      const { key, target } = event;
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.shiftKey || key.toLowerCase() !== KEY || isEditableFocused(target)) return;
      // In a narrow window the panel is in a dialog itself.
      const popup = (target as Element).closest(POPUPS);
      if (popup !== null && !popup.contains(button.current)) return;
      if (button.current?.checkVisibility() !== true) return;
      event.preventDefault();
      hold(true);
    };
    const release = ({ key }: KeyboardEvent) => {
      if (key.toLowerCase() === KEY) hold(false);
    };
    const leave = () => hold(false);
    page.addEventListener("keydown", press);
    page.addEventListener("keyup", release, true);
    view.addEventListener("blur", leave);
    return () => {
      page.removeEventListener("keydown", press);
      page.removeEventListener("keyup", release, true);
      view.removeEventListener("blur", leave);
      leave();
    };
  }, []);
  const isPress = ({ key }: Pick<KeyboardEvent, "key">) => key === " " || key === "Enter";
  return (
    <Button
      ref={button}
      size="xs"
      variant="outline"
      aria-pressed={isHeld}
      aria-keyshortcuts="B"
      // A finger that rests on it neither scrolls the card nor selects its text.
      className="touch-none select-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        // It is let go wherever the pointer is by then.
        event.currentTarget.setPointerCapture(event.pointerId);
        onHold(true);
      }}
      onPointerUp={() => onHold(false)}
      // Also when the browser takes the pointer away, as for a gesture of its own.
      onLostPointerCapture={() => onHold(false)}
      onKeyDown={(event) => {
        if (!isPress(event)) return;
        event.preventDefault();
        onHold(true);
      }}
      onKeyUp={(event) => {
        if (isPress(event)) onHold(false);
      }}
      onBlur={() => onHold(false)}
      onContextMenu={(event) => event.preventDefault()}
    >
      {isVersionShown ? <T>Hold to see now</T> : <T>Hold to see before</T>}
      <Kbd aria-hidden>B</Kbd>
    </Button>
  );
}
