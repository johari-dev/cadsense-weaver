import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { CadAssemblyStatus, CadLocalCopyStatus, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import type { CadShownModel } from "../viewer/cadViewerTypes";
import { readLocalStorageValue, setLocalStorageItem } from "../../hooks/useLocalStorage";

const RobotOrPart = Schema.Literals(["robot", "part"]);
export type RobotOrPart = typeof RobotOrPart.Type;
const Followed = Schema.Struct({
  /** The time of the agent's last edit that the panel has gone along with, or stayed for. */
  seen: Schema.NullOr(Schema.Finite),
  /** The user's last message when they went to another view than the agent's. */
  leftAfter: Schema.NullOr(Schema.String),
});
type Kept = typeof Followed.Type & { readonly view: RobotOrPart };

/**
 * Which of the two each thread shows. Saved for the next start and otherwise of this window alone: whoever
 * measures something in one window must not be moved by what goes on in another.
 */
const useKept = create<Readonly<Record<string, Kept>>>(() => ({}));
/** As saved when this window first looked. */
const atFirst = new Map<string, Kept>();
const viewKey = (key: string) => `t3code:cad-view:${key}`;
const followedKey = (key: string) => `t3code:cad-followed:${key}`;
const keptOf = (key: string, now = useKept.getState()) => {
  const known = now[key] ?? atFirst.get(key);
  if (known) return known;
  const nothing = { seen: null, leftAfter: null };
  const saved = {
    ...readLocalStorageValue(followedKey(key), nothing, Followed),
    view: readLocalStorageValue<RobotOrPart, string>(viewKey(key), "robot", RobotOrPart),
  };
  atFirst.set(key, saved);
  return saved;
};
const keep = (key: string, change: Partial<Kept>) => {
  const { view, ...followed } = { ...keptOf(key), ...change };
  useKept.setState({ [key]: { ...followed, view } });
  try {
    setLocalStorageItem(viewKey(key), view, RobotOrPart);
    setLocalStorageItem(followedKey(key), followed, Followed);
  } catch {
    // The way between the two has to work also where nothing more can be saved.
  }
};
interface RobotView {
  /** The user has turned, moved or zoomed it, so the app never frames it anew. */
  readonly isTheirs: boolean;
  /** The app has begun to frame it, and the camera is not there yet. */
  readonly isFraming: boolean;
  /** The file that was on screen last, and the box around it. Both are null when there was nothing. */
  readonly last: {
    readonly robot: CadAssemblyStatus["robot"];
    readonly box: CadShownModel | null;
  } | null;
}
const NOT_SEEN: RobotView = { isTheirs: false, isFraming: false, last: null };
/**
 * By thread and assembly, for as long as the app runs. The store keeps the camera while the panel shows the
 * part or another thread, so this has to outlive that too.
 */
const robotViews = new Map<string, RobotView>();
export const robotViewOf = (key: string) => robotViews.get(key) ?? NOT_SEEN;
export const noteRobotView = (key: string, change: Partial<RobotView>) =>
  void robotViews.set(key, { ...robotViewOf(key), ...change });
/** As after a restart of the app. For tests. */
export const __forgetKeptViews = () => {
  robotViews.clear();
  atFirst.clear();
  useKept.setState({}, true);
};

/** The assembly that the panel shows, null when it shows the thread's part, or neither is open. */
const robotOnScreen = (
  assembly: CadAssemblyStatus | null,
  copy: CadLocalCopyStatus["copy"],
  view: RobotOrPart,
) => (copy === null || view === "robot" ? assembly : null);

/** Which of the two a thread shows that has a robot and a part. */
export function useRobotOrPart(threadRef: ScopedThreadRef) {
  const key = scopedThreadKey(threadRef);
  const { view, seen, leftAfter } = useKept((now) => keptOf(key, now));
  return {
    seen,
    leftAfter,
    keep: (change: Partial<Kept>) => keep(key, change),
    robotOnScreen: (assembly: CadAssemblyStatus | null, copy: CadLocalCopyStatus["copy"]) =>
      robotOnScreen(assembly, copy, view),
  };
}

/** The same outside React. */
export const readRobotOnScreen = (
  threadRef: ScopedThreadRef,
  assembly: CadAssemblyStatus | null,
  copy: CadLocalCopyStatus["copy"],
) => robotOnScreen(assembly, copy, keptOf(scopedThreadKey(threadRef)).view);
