import * as Effect from "effect/Effect";

import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const OLDER =
  "This part is OLDER THAN THE ROBOT: it has changed in Onshape since it was synced, so sizes and features here can be wrong.";
const WORDS = {
  "has-work": `${OLDER} It was left as it is, because it has changes that nobody sent, or versions to undo or redo to. Tell the user. Sync in the CAD panel brings the new state and asks before it drops anything.`,
  "not-read": `${OLDER} Weaver could not read it from Onshape just now. Do not rely on its sizes, and tell the user to click Sync in the CAD panel.`,
  "being-read": `${OLDER} Weaver is reading the new state right now. Read it again before you go on.`,
} satisfies Record<CadPartAndRobot.PartLag, string>;

/**
 * Before an agent reads or edits the open part: brings it up to the robot it is on, and gives what to say when
 * it is older all the same. Null when it is not.
 */
export const partLag = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const lag = yield* together.partLag({ threadId: thread.threadId });
  // With work in it, the user has chosen to go on from it, and the agent goes on with them.
  return lag === null ? null : { canEdit: lag === "has-work", words: WORDS[lag] };
});
