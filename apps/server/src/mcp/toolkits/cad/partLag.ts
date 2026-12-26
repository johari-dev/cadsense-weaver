import * as Effect from "effect/Effect";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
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

const OLDER_ROBOT =
  "The robot is OLDER THAN THE OPEN PART: that part was synced after the robot, so here it can still have its old shape.";
const ROBOT_WORDS = {
  "not-read": `${OLDER_ROBOT} Weaver could not read the robot from Onshape just now. Tell the user to click Sync at the robot in the CAD panel.`,
  "being-read": `${OLDER_ROBOT} Weaver is reading the new state right now. Look again in a moment.`,
} satisfies Record<CadPartAndRobot.RobotLag, string>;

/**
 * The robot, and what `ask` says of it and the open part. Asking can bring the robot up to date, so it is asked
 * again then. Whoever goes on with it for a while can compare the revision, because a sync can come in between.
 */
export const robotWith = Effect.fnUntraced(function* <A, E, R>(ask: Effect.Effect<A, E, R>) {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const before = yield* assemblies.read({ threadId: thread.threadId });
  const said = yield* ask;
  const now = yield* assemblies.read({ threadId: thread.threadId });
  return { ...now, said: now.revision === before.revision ? said : yield* ask };
});

/** The same for an agent that reads the robot. While it is being read, nothing else can be drawn on it. */
export const robotLag = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const lag = yield* together.robotLag({ threadId: thread.threadId });
  return lag === null ? null : { isBeingRead: lag === "being-read", words: ROBOT_WORDS[lag] };
});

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
