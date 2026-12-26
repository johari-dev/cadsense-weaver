import * as Effect from "effect/Effect";

import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const OLDER =
  "is OLDER THAN THE ROBOT: it has changed in Onshape since it was synced, so sizes and features";
const IN_PART = `This part ${OLDER} here can be wrong.`;
const ON_ROBOT = `The part you have open ${OLDER} of what you place from it can be wrong.`;
const WORDS = {
  "has-work": `It was left as it is, because it has changes that nobody sent, or versions to undo or redo to. Tell the user. Sync in the CAD panel brings the new state and asks before it drops anything.`,
  "not-read": `Weaver could not read it from Onshape just now. Do not rely on its sizes, and tell the user to click Sync in the CAD panel.`,
  "being-read": `Weaver is reading the new state right now. Read it again before you go on.`,
} satisfies Record<CadPartAndRobot.PartLag, string>;

/**
 * Before an agent reads or edits the open part: brings it up to the robot it is on, and gives what to say when
 * it is older all the same. Null when it is not. `onRobot` is for tools that show or place its copies.
 */
const lagOf = Effect.fnUntraced(function* (onRobot: boolean) {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const lag = yield* together.partLag({ threadId: thread.threadId });
  // With work in it, the user has chosen to go on from it, and the agent goes on with them.
  const older = onRobot ? ON_ROBOT : IN_PART;
  return lag === null ? null : { canEdit: lag === "has-work", words: `${older} ${WORDS[lag]}` };
});
export const partLag = lagOf(false);
export const partLagOnRobot = lagOf(true);
