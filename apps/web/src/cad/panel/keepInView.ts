import { useEffect, useRef } from "react";

import type { CadShownModel, CadViewer } from "../viewer/cadViewerTypes";

/** Whether all of it is on the canvas, with whatever floats over that. */
const isInView = ({ canvas, project }: CadViewer, { min, max }: CadShownModel) =>
  [min, max].every(([x]) =>
    [min, max].every(([, y]) =>
      [min, max].every(([, , z]) => {
        const at = project([x, y, z]);
        return (
          at !== null &&
          at.x >= 0 &&
          at.y >= 0 &&
          at.x <= canvas.clientWidth &&
          at.y <= canvas.clientHeight
        );
      }),
    ),
  );

/**
 * Fits a part that has outgrown the view, from the same direction. Only when all of the shape before was in
 * view, because whoever has moved closer wants to stay there. `part` names what is open.
 */
export function useKeepInView(viewer: CadViewer | null, part: string, isHeld: boolean) {
  /** Outlives the viewer, which is away while the next shape loads. */
  const seen = useRef<{ readonly part: string; readonly shape: CadShownModel | null } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows what the viewer draws outside React
  useEffect(() => {
    if (viewer === null || isHeld) return;
    const look = () => {
      const shape = viewer.model();
      const before = seen.current?.part === part ? seen.current.shape : null;
      if (shape === before) return;
      seen.current = { part, shape };
      // Not out of the hand of somebody who is turning it.
      if (before === null || shape === null || viewer.canvas.matches(":active")) return;
      if (isInView(viewer, before) && !isInView(viewer, shape)) viewer.setView("fit");
    };
    look();
    return viewer.onViewChange(look);
  }, [viewer, part, isHeld]);
}
