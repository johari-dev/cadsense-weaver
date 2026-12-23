#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { resolveGitWorktreePath } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";

import { defaultDevMemoryLimitBytes, enforceDevMemoryLimit } from "./lib/dev-memory-limit.ts";
import { acquireDevRunnerLock } from "./lib/dev-runner-lock.ts";
import { loadRepoEnv } from "./lib/public-config.ts";

Object.assign(process.env, loadRepoEnv());

const BASE_SERVER_PORT = 13773;
const BASE_WEB_PORT = 5733;
const MAX_HASH_OFFSET = 3000;
const MAX_PORT = 65535;
// Vite and the server both bind this numeric loopback. Announcing `localhost` could send the
// browser, and its sign-in token, to another account's listener on the other family.
const LOOPBACK_HOST = "127.0.0.1";
// Browsers block these ports before networking even when curl accepts them.
// https://fetch.spec.whatwg.org/#port-blocking
const FETCH_BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);
// Dev binds loopback; other interfaces cannot establish port availability.
const DEV_PORT_PROBE_HOSTS = ["127.0.0.1", "::1"] as const;
// Data folders of the installed app and of T3 Code. A dev run must never open either.
const INSTALLED_HOME_NAMES = [".cadsense-weaver", ".t3"] as const;
const DEV_HOME_NAME = ".cadsense-weaver";

const MODE_ARGS = {
  dev: [
    "run",
    "--filter=@t3tools/contracts",
    "--filter=@t3tools/web",
    "--filter=t3",
    "--parallel",
    "dev",
  ],
  "dev:server": ["run", "--filter=t3", "dev"],
  "dev:web": ["run", "--filter=@t3tools/web", "dev"],
  "dev:desktop": ["run", "--filter=@t3tools/desktop", "--filter=@t3tools/web", "dev"],
} as const satisfies Record<string, ReadonlyArray<string>>;

type DevMode = keyof typeof MODE_ARGS;
type PortAvailabilityCheck<R = never> = (
  port: number,
  role?: "server" | "web",
) => Effect.Effect<boolean, NetService.NetListenError, R>;

const DEV_RUNNER_MODES = Object.keys(MODE_ARGS) as Array<DevMode>;

export function isBrowserAllowedPort(port: number): boolean {
  return !FETCH_BAD_PORTS.has(port);
}

export class DevRunnerConfigurationError extends Schema.TaggedError<DevRunnerConfigurationError>()(
  "DevRunnerConfigurationError",
  {
    configKeys: Schema.Array(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read dev-runner configuration: ${this.configKeys.join(", ")}.`;
  }
}

export class DevRunnerInvalidPortOffsetError extends Schema.TaggedError<DevRunnerInvalidPortOffsetError>()(
  "DevRunnerInvalidPortOffsetError",
  {
    configKey: Schema.Literal("T3CODE_PORT_OFFSET"),
    portOffset: Schema.Number,
    minimum: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.configKey} must be at least ${this.minimum}; received ${this.portOffset}.`;
  }
}

export class DevRunnerPortExhaustedError extends Schema.TaggedError<DevRunnerPortExhaustedError>()(
  "DevRunnerPortExhaustedError",
  {
    startOffset: Schema.Number,
    requireServerPort: Schema.Boolean,
    requireWebPort: Schema.Boolean,
    baseServerPort: Schema.Number,
    baseWebPort: Schema.Number,
    maximumPort: Schema.Number,
  },
) {
  override get message(): string {
    return `No required dev ports were available from offset ${this.startOffset} through maximum port ${this.maximumPort}.`;
  }
}

export class DevRunnerProcessError extends Schema.TaggedError<DevRunnerProcessError>()(
  "DevRunnerProcessError",
  {
    operation: Schema.Literals(["spawn", "wait-for-exit"]),
    mode: Schema.Literals(["dev", "dev:server", "dev:web", "dev:desktop"]),
    executable: Schema.Literal("vp"),
    argumentCount: Schema.Number,
    shell: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Dev-runner process operation "${this.operation}" failed for mode "${this.mode}".`;
  }
}

export class DevRunnerProcessExitError extends Schema.TaggedError<DevRunnerProcessExitError>()(
  "DevRunnerProcessExitError",
  {
    mode: Schema.Literals(["dev", "dev:server", "dev:web", "dev:desktop"]),
    executable: Schema.Literal("vp"),
    argumentCount: Schema.Number,
    shell: Schema.Boolean,
    exitCode: Schema.Number,
  },
) {
  override get message(): string {
    return `Dev-runner process exited with code ${this.exitCode} in mode "${this.mode}".`;
  }
}

export class DevRunnerInstalledHomeError extends Schema.TaggedError<DevRunnerInstalledHomeError>()(
  "DevRunnerInstalledHomeError",
  { homeDir: Schema.String },
) {
  override get message(): string {
    return `--home-dir ${this.homeDir} belongs to an installed app. Choose another folder, or leave --home-dir out to use this checkout's own.`;
  }
}

const optionalStringConfig = (name: string): Config.Config<string | undefined> =>
  Config.String(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)),
  );
const optionalBooleanConfig = (name: string): Config.Config<boolean | undefined> =>
  Config.Boolean(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)),
  );
const optionalIntegerConfig = (name: string): Config.Config<number | undefined> =>
  Config.Int(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)),
  );
const OffsetConfig = Config.all({
  portOffset: optionalIntegerConfig("T3CODE_PORT_OFFSET"),
  devInstance: optionalStringConfig("T3CODE_DEV_INSTANCE"),
});

export function resolveOffset(config: {
  readonly portOffset: number | undefined;
  readonly devInstance: string | undefined;
  readonly worktreePath?: string | undefined;
}): Effect.Effect<
  { readonly offset: number; readonly source: string },
  DevRunnerInvalidPortOffsetError
> {
  if (config.portOffset !== undefined) {
    if (config.portOffset < 0) {
      return Effect.fail(
        new DevRunnerInvalidPortOffsetError({
          configKey: "T3CODE_PORT_OFFSET",
          portOffset: config.portOffset,
          minimum: 0,
        }),
      );
    }
    return Effect.succeed({
      offset: config.portOffset,
      source: `T3CODE_PORT_OFFSET=${config.portOffset}`,
    });
  }

  const seed = config.devInstance?.trim();
  if (seed) {
    if (/^\d+$/.test(seed)) {
      return Effect.succeed({
        offset: Number(seed),
        source: `numeric T3CODE_DEV_INSTANCE=${seed}`,
      });
    }

    const offset = ((Hash.string(seed) >>> 0) % MAX_HASH_OFFSET) + 1;
    return Effect.succeed({ offset, source: `hashed T3CODE_DEV_INSTANCE=${seed}` });
  }

  const worktreePath = config.worktreePath?.trim();
  if (worktreePath) {
    const offset = ((Hash.string(worktreePath) >>> 0) % MAX_HASH_OFFSET) + 1;
    return Effect.succeed({ offset, source: `worktree ${worktreePath}` });
  }

  return Effect.succeed({ offset: 0, source: "default ports" });
}

const expandHome = Effect.fn("dev-runner.expandHome")(function* (
  dir: string | undefined,
): Effect.fn.Return<string | undefined, never, Path.Path> {
  const path = yield* Path.Path;
  const configured = dir?.trim();
  if (!configured) return undefined;
  if (configured === "~") return yield* HostProcess.HomeDirectory;
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return path.join(yield* HostProcess.HomeDirectory, configured.slice(2));
  }
  return path.resolve(configured);
});

const isInstalledHome = Effect.fn("dev-runner.isInstalledHome")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userHome = yield* HostProcess.HomeDirectory;
  const canonical = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
  const candidates = [dir, yield* canonical(dir)];
  for (const name of INSTALLED_HOME_NAMES) {
    const installed = path.join(userHome, name);
    for (const root of [installed, yield* canonical(installed)]) {
      if (
        candidates.some((candidate) => `${candidate}${path.sep}`.startsWith(`${root}${path.sep}`))
      ) {
        return true;
      }
    }
  }
  return false;
});

/**
 * The data folder of a dev run: `--home-dir`, then a linked worktree's own folder, then
 * T3CODE_HOME, then this checkout's own folder. An agent shell inherits T3CODE_HOME from the app
 * that started it, so an ambient value never outranks a worktree and is ignored when it names an
 * installed app's folder.
 */
export const resolveDevHome = Effect.fn("dev-runner.resolveDevHome")(function* (input: {
  readonly homeDir: string | undefined;
  readonly ambientHome: string | undefined;
  readonly worktreePath: string | undefined;
}) {
  const path = yield* Path.Path;
  const explicit = yield* expandHome(input.homeDir);
  if (explicit !== undefined) {
    if (yield* isInstalledHome(explicit)) {
      return yield* new DevRunnerInstalledHomeError({ homeDir: explicit });
    }
    return explicit;
  }
  if (input.worktreePath !== undefined) return path.join(input.worktreePath, DEV_HOME_NAME);
  const ambient = yield* expandHome(input.ambientHome);
  if (ambient !== undefined && !(yield* isInstalledHome(ambient))) return ambient;
  return path.join(path.dirname(import.meta.dirname), DEV_HOME_NAME);
});

interface CreateDevRunnerEnvInput {
  readonly mode: DevMode;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly serverOffset: number;
  readonly webOffset: number;
  readonly homeDir: string;
  readonly browser: boolean | undefined;
  readonly autoBootstrapProjectFromCwd: boolean | undefined;
  readonly logWebSocketEvents: boolean | undefined;
  readonly port: number | undefined;
  readonly devUrl: URL | undefined;
}

export const createDevRunnerEnv = Effect.fn("dev-runner.createDevRunnerEnv")(function* ({
  mode,
  baseEnv,
  serverOffset,
  webOffset,
  homeDir,
  browser,
  autoBootstrapProjectFromCwd,
  logWebSocketEvents,
  port,
  devUrl,
}: CreateDevRunnerEnvInput): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const serverPort = port ?? BASE_SERVER_PORT + serverOffset;
  const webPort = BASE_WEB_PORT + webOffset;
  const path = yield* Path.Path;
  const isDesktopMode = mode === "dev:desktop";

  const output: NodeJS.ProcessEnv = {
    ...baseEnv,
    T3CODE_HOME: homeDir,
    PORT: String(webPort),
    // Vite's loadRepoEnv can restore HOST, or this, from .env; set in every mode, it keeps
    // Vite's bind on the announced URL.
    T3CODE_DEV_WEB_HOST: LOOPBACK_HOST,
    VITE_DEV_SERVER_URL: devUrl?.toString() ?? `http://${LOOPBACK_HOST}:${webPort}`,
  };

  if (!isDesktopMode) {
    output.T3CODE_PORT = String(serverPort);
    // An inherited HOST pins Vite's HMR socket via explicitHost in apps/web/vite.config.ts.
    // Only desktop mode should set it.
    delete output.HOST;
    if (mode === "dev" || mode === "dev:web") {
      // Browser dev is single-origin: everything (including /ws) is proxied
      // through Vite, so the client must resolve its backend from
      // window.location.origin rather than a baked-in localhost URL.
      delete output.VITE_HTTP_URL;
      delete output.VITE_WS_URL;
      // Deleting is not enough on its own: vite.config.ts calls loadRepoEnv,
      // which merges `.env`/`.env.local` *under* this env, so a developer
      // with either URL in their `.env` would get it back and silently lose
      // single-origin mode.
      output.T3CODE_SINGLE_ORIGIN_DEV = "1";
    } else {
      output.VITE_HTTP_URL = `http://${LOOPBACK_HOST}:${serverPort}`;
      output.VITE_WS_URL = `ws://${LOOPBACK_HOST}:${serverPort}`;
      delete output.T3CODE_SINGLE_ORIGIN_DEV;
    }
  } else {
    output.T3CODE_PORT = String(serverPort);
    output.VITE_HTTP_URL = `http://${LOOPBACK_HOST}:${serverPort}`;
    output.VITE_WS_URL = `ws://${LOOPBACK_HOST}:${serverPort}`;
    // Desktop pins the renderer to loopback on purpose; an ambient marker
    // must not make Vite drop those URLs.
    delete output.T3CODE_SINGLE_ORIGIN_DEV;
    delete output.T3CODE_MODE;
    delete output.T3CODE_NO_BROWSER;
    delete output.T3CODE_DEV_AUTH_TOKEN;
    // Electron keeps its profile and single-instance lock here, so two checkouts can run at once.
    output.T3CODE_DESKTOP_USER_DATA_DIR ??= path.join(homeDir, "electron");
  }

  // Vite reads this for its proxy target, and an agent shell can inherit it from another app.
  delete output.T3CODE_HOST;

  if (!isDesktopMode) {
    output.T3CODE_NO_BROWSER = browser === true ? "0" : "1";
  }

  if (autoBootstrapProjectFromCwd !== undefined) {
    output.T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD = autoBootstrapProjectFromCwd ? "1" : "0";
  } else {
    delete output.T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD;
  }

  if (logWebSocketEvents !== undefined) {
    output.T3CODE_LOG_WS_EVENTS = logWebSocketEvents ? "1" : "0";
  } else {
    delete output.T3CODE_LOG_WS_EVENTS;
  }

  if (mode === "dev") {
    output.T3CODE_MODE = "web";
    delete output.T3CODE_DESKTOP_WS_URL;
  }

  if (mode === "dev:server" || mode === "dev:web") {
    output.T3CODE_MODE = "web";
    delete output.T3CODE_DESKTOP_WS_URL;
  }

  if (isDesktopMode) {
    output.HOST = LOOPBACK_HOST;
    delete output.T3CODE_DESKTOP_WS_URL;
  }

  return output;
});

function portPairForOffset(offset: number): {
  readonly serverPort: number;
  readonly webPort: number;
} {
  return {
    serverPort: BASE_SERVER_PORT + offset,
    webPort: BASE_WEB_PORT + offset,
  };
}

export const checkPortAvailabilityOnHosts = Effect.fn("dev-runner.checkPortAvailabilityOnHosts")(
  function* <E, R>(
    port: number,
    hosts: ReadonlyArray<string>,
    canListenOnHost: (port: number, host: string) => Effect.Effect<boolean, E, R>,
  ): Effect.fn.Return<boolean, E, R> {
    for (const host of hosts) {
      if (!(yield* canListenOnHost(port, host))) {
        return false;
      }
    }

    return true;
  },
);

// Windows reserves port ranges (Hyper-V, WSL, Docker), so one port can be denied while binding
// still works.
const probePortSkippingReserved = (
  net: NetService.NetServiceShape,
  port: number,
  host: string,
): Effect.Effect<boolean, NetService.NetListenError> =>
  net.probeListenOnHost(port, host).pipe(
    Effect.catchTags({
      NetListenError: (error) =>
        error.code === "EACCES" || error.code === "EPERM"
          ? net.probeListenOnHost(0, host).pipe(
              Effect.as(false),
              Effect.mapError(() => error),
            )
          : Effect.fail(error),
    }),
  );

const defaultCheckPortAvailability: PortAvailabilityCheck<NetService.NetService> = Effect.fn(
  "devRunner.defaultCheckPortAvailability",
)(function* (port) {
  const net = yield* NetService.NetService;
  return yield* checkPortAvailabilityOnHosts(port, DEV_PORT_PROBE_HOSTS, (candidatePort, host) =>
    probePortSkippingReserved(net, candidatePort, host),
  );
});

interface FindFirstAvailableOffsetInput<R = NetService.NetService> {
  readonly startOffset: number;
  readonly requireServerPort: boolean;
  readonly requireWebPort: boolean;
  readonly checkPortAvailability?: PortAvailabilityCheck<R>;
}

export const findFirstAvailableOffset = Effect.fn("dev-runner.findFirstAvailableOffset")(function* <
  R = NetService.NetService,
>({
  startOffset,
  requireServerPort,
  requireWebPort,
  checkPortAvailability,
}: FindFirstAvailableOffsetInput<R>): Effect.fn.Return<
  number,
  DevRunnerPortExhaustedError | NetService.NetListenError,
  R
> {
  const checkPort = (checkPortAvailability ??
    defaultCheckPortAvailability) as PortAvailabilityCheck<R>;

  for (let candidate = startOffset; ; candidate += 1) {
    const { serverPort, webPort } = portPairForOffset(candidate);
    const serverPortOutOfRange = serverPort > MAX_PORT;
    const webPortOutOfRange = webPort > MAX_PORT;

    if (
      (requireServerPort && serverPortOutOfRange) ||
      (requireWebPort && webPortOutOfRange) ||
      (!requireServerPort && !requireWebPort && (serverPortOutOfRange || webPortOutOfRange))
    ) {
      break;
    }

    if (requireWebPort && !isBrowserAllowedPort(webPort)) {
      continue;
    }

    const checks: Array<Effect.Effect<boolean, NetService.NetListenError, R>> = [];
    if (requireServerPort) {
      checks.push(checkPort(serverPort, "server"));
    }
    if (requireWebPort) {
      checks.push(checkPort(webPort, "web"));
    }

    if (checks.length === 0) {
      return candidate;
    }

    const availability = yield* Effect.all(checks);
    if (availability.every(Boolean)) {
      return candidate;
    }
  }

  return yield* new DevRunnerPortExhaustedError({
    startOffset,
    requireServerPort,
    requireWebPort,
    baseServerPort: BASE_SERVER_PORT,
    baseWebPort: BASE_WEB_PORT,
    maximumPort: MAX_PORT,
  });
});

interface ResolveModePortOffsetsInput<R = NetService.NetService> {
  readonly mode: DevMode;
  readonly startOffset: number;
  readonly explicitServerPort: number | undefined;
  readonly hasExplicitDevUrl: boolean;
  readonly checkPortAvailability?: PortAvailabilityCheck<R>;
}

export const resolveModePortOffsets = Effect.fn("dev-runner.resolveModePortOffsets")(function* <
  R = NetService.NetService,
>({
  mode,
  startOffset,
  explicitServerPort,
  hasExplicitDevUrl,
  checkPortAvailability,
}: ResolveModePortOffsetsInput<R>): Effect.fn.Return<
  { readonly serverOffset: number; readonly webOffset: number },
  DevRunnerPortExhaustedError | NetService.NetListenError,
  R
> {
  const checkPort = (checkPortAvailability ??
    defaultCheckPortAvailability) as PortAvailabilityCheck<R>;

  if (mode === "dev:web") {
    if (hasExplicitDevUrl) {
      return { serverOffset: startOffset, webOffset: startOffset };
    }

    const webOffset = yield* findFirstAvailableOffset({
      startOffset,
      requireServerPort: false,
      requireWebPort: true,
      checkPortAvailability: checkPort,
    });
    return { serverOffset: startOffset, webOffset };
  }

  if (mode === "dev:server") {
    if (explicitServerPort !== undefined) {
      return { serverOffset: startOffset, webOffset: startOffset };
    }

    const serverOffset = yield* findFirstAvailableOffset({
      startOffset,
      requireServerPort: true,
      requireWebPort: false,
      checkPortAvailability: checkPort,
    });
    return { serverOffset, webOffset: serverOffset };
  }

  const sharedOffset = yield* findFirstAvailableOffset({
    startOffset,
    requireServerPort: explicitServerPort === undefined,
    requireWebPort: !hasExplicitDevUrl,
    // Both ports can still be free while probing, before the backend binds.
    checkPortAvailability: (port, role) =>
      role === "web" && port === explicitServerPort ? Effect.succeed(false) : checkPort(port, role),
  });

  return { serverOffset: sharedOffset, webOffset: sharedOffset };
});

/** Best effort: a failed first-start step warns, and dev still starts. */
const runRepoScript = Effect.fn("dev-runner.runRepoScript")(function* (
  script: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const repoRoot = path.dirname(import.meta.dirname);
  const exitCode = yield* ChildProcess.make(
    yield* HostProcess.ExecutablePath,
    [path.join(repoRoot, script), ...args],
    { cwd: repoRoot, stdin: "ignore", stdout: "inherit", stderr: "inherit", env, extendEnv: false },
  ).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
    Effect.orElseSucceed(() => -1),
  );
  if (exitCode !== 0) {
    yield* Effect.logWarning(`[dev-runner] ${script} failed; starting anyway.`);
  }
});

/**
 * The first start in a checkout builds the native resource monitor and warms the web
 * dependency cache. Each step checks for its own output, so later starts skip it.
 */
const prepareFirstStart = Effect.fn("dev-runner.prepareFirstStart")(function* (input: {
  readonly mode: DevMode;
  readonly env: NodeJS.ProcessEnv;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));

  const repoRoot = path.dirname(import.meta.dirname);
  // Dev backends load the monitor from its Cargo output, which a fresh
  // checkout or worktree does not have yet.
  if (input.mode !== "dev:web") {
    const crate = path.join(repoRoot, "native/resource-monitor");
    const binary =
      (yield* HostProcess.Platform) === "win32" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
    if (
      !(yield* exists(path.join(crate, "target/release", binary))) &&
      !(yield* exists(path.join(crate, "target/debug", binary)))
    ) {
      yield* Effect.logInfo("[dev-runner] building the resource monitor (first start only).");
      const exitCode = yield* ChildProcess.make(
        "cargo",
        ["build", "--locked", "--release", "--manifest-path", path.join(crate, "Cargo.toml")],
        {
          cwd: repoRoot,
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
          env: input.env,
          extendEnv: false,
        },
      ).pipe(
        Effect.flatMap((child) => child.exitCode),
        Effect.scoped,
        Effect.orElseSucceed(() => -1),
      );
      if (exitCode !== 0) {
        yield* Effect.logWarning(
          "[dev-runner] could not build the resource monitor; starting without process CPU and memory figures. Install Rust and run `vp run build:resource-monitor`.",
        );
      }
    }
  }

  if (
    input.mode !== "dev:server" &&
    !(yield* exists(path.join(repoRoot, "apps/web/node_modules/.vite/deps/_metadata.json")))
  ) {
    yield* runRepoScript("apps/web/scripts/warm-dep-cache.ts", [], input.env);
  }
});

interface DevRunnerCliInput {
  readonly mode: DevMode;
  readonly homeDir: string | undefined;
  readonly browser: boolean | undefined;
  readonly autoBootstrapProjectFromCwd: boolean | undefined;
  readonly logWebSocketEvents: boolean | undefined;
  readonly port: number | undefined;
  readonly devUrl: URL | undefined;
  readonly dryRun: boolean;
  readonly memoryLimitGb?: number | undefined;
  readonly runArgs: ReadonlyArray<string>;
}

export const runDevRunnerWithInput = Effect.fn("dev-runner.runDevRunnerWithInput")(function* (
  input: DevRunnerCliInput,
) {
  const { portOffset, devInstance } = yield* OffsetConfig.pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerConfigurationError({
          configKeys: ["T3CODE_PORT_OFFSET", "T3CODE_DEV_INSTANCE"],
          cause,
        }),
    ),
  );

  const worktreePath = yield* resolveGitWorktreePath(yield* HostProcess.WorkingDirectory);

  const { offset, source } = yield* resolveOffset({
    portOffset,
    devInstance,
    worktreePath,
  });

  const { serverOffset, webOffset } = yield* resolveModePortOffsets({
    mode: input.mode,
    startOffset: offset,
    explicitServerPort: input.port,
    hasExplicitDevUrl: input.devUrl !== undefined,
  });

  const hostEnvironment = yield* HostProcess.Environment;
  const homeDir = yield* resolveDevHome({
    homeDir: input.homeDir,
    ambientHome: hostEnvironment.T3CODE_HOME,
    worktreePath,
  });
  const env = yield* createDevRunnerEnv({
    mode: input.mode,
    baseEnv: hostEnvironment,
    serverOffset,
    webOffset,
    homeDir,
    browser: input.browser,
    autoBootstrapProjectFromCwd: input.autoBootstrapProjectFromCwd,
    logWebSocketEvents: input.logWebSocketEvents,
    port: input.port,
    devUrl: input.devUrl,
  });

  const selectionSuffix =
    serverOffset !== offset || webOffset !== offset
      ? ` selectedOffset(server=${serverOffset},web=${webOffset})`
      : "";

  yield* Effect.logInfo(
    `[dev-runner] mode=${input.mode} source=${source}${selectionSuffix} serverPort=${String(env.T3CODE_PORT)} webPort=${String(env.PORT)} homeDir=${homeDir}`,
  );

  if (input.dryRun) {
    return;
  }

  // Same state directory as the server's deriveServerPaths; `dev:web` has no server.
  if (input.mode !== "dev:web") {
    const path = yield* Path.Path;
    yield* acquireDevRunnerLock(
      path.join(homeDir, "userdata"),
      `pid ${String(process.pid)}, ${input.mode}, server port ${String(env.T3CODE_PORT)}, web port ${String(env.PORT)}`,
    );
  }

  yield* prepareFirstStart({ mode: input.mode, env });

  const args = [...MODE_ARGS[input.mode], ...input.runArgs];
  const spawnCommand = yield* resolveSpawnCommand("vp", args, { env });
  const processContext = {
    mode: input.mode,
    executable: "vp" as const,
    argumentCount: args.length,
    shell: spawnCommand.shell,
  } as const;
  const child = yield* ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
    extendEnv: false,
    shell: spawnCommand.shell,
    // Its own process group: teardown signals the whole group, because vp
    // does not pass SIGTERM on to Vite and the server. Windows tears down with
    // taskkill /T instead, and a detached shell there leaves vp to open a
    // visible console of its own.
    detached: (yield* HostProcess.Platform) !== "win32",
    forceKillAfter: "1500 millis",
  }).pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerProcessError({
          ...processContext,
          operation: "spawn",
          cause,
        }),
    ),
  );

  const memoryLimitBytes =
    input.memoryLimitGb === undefined
      ? defaultDevMemoryLimitBytes()
      : input.memoryLimitGb * 1024 ** 3;
  const exitCode = yield* child.exitCode.pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerProcessError({
          ...processContext,
          operation: "wait-for-exit",
          cause,
        }),
    ),
    Effect.raceFirst(enforceDevMemoryLimit(memoryLimitBytes)),
  );
  if (exitCode !== 0) {
    return yield* new DevRunnerProcessExitError({
      ...processContext,
      exitCode,
    });
  }
});

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const devRunnerCli = Command.make("dev-runner", {
  mode: Argument.Literals("mode", DEV_RUNNER_MODES).pipe(
    Argument.withDescription("Development mode to run."),
  ),
  homeDir: Flag.String("home-dir").pipe(
    Flag.withDescription(
      "Data folder for this run. Defaults to .cadsense-weaver inside this checkout, or T3CODE_HOME when it is set and is not an installed app's folder.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  browser: Flag.Boolean("browser").pipe(
    Flag.withDescription("Open a browser automatically (disabled by default for web dev)."),
    Flag.withDefault(false),
  ),
  autoBootstrapProjectFromCwd: Flag.Boolean("auto-bootstrap-project-from-cwd").pipe(
    Flag.withDescription(
      "Auto-bootstrap toggle (equivalent to T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD).",
    ),
    Flag.withFallbackConfig(optionalBooleanConfig("T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD")),
  ),
  logWebSocketEvents: Flag.Boolean("log-websocket-events").pipe(
    Flag.withDescription("WebSocket event logging toggle (equivalent to T3CODE_LOG_WS_EVENTS)."),
    Flag.withAlias("log-ws-events"),
    Flag.withFallbackConfig(optionalBooleanConfig("T3CODE_LOG_WS_EVENTS")),
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription(
      "Server port override (forwards to T3CODE_PORT). Ambient T3CODE_PORT is ignored: agent shells inherit it from the app that spawned them.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  devUrl: Flag.String("dev-url").pipe(
    Flag.withSchema(Schema.URLFromString),
    Flag.withDescription(
      "Explicit web dev URL override (forwards to VITE_DEV_SERVER_URL). Ambient VITE_DEV_SERVER_URL values are ignored so a parent dev app cannot redirect the child runner.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Resolve mode/ports/env and print, but do not spawn Vite+."),
    Flag.withDefault(false),
  ),
  memoryLimitGb: Flag.Int("memory-limit-gb").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription(
      "Stop the dev server when it and its child processes use more than this many GiB of RAM plus swap (equivalent to T3CODE_DEV_MEMORY_LIMIT_GB). Defaults to half of RAM, at most 16. 0 turns it off. Linux only.",
    ),
    Flag.withFallbackConfig(
      Config.schema(NonNegativeInt, "T3CODE_DEV_MEMORY_LIMIT_GB").pipe(
        Config.option,
        Config.map(Option.getOrUndefined),
      ),
    ),
  ),
  runArgs: Argument.String("run-arg").pipe(
    Argument.withDescription("Additional Vite+ run args (pass after `--`)."),
    Argument.variadic(),
  ),
}).pipe(
  Command.withDescription("Run monorepo development modes with deterministic port/env wiring."),
  Command.withHandler((input) => runDevRunnerWithInput(input)),
);

const cliRuntimeLayer = Layer.mergeAll(
  Logger.layer([Logger.consolePretty()]),
  NodeServices.layer,
  NetService.layer,
);

if (import.meta.main) {
  // runMain interrupts, and so stops the child processes, only on SIGINT/SIGTERM;
  // a closed terminal sends SIGHUP.
  process.on("SIGHUP", () => process.kill(process.pid, "SIGTERM"));
  Command.run(devRunnerCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
