import { useEffect, useEffectEvent } from "react";

import { asOnshapeLink, useOpenStartLink } from "./startLink";

const isLink = (event: DragEvent) => event.dataTransfer?.types.includes("text/uri-list") === true;
/** Whatever takes text or a drop of its own keeps it. */
const isTaken = ({ defaultPrevented, target }: DragEvent) =>
  defaultPrevented ||
  (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable]") !== null);
/** The first one of a list of addresses, in which other lines are comments. */
const firstLink = (list: string) =>
  asOnshapeLink(list.split(/\r?\n/).find((line) => line !== "" && !line.startsWith("#")) ?? "");

/** An Onshape link that is dropped anywhere on the main window opens as on the first screen. */
export function StartLinkDrop() {
  const openStartLink = useOpenStartLink();
  const onDragOver = useEffectEvent((event: DragEvent) => {
    // What the link is can only be read once it is dropped.
    if (isLink(event) && !isTaken(event)) event.preventDefault();
  });
  const onDrop = useEffectEvent((event: DragEvent) => {
    if (!isLink(event) || isTaken(event)) return;
    const startLink = firstLink(event.dataTransfer?.getData("text/uri-list") ?? "");
    if (startLink === null) return;
    event.preventDefault();
    void openStartLink(startLink);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a drop on whatever has no use for it ends at the window, outside this tree
  useEffect(() => {
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);
  return null;
}
