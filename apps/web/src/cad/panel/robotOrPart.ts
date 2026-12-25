import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { CadAssemblyStatus, CadLocalCopyStatus, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

const RobotOrPart = Schema.Literals(["robot", "part"]);
export type RobotOrPart = typeof RobotOrPart.Type;
const keyOf = (threadRef: ScopedThreadRef) => `t3code:cad-view:${scopedThreadKey(threadRef)}`;

/** The assembly that the panel shows, null when it shows the thread's part, or neither is open. */
const robotOnScreen = (
  assembly: CadAssemblyStatus | null,
  copy: CadLocalCopyStatus["copy"],
  chosen: RobotOrPart,
) => (copy === null || chosen === "robot" ? assembly : null);

/** Which of the two a thread shows that has a robot and a part, as chosen last on this device. */
export function useRobotOrPart(threadRef: ScopedThreadRef) {
  const [chosen, choose] = useLocalStorage<RobotOrPart, string>(
    keyOf(threadRef),
    "robot",
    RobotOrPart,
    // The way between the two has to work also where nothing more can be saved.
    { keepRejected: true },
  );
  return {
    choose,
    robotOnScreen: (assembly: CadAssemblyStatus | null, copy: CadLocalCopyStatus["copy"]) =>
      robotOnScreen(assembly, copy, chosen),
  };
}

/** The same outside React. */
export const readRobotOnScreen = (
  threadRef: ScopedThreadRef,
  assembly: CadAssemblyStatus | null,
  copy: CadLocalCopyStatus["copy"],
) =>
  robotOnScreen(
    assembly,
    copy,
    readLocalStorageValue<RobotOrPart, string>(keyOf(threadRef), "robot", RobotOrPart),
  );
