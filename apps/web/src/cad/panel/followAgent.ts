import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type RefObject, useEffect, useEffectEvent } from "react";

import { useQuietThreadShell } from "../../state/entities";
import type { RobotOrPart, useRobotOrPart } from "./robotOrPart";

/**
 * Marks what another view would take from the user: `tool` for something that is open, such as a section or
 * a form, and `picked` for what is lit up.
 */
export type InUse = "tool" | "picked" | undefined;

/** The user's last message at the time of their last click or key in a thread's panel. */
const touchedAfter = new Map<string, string>();

const isInUse = (panel: HTMLElement, isTouched: boolean) => {
  const { activeElement } = panel.ownerDocument;
  return (
    // A finger or the mouse button is down on it.
    panel.matches(":active") ||
    panel.querySelector('[data-cad-in-use="tool"]') !== null ||
    (isTouched && panel.querySelector('[data-cad-in-use="picked"]') !== null) ||
    (panel.contains(activeElement) && activeElement?.matches("input, textarea") === true) ||
    panel.ownerDocument.querySelector('[role="alertdialog"], [role="dialog"]') !== null
  );
};

/** Null also for what is no time, which nothing could ever be later than. */
const timeOf = (text: string | undefined | null) => {
  const time = Date.parse(text ?? "");
  return Number.isNaN(time) ? null : time;
};

/**
 * The panel goes along with the agent: to the part when the agent changes that, to the robot when it places
 * parts. It stays while the user has something going there, and where they went themselves since their last
 * message. Every edit of the agent asks anew.
 */
export function useFollowAgent(
  threadRef: ScopedThreadRef,
  { seen, leftAfter, keep }: ReturnType<typeof useRobotOrPart>,
  options: {
    readonly panel: RefObject<HTMLElement | null>;
    readonly isVisible: boolean;
    /** Null while there is only one of the two. */
    readonly view: RobotOrPart | null;
    /** When the agent last changed something on each. */
    readonly agentAt: Readonly<Record<RobotOrPart, string | undefined>>;
    /** The user has to decide something on this view. */
    readonly isAsked: boolean;
  },
) {
  const { panel, isVisible, view, agentAt, isAsked } = options;
  const key = scopedThreadKey(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const lastMessage = shell?.latestUserAuthoredMessageAt ?? shell?.latestUserMessageAt ?? "none";
  const [part, robot] = [timeOf(agentAt.part), timeOf(agentAt.robot)];
  const agentsView: RobotOrPart = (part ?? 0) > (robot ?? 0) ? "part" : "robot";
  const at = agentsView === "part" ? part : robot;
  const follow = useEffectEvent(() => {
    if (view === null || at === null || at <= (seen ?? 0)) return;
    const stays =
      agentsView === view ||
      // Nobody saw it when it came, and the user has gone on since.
      at < (timeOf(lastMessage) ?? 0) ||
      leftAfter === lastMessage ||
      isAsked ||
      (panel.current !== null && isInUse(panel.current, touchedAfter.get(key) === lastMessage));
    keep({ seen: at, ...(!stays && { view: agentsView }) });
  });
  const isShown = isVisible && view !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent edits on the server, and whether the user has something going is only known when that arrives
  useEffect(() => {
    if (isShown) follow();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once for each edit of the agent
  }, [isShown, at]);
  return {
    /** For a click of the user's. Whoever goes to where the agent works goes along with it again. */
    choose: (next: RobotOrPart) =>
      keep({ view: next, leftAfter: at !== null && next === agentsView ? null : lastMessage }),
    onTouch: () => void touchedAfter.set(key, lastMessage),
  };
}
