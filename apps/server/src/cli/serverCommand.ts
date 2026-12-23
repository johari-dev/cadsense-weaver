import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import { type CliServerFlags, resolveServerConfig } from "./config.ts";
import { sharedServerCommandFlags } from "./serverFlags.ts";

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  // Before config resolution, which claims a port and creates directories.
  const [{ runServer }, DatabaseMaintenance] = yield* Effect.promise(() =>
    Promise.all([import("../server.ts"), import("../persistence/DatabaseMaintenance.ts")]),
  );
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveServerConfig(flags, logLevel, { rejectRunningServer: true });
  // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
  if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
    return yield* new CliError.UserError({
      cause:
        "Project paths cannot end in whitespace. Rename the folder or start from another directory.",
    });
  }
  const run = DatabaseMaintenance.withReclaimOnExit(
    config,
    runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, config)),
  );
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) return yield* run;
  return yield* stopOnLauncherLoss(run).pipe(
    Effect.catchTags({
      MigrationError: (cause) =>
        Effect.fail(cause.kind === "BadState" ? new IncompatibleDatabaseError({ cause }) : cause),
    }),
  );
});

/** The whole command line of the server binary. */
export const serverCommand = Command.make("t3", sharedServerCommandFlags, runServerCommand).pipe(
  Command.withDescription("Run the local server. The desktop app starts this for you."),
);
