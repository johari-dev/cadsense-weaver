import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { type RefObject, useEffect, useEffectEvent } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useQuietThreadShell } from "../../state/entities";
import type { RobotOrPart } from "./robotOrPart";

/**
 * Marks what another view would take from the user: `tool` for something that is open, such as a section or
 * a form, and `picked` for what is lit up.
 */
export type InUse = "tool" | "picked" | undefined;

/** The user's last message at the time of their last click or key in a thread's panel. */
const touchedAfter = new Map<string, string>();
const Remembered = Schema.NullOr(Schema.String);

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

/**
 * The panel goes along with the agent: to the part when the agent changes that, to the robot when it places
 * parts. It stays while the user has something going there, and where they went themselves since their last
 * message. Every edit of the agent asks anew.
 */
export function useFollowAgent(
  threadRef: ScopedThreadRef,
  options: {
    readonly panel: RefObject<HTMLElement | null>;
    readonly isVisible: boolean;
    /** Null while there is only one of the two. */
    readonly view: RobotOrPart | null;
    /** When the agent last changed something on each, null if never. */
    readonly agentAt: Readonly<Record<RobotOrPart, string | null>>;
    /** The user has to decide something on this view. */
    readonly isAsked: boolean;
    readonly show: (view: RobotOrPart) => void;
  },
) {
  const { panel, isVisible, view, agentAt, isAsked, show } = options;
  const key = scopedThreadKey(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const message = shell?.latestUserAuthoredMessageAt ?? shell?.latestUserMessageAt;
  const lastMessage = message ?? "none";
  const remember = { keepRejected: true };
  const [seen, setSeen] = useLocalStorage<string | null, string | null>(
    `t3code:cad-agent-seen:${key}`,
    null,
    Remembered,
    remember,
  );
  /** The message after which the user went to another view than the agent's. */
  const [leftAfter, setLeftAfter] = useLocalStorage<string | null, string | null>(
    `t3code:cad-view-chosen:${key}`,
    null,
    Remembered,
    remember,
  );
  const { part, robot } = agentAt;
  const agentsView: RobotOrPart = (part ?? "") > (robot ?? "") ? "part" : "robot";
  const at = agentAt[agentsView];
  const follow = useEffectEvent(() => {
    if (view === null || at === null || at <= (seen ?? "")) return;
    setSeen(at);
    if (agentsView === view || leftAfter === lastMessage || isAsked) return;
    if (panel.current && isInUse(panel.current, touchedAfter.get(key) === lastMessage)) return;
    show(agentsView);
  });
  const isShown = isVisible && view !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent edits on the server, and whether the user has something going is only known when that arrives
  useEffect(() => {
    if (isShown) follow();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once for each edit of the agent
  }, [isShown, at]);
  return {
    /** For a click of the user's. Whoever goes to where the agent works goes along with it again. */
    choose: (next: RobotOrPart) => {
      setLeftAfter(at === null || next === agentsView ? null : lastMessage);
      show(next);
    },
    onTouch: () => void touchedAfter.set(key, lastMessage),
  };
}
