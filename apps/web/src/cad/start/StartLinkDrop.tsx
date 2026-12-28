import { useEffect, useEffectEvent } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useOnshapeStatus } from "../../state/onshape";
import { useAtomCommand } from "../../state/use-atom-command";
import { cadEnvironment } from "../panel/cadEnvironment";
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
  const environmentId = usePrimaryEnvironmentId();
  const status = useOnshapeStatus();
  const account = status._tag === "signed-in" ? status.accountId : null;
  const preload = useAtomCommand(cadEnvironment.preloadAssembly, { reportFailure: false });
  const checkLast = useEffectEvent(() => {
    if (environmentId && account) void preload({ environmentId, input: {} });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- check the desktop's last robot on sign-in and return from a long absence
  useEffect(() => {
    if (!environmentId || !account) return;
    checkLast();
    let activeAt = Date.now();
    const active = () => {
      activeAt = Date.now();
    };
    const back = () => {
      if (Date.now() - activeAt >= 30 * 60_000) checkLast();
      active();
    };
    // A lid wake with Weaver in front need not blur the window. Keep the time
    // of the last input too, so a brief sleep during work stays quiet.
    const unsubscribe = window.desktopBridge?.onSystemResume?.(back);
    window.addEventListener("keydown", active);
    window.addEventListener("pointerdown", active);
    window.addEventListener("blur", active);
    window.addEventListener("focus", back);
    return () => {
      unsubscribe?.();
      window.removeEventListener("keydown", active);
      window.removeEventListener("pointerdown", active);
      window.removeEventListener("blur", active);
      window.removeEventListener("focus", back);
    };
  }, [environmentId, account]);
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
