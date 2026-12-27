import * as Effect from "effect/Effect";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const OLDER =
  "is OLDER THAN THE ASSEMBLY: it has changed in Onshape since it was synced, so sizes and features";
const IN_PART = `This part ${OLDER} here can be wrong.`;
const ON_ROBOT = `The part you have open ${OLDER} of what you place from it can be wrong.`;
const WORDS = {
  "has-work": `It was left as it is, because it has changes that nobody sent, or versions to undo or redo to. Tell the user. Sync in the CAD panel brings the new state and asks before it drops anything.`,
  "not-read": `Weaver could not read it from Onshape just now. Do not rely on its sizes, and tell the user to click Sync in the CAD panel.`,
  "being-read": `Weaver is reading the new state right now. Read it again before you go on.`,
} satisfies Record<CadPartAndRobot.PartLag, string>;

const OLDER_ROBOT =
  "The assembly is OLDER THAN THE OPEN PART: that part was synced after the assembly, so here it can still have its old shape.";
const ROBOT_WORDS = {
  "not-read": `${OLDER_ROBOT} Weaver could not read the assembly from Onshape just now. Tell the user to click Sync at the assembly in the CAD panel.`,
  "being-read": `${OLDER_ROBOT} Weaver is reading the new state right now. Look again in a moment.`,
} satisfies Record<CadPartAndRobot.RobotLag, string>;
/** The part was synced after the agent had asked. */
export const ROBOT_FELL_BEHIND = `${OLDER_ROBOT} Look again in a moment.`;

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

/** What to say of the open part. Null when it is not older than the robot. */
const aboutPart = (lag: CadPartAndRobot.PartLag | null, older: string) =>
  // With work in it, the user has chosen to go on from it, and the agent goes on with them.
  lag === null ? null : { canEdit: lag === "has-work", words: `${older} ${WORDS[lag]}` };

/** Local edits use the revision the agent saw, even while the assembly is catching up. */
export const partLag = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const lag = yield* together.partLag({ threadId: thread.threadId }, "local");
  if (lag === null) return null;
  return {
    words: `${IN_PART} Keep working in the local draft. Tell the user that its sizes may differ from the assembly.`,
  };
});

/** Placement still checks the part against the assembly. */
export const partLagOnRobot = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  return aboutPart(yield* together.partLag({ threadId: thread.threadId }), ON_ROBOT);
});

/** The same for an agent that reads the robot. While that is being read, nothing else can be drawn on it. */
export const lagsOnRobot = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const { robot, part } = yield* together.lags({ threadId: thread.threadId });
  return {
    robot: robot && { isBeingRead: robot === "being-read", words: ROBOT_WORDS[robot] },
    part: aboutPart(part, ON_ROBOT),
  };
});
