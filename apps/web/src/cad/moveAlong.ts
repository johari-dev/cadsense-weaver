import type { KeyboardEvent } from "react";

/** For `onKeyDown` of a group of buttons: left and right move between them, whoever drew them. */
export const moveAlong = (event: KeyboardEvent<HTMLElement>) => {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (step === 0) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled)")];
  const at = buttons.indexOf(event.target as HTMLElement);
  if (at === -1) return;
  event.preventDefault();
  buttons[(at + step + buttons.length) % buttons.length]?.focus();
};
