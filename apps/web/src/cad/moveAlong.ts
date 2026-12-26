import type { KeyboardEvent } from "react";

/** For `onKeyDown` of a group of buttons: also accept up and down in a vertical toolbar. */
export const moveAlong = (event: KeyboardEvent<HTMLElement>) => {
  const vertical = event.currentTarget.ariaOrientation === "vertical";
  const step =
    event.key === "ArrowRight" || (vertical && event.key === "ArrowDown")
      ? 1
      : event.key === "ArrowLeft" || (vertical && event.key === "ArrowUp")
        ? -1
        : 0;
  if (step === 0) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled)")];
  const at = buttons.indexOf(event.target as HTMLElement);
  if (at === -1) return;
  event.preventDefault();
  // A vertical arrow moves past Views. Enter or Space opens its menu.
  if (vertical) event.stopPropagation();
  buttons[(at + step + buttons.length) % buttons.length]?.focus();
};
