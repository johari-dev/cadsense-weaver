import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type RefObject, useEffect, useEffectEvent } from "react";

import { useQuietThreadShell } from "../../state/entities";
import type { RobotOrPart, useRobotOrPart } from "./robotOrPart";

/**
 * What an element of the panel says in `data-cad-in-use`, for as long as another view would take it from the
 * user: `tool` for something that is open, such as a section or a form, and `picked` for what they look at,
 * such as a part that is lit up. Only what is on screen counts, so nothing can hold the panel unseen.
 */
export type InUse = "tool" | "picked" | undefined;

/** The user's last message at the time of their last click or key in a thread's panel. */
const touchedAfter = new Map<string, string>();
/** The mouse and the fingers that are down on each panel, by their ids. `:active` knows one button only. */
const pressed = new WeakMap<HTMLElement, Set<number>>();

/** Open questions and menus. The sidebar of a small window is a dialog too, and stays there hidden. */
const ASKING = ["alertdialog", "dialog", "menu"]
  .map((role) => `[role="${role}"]:not([hidden], [hidden] *)`)
  .join();

const isInUse = (panel: HTMLElement, isTouched: boolean) => {
  const { activeElement } = panel.ownerDocument;
  return (
    (pressed.get(panel)?.size ?? 0) > 0 ||
    panel.querySelector('[data-cad-in-use="tool"]') !== null ||
    (isTouched && panel.querySelector('[data-cad-in-use="picked"]') !== null) ||
    (panel.contains(activeElement) && activeElement?.matches("input, textarea") === true) ||
    // In a narrow window the panel is in a dialog itself.
    [...panel.ownerDocument.querySelectorAll(ASKING)].some((popup) => !popup.contains(panel))
  );
};

const ENDS = ["pointerup", "pointercancel"] as const;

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
    /** Null until the assembly says whether the edited studio is one of its sources. */
    readonly partInAssembly: boolean | null;
    /** When the agent last changed something on each. */
    readonly agentAt: Readonly<Record<RobotOrPart, string | undefined>>;
  },
) {
  const { panel, isVisible, view, agentAt, partInAssembly } = options;
  const key = scopedThreadKey(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const lastMessage = shell?.latestUserAuthoredMessageAt ?? shell?.latestUserMessageAt ?? "none";
  const [part, robot] = [timeOf(agentAt.part), timeOf(agentAt.robot)];
  const agentsView: RobotOrPart = (part ?? 0) > (robot ?? 0) ? "part" : "robot";
  const at = agentsView === "part" ? part : robot;
  /** What it did before the user's last message is over. */
  const isNew = at !== null && at >= (timeOf(lastMessage) ?? 0);
  const follow = useEffectEvent(() => {
    if (view === null || at === null || at <= (seen ?? 0)) return;
    const stays =
      agentsView === view ||
      (view === "robot" && partInAssembly) ||
      // Nobody saw it when it came, and the user has gone on since.
      !isNew ||
      leftAfter === lastMessage ||
      (panel.current !== null && isInUse(panel.current, touchedAfter.get(key) === lastMessage));
    if (!stays && view === "robot" && partInAssembly === null) return;
    keep({ seen: at, ...(!stays && { view: agentsView }) });
  });
  const isShown = isVisible && view !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent edits on the server, and whether the user has something going is only known when that arrives
  useEffect(() => {
    if (isShown) follow();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once for each edit of the agent
  }, [isShown, at, partInAssembly]);
  return {
    /** For a click of the user's. Whoever goes to where the agent works goes along with it again. */
    choose: (next: RobotOrPart) =>
      keep({ view: next, leftAfter: isNew && next === agentsView ? null : lastMessage }),
    /** For every click and key in the panel. */
    onTouch: () => void touchedAfter.set(key, lastMessage),
    onPress: ({ pointerId }: Pick<PointerEvent, "pointerId">) => {
      const { current } = panel;
      if (current === null) return;
      touchedAfter.set(key, lastMessage);
      const down = pressed.get(current) ?? new Set();
      pressed.set(current, down.add(pointerId));
      const page = current.ownerDocument;
      const release = (ended: PointerEvent) => {
        if (ended.pointerId !== pointerId) return;
        down.delete(pointerId);
        for (const end of ENDS) page.removeEventListener(end, release, true);
      };
      // It can end anywhere on the page.
      for (const end of ENDS) page.addEventListener(end, release, true);
    },
  };
}
