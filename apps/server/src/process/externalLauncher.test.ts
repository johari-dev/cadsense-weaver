import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as ExternalLauncher from "./externalLauncher.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { WindowsVerbatimSpawn } from "./windowsVerbatimSpawn.ts";
import * as WindowsShellOpen from "./windowsShellOpen.ts";

// Windows drive letters break mocked POSIX PATH splitting; these tests also require /bin/sh stubs.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

interface MockSpawnResult {
  readonly spawnError?: PlatformError.PlatformError;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stall?: boolean;
}

function makeMockDetachedHandle(input: MockSpawnResult & { readonly onUnref?: () => void } = {}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input.stall
      ? Effect.never
      : Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: input.stall
      ? Effect.never
      : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0) }),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.sync(() => {
      input.onUnref?.();
      return Effect.void;
    }),
    stdin: Sink.drain,
    stdout:
      input.stdout === undefined
        ? Stream.empty
        : Stream.make(new TextEncoder().encode(input.stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const layerTest = (input: {
  readonly platform: NodeJS.Platform;
  readonly env?: Record<string, string>;
  readonly path?: Path.Path;
  readonly resolveExecutable?: (command: string) => string | undefined;
  readonly onSpawn?: (command: ChildProcess.StandardCommand) => void;
  readonly onUnref?: () => void;
  readonly spawnResult?: (command: ChildProcess.StandardCommand) => MockSpawnResult | undefined;
  readonly existingPaths?: ReadonlyArray<string>;
  readonly revealInDesktopApp?: (path: string) => boolean;
  readonly openFolder?: (path: string) => WindowsShellOpen.WindowsFolderOpenResult;
  readonly nativeProbes?: ExternalLauncher.WindowsNativeProbesService | null;
}) => {
  const layerSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        assert.equal(ChildProcess.isStandardCommand(command), true);
        if (!ChildProcess.isStandardCommand(command)) {
          throw new Error("Expected a standard command");
        }
        input.onSpawn?.(command);
        const result = input.spawnResult?.(command);
        if (result?.spawnError) return yield* result.spawnError;
        return makeMockDetachedHandle({
          ...(input.onUnref === undefined ? {} : { onUnref: input.onUnref }),
          ...result,
        });
      }),
    ),
  );

  return Layer.mergeAll(
    ExternalLauncher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerSpawner,
          input.path ? Layer.succeed(Path.Path, input.path) : Layer.empty,
          input.revealInDesktopApp
            ? DesktopTelemetryReceiver.layerTest({
                revealItemInFolder: (path) => Effect.sync(() => input.revealInDesktopApp!(path)),
              })
            : Layer.empty,
          input.openFolder
            ? Layer.succeed(WindowsShellOpen.Opener, async (path) => input.openFolder!(path))
            : Layer.empty,
          Layer.succeed(ExternalLauncher.WindowsNativeProbes, input.nativeProbes ?? null),
          // Reveal fixtures name paths that do not exist on the test host.
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (fileSystem) => ({
              ...fileSystem,
              exists: (path: string) =>
                input.existingPaths?.includes(path)
                  ? Effect.succeed(true)
                  : fileSystem.exists(path),
            })),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
    Layer.succeed(HostProcess.Platform, input.platform),
    Layer.succeed(
      SpawnExecutableResolution,
      (command) => input.resolveExecutable?.(command) ?? command,
    ),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
  );
};

it.effect.each([
  { lookup: "SYSTEMROOT", env: { SYSTEMROOT: "D:\\Windows", windir: "E:\\Windows" }, drive: "D" },
])("opens the WSL browser via $lookup with the requested URL", ({ lookup, env, drive }) =>
  Effect.gen(function* () {
    const defaultPowerShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const mountedPowerShell =
      "/custom-mount/d/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const executable = lookup === "PATH" ? "powershell.exe" : mountedPowerShell;
    const missing = PlatformError.systemError({
      _tag: "NotFound",
      module: "ChildProcess",
      method: "spawn",
    });
    const target = "http://localhost:3773";
    const spawned: ChildProcess.StandardCommand[] = [];
    yield* ExternalLauncher.ExternalLauncher.use((launcher) => launcher.launchBrowser(target)).pipe(
      Effect.provide(
        layerTest({
          platform: "linux",
          env: { ...env, WSL_DISTRO_NAME: "Ubuntu" },
          onSpawn: (command) => spawned.push(command),
          spawnResult: (command) => {
            if (command.command === defaultPowerShell) return { spawnError: missing };
            if (command.command !== "wslpath") return undefined;
            return lookup === "PATH"
              ? { spawnError: missing }
              : { stdout: `${mountedPowerShell}\n` };
          },
        }),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepEqual(
      spawned.map((command) => command.command),
      [defaultPowerShell, "wslpath", executable],
    );
    assert.deepEqual(spawned[1]?.args, [
      "-u",
      `${drive}:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ]);
    const encoded = String(spawned[2]?.args.at(-1));
    assert.include(Buffer.from(encoded, "base64").toString("utf16le"), `Start '${target}'`);
  }),
);

// macOS command lookup cannot search a Windows drive-letter PATH.
it.effect.skipIf(windowsHost)("opens home-relative targets using the server home directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-open-" });
    yield* fs.writeFileString(path.join(bin, "open"), "#!/bin/sh\n");
    yield* fs.chmod(path.join(bin, "open"), 0o755);
    const spawned: ChildProcess.StandardCommand[] = [];
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      for (const cwd of ["~/Applications/My App.app", "/Applications/My App.app", "/tmp/a:12"]) {
        yield* launcher.launchEditor({ editor: "file-manager", cwd, position: { line: 5 } });
      }
    }).pipe(
      Effect.provide(
        layerTest({
          platform: "darwin",
          env: { PATH: bin },
          onSpawn: (command) => spawned.push(command),
        }),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/Users/server"),
    );
    assert.deepEqual(
      spawned.map((command) => command.args),
      [["/Users/server/Applications/My App.app"], ["/Applications/My App.app"], ["/tmp/a:12"]],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "opens the file named before a diagnostic suffix unless the literal name exists",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-open-" });
      yield* fs.writeFileString(path.join(bin, "open"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(bin, "open"), 0o755);
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-repo-" });
      yield* fs.writeFileString(path.join(repo, "main.js"), "");
      yield* fs.makeDirectory(path.join(repo, "build"));
      yield* fs.makeDirectory(path.join(repo, "build:2026"));
      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        for (const name of ["main.js:23", "build:2026"]) {
          yield* launcher.launchEditor({ editor: "file-manager", cwd: path.join(repo, name) });
        }
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "darwin",
            env: { PATH: bin },
            onSpawn: (command) => spawned.push(command),
          }),
        ),
      );
      assert.deepEqual(
        spawned.map((command) => command.args),
        [[path.join(repo, "main.js")], [path.join(repo, "build:2026")]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "launched browsers and file managers do not inherit ELECTRON_RUN_AS_NODE",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["xdg-open", "xdg-mime"]) {
        yield* fileSystem.writeFileString(path.join(binDir, name), "#!/bin/sh\n");
        yield* fileSystem.chmod(path.join(binDir, name), 0o755);
      }

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchBrowser("https://example.com");
        yield* launcher.launchEditor({ editor: "file-manager", cwd: "/workspace" });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: { PATH: binDir, DISPLAY: ":0" },
            onSpawn: (command) => {
              if (command.command !== "xdg-mime") spawned.push(command);
            },
            spawnResult: (command) =>
              command.command === "xdg-mime" ? { stdout: "files.desktop\n" } : undefined,
          }),
        ),
        Effect.provideService(HostProcess.Environment, {
          PATH: binDir,
          DISPLAY: ":0",
          ELECTRON_RUN_AS_NODE: "1",
        }),
      );

      assert.deepEqual(
        spawned.map((command) => ({
          command: command.command,
          env: command.options.env,
          extendEnv: command.options.extendEnv,
        })),
        ["xdg-open", "xdg-open"].map((command) => ({
          command,
          env: { PATH: binDir, DISPLAY: ":0" },
          extendEnv: false,
        })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// zsh rewrites argv[0] from an inherited ARGV0, which breaks argv[0]-dispatched tools like mise.
it.effect.skipIf(windowsHost)(
  "launched browsers and file managers do not inherit the AppImage runtime env",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["xdg-open", "xdg-mime"]) {
        yield* fileSystem.writeFileString(path.join(binDir, name), "#!/bin/sh\n");
        yield* fileSystem.chmod(path.join(binDir, name), 0o755);
      }
      const appDir = "/tmp/.mount_T3-CodeAbc";

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchBrowser("https://example.com");
        yield* launcher.launchEditor({ editor: "file-manager", cwd: "/workspace" });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: { PATH: binDir, DISPLAY: ":0" },
            onSpawn: (command) => {
              if (command.command !== "xdg-mime") spawned.push(command);
            },
            spawnResult: (command) =>
              command.command === "xdg-mime" ? { stdout: "files.desktop\n" } : undefined,
          }),
        ),
        Effect.provideService(HostProcess.Environment, {
          PATH: `${appDir}/usr/bin:${binDir}`,
          DISPLAY: ":0",
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user",
        }),
      );

      assert.deepEqual(
        spawned.map((command) => ({
          command: command.command,
          // The spawner leaves keys set to undefined out of the child's environment.
          env: Object.fromEntries(
            Object.entries(command.options.env ?? {}).filter(([, value]) => value !== undefined),
          ),
        })),
        ["xdg-open", "xdg-open"].map((command) => ({
          command,
          env: { PATH: binDir, DISPLAY: ":0" },
        })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// xdg-mime falls back to `xprop -root` on desktops it does not recognize, which makes a
// compositor with on-demand Xwayland start an X server whenever a client connects.
it.effect.skipIf(windowsHost)(
  "the Linux file-manager probe gives xdg-mime no X display to connect to",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["xdg-open", "xdg-mime"]) {
        const filePath = path.join(binDir, name);
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
        yield* fileSystem.chmod(filePath, 0o755);
      }
      const env = { PATH: binDir, DISPLAY: ":0", XDG_CURRENT_DESKTOP: "umbriel" };

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.resolveAvailableEditors();
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env,
            onSpawn: (command) => spawned.push(command),
            spawnResult: (command) =>
              command.command === "xdg-mime"
                ? { stdout: "org.gnome.Nautilus.desktop\n" }
                : undefined,
          }),
        ),
        Effect.provideService(HostProcess.Environment, env),
      );

      for (const command of spawned.filter(({ command }) => command === "xdg-mime")) {
        const inheritsHostEnv = command.options.extendEnv !== false;
        const display = inheritsHostEnv ? env.DISPLAY : command.options.env?.DISPLAY;
        assert.isUndefined(display, "xdg-mime would reach the X server through DISPLAY");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const wslpathSpawner = (out: string | undefined) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) {
          throw new Error("Expected a standard command");
        }
        assert.equal(command.command, "wslpath");
        return makeMockDetachedHandle(
          out === undefined ? { exitCode: 1 } : { exitCode: 0, stdout: `${out}\n` },
        );
      }),
    ),
  );

it.effect.each([
  // wslpath is mount-aware: a drive remapped in /etc/wsl.conf keeps its real letter.
  { target: "/mnt/d/project", wslpath: "E:\\project", expected: "E:\\project" },
])("resolveWslFileManagerPath resolves $target to $expected", ({ target, wslpath, expected }) =>
  Effect.gen(function* () {
    const result = yield* ExternalLauncher.resolveWslFileManagerPath(target, "Ubuntu-24.04");
    assert.equal(result, expected);
  }).pipe(Effect.provide(wslpathSpawner(wslpath))),
);

it.live.skipIf(!windowsHost)("opens Windows folders through the default shell handler", () =>
  Effect.gen(function* () {
    let spawned: ChildProcess.StandardCommand | undefined;
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* launcher.launchEditor({
        editor: "file-manager",
        cwd: "C:/workspace [draft]/author's ‘left’ ‚low‛ $media/’; Write-Output injected; #",
      });
    }).pipe(
      Effect.provide(
        layerTest({
          platform: "win32",
          env: { PATH: "C:\\Windows", PATHEXT: ".EXE" },
          onSpawn: (command) => {
            spawned = command;
          },
        }),
      ),
    );
    assert.ok(spawned);
    assert.equal(spawned.options.detached, false);
    const source = Buffer.from(String(spawned.args.at(-1) ?? ""), "base64").toString("utf16le");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(
      ChildProcess.make(spawned.command, [
        ...spawned.args.slice(0, -1),
        Buffer.from(
          `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); function Invoke-Item { param($LiteralPath) Write-Output $LiteralPath }; ${source}`,
          "utf16le",
        ).toString("base64"),
      ]),
    );
    assert.equal(
      output.trim(),
      "C:\\workspace [draft]\\author's ‘left’ ‚low‛ $media\\’; Write-Output injected; #",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "reveals a WSL file in Windows File Explorer through its UNC path",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["explorer.exe", "powershell.exe", "xdg-open"]) {
        const filePath = path.join(binDir, name);
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
        yield* fileSystem.chmod(filePath, 0o755);
      }

      const target = "/home/t3/workspace [draft]/author's ‘$media/clip|draft.mp4";
      let spawned: ChildProcess.StandardCommand | undefined;
      const result = yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        const kind = yield* launcher.resolveFileManagerRevealKind();
        const editors = yield* launcher.resolveAvailableEditors();
        yield* launcher.launchEditor({ editor: "file-manager", cwd: target, reveal: true });
        return { kind, editors };
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: {
              PATH: binDir,
              WSL_DISTRO_NAME: "Ubuntu-24.04",
              WSL_INTEROP: "/run/WSL/1_interop",
            },
            existingPaths: [target],
            onSpawn: (command) => {
              spawned = command;
            },
          }),
        ),
      );

      assert.equal(result.kind, "file-explorer");
      assert.equal(result.editors.includes("file-manager"), true);
      assert.ok(spawned);
      assert.equal(spawned.command, "powershell.exe");
      assert.equal(spawned.options.detached, true);
      const encodedCommand = String(spawned.args[spawned.args.length - 1] ?? "");
      const decodedCommand = Buffer.from(encodedCommand, "base64").toString("utf16le");
      assert.include(decodedCommand, "'Directory', 'Folder'");
      assert.include(
        decodedCommand,
        "Invoke-Item -LiteralPath '\\\\wsl.localhost\\Ubuntu-24.04\\home\\t3\\workspace [draft]\\author''s ‘‘$media'",
      );
      assert.include(
        decodedCommand,
        "'\\\\wsl.localhost\\Ubuntu-24.04\\home\\t3\\workspace [draft]\\author''s ‘‘$media\\clip|draft.mp4'",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "reveals a file written as a Windows drive path from a WSL server",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["explorer.exe", "powershell.exe", "wslpath"]) {
        const filePath = path.join(binDir, name);
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
        yield* fileSystem.chmod(filePath, 0o755);
      }

      const spawned: Array<ChildProcess.StandardCommand> = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchEditor({
          editor: "file-manager",
          cwd: "F:\\work\\report.xlsx",
          reveal: true,
        });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: {
              PATH: binDir,
              WSL_DISTRO_NAME: "Ubuntu-24.04",
              WSL_INTEROP: "/run/WSL/1_interop",
            },
            existingPaths: ["/mnt/f/work/report.xlsx"],
            onSpawn: (command) => {
              spawned.push(command);
            },
            spawnResult: (command) => {
              if (command.command !== "wslpath") return undefined;
              const [flag, target] = command.args;
              if (flag === "-u" && target === "F:\\work\\report.xlsx") {
                return { stdout: "/mnt/f/work/report.xlsx\n" };
              }
              if (flag === "-w" && target === "/mnt/f/work/report.xlsx") {
                return { stdout: "F:\\work\\report.xlsx\n" };
              }
              if (flag === "-w" && target === "/mnt/f/work") return { stdout: "F:\\work\n" };
              return { exitCode: 1 };
            },
          }),
        ),
      );

      const reveal = spawned.find((command) => command.command === "powershell.exe");
      assert.ok(reveal);
      const decodedCommand = Buffer.from(String(reveal.args.at(-1) ?? ""), "base64").toString(
        "utf16le",
      );
      assert.include(decodedCommand, "('/select,\"' + 'F:\\work\\report.xlsx' + '\"')");
      assert.include(decodedCommand, "Invoke-Item -LiteralPath 'F:\\work'");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const STOCK_FOLDER_VERB =
  "\r\nHKEY_CLASSES_ROOT\\Directory\\shell\r\n    (Default)    REG_SZ    none\r\n\r\n";
// reg.exe's answer for Folder\shell on stock Windows, which has no default verb.
const STOCK_FOLDER_UNSET =
  "\r\nHKEY_CLASSES_ROOT\\Folder\\shell\r\n    (Default)    REG_SZ    (value not set)\r\n\r\n";
const stockShellVerb = (command: ChildProcess.StandardCommand) => ({
  stdout: command.args[1] === "HKCR\\Folder\\shell" ? STOCK_FOLDER_UNSET : STOCK_FOLDER_VERB,
});

const REPLACED_FOLDER_VERB = { stdout: "    (Default)    REG_SZ    open\r\n" };

it.effect.each([
  { name: "selects the file with Explorer on stock Windows", reveal: "explorer" },
  {
    name: "selects the file through the desktop app that hosts the server",
    reveal: "desktop-select",
    desktopHosted: true,
  },
  {
    name: "opens the parent through the shell-open worker for a replacement file manager",
    registry: REPLACED_FOLDER_VERB,
    opener: "opened",
    reveal: "folder",
    lookups: 9,
  },
  {
    name: "opens the parent through the shell-open worker for a replacement under Folder only",
    registry: { stdout: "    (Default)    REG_SZ    openindopus\r\n" },
    only: "Folder",
    opener: "opened",
    reveal: "folder",
    lookups: 5,
  },
  {
    name: "falls back to the PowerShell reveal when the shell-open worker fails",
    registry: REPLACED_FOLDER_VERB,
    opener: "failed",
    reveal: "powershell",
    lookups: 9,
  },
  {
    name: "starts no PowerShell reveal after the shell-open worker times out",
    registry: REPLACED_FOLDER_VERB,
    opener: "timed-out",
    reveal: "folder",
    lookups: 9,
  },
  {
    name: "selects the file with Explorer when the default verb runs Explorer",
    registry: REPLACED_FOLDER_VERB,
    handler: {
      stdout: "    (Default)    REG_EXPAND_SZ    %SystemRoot%\\Explorer.exe /idlist,%I,%L\r\n",
    },
    reveal: "explorer",
    lookups: 9,
  },
  {
    name: "keeps the PowerShell reveal when the registry lookup fails",
    registry: { exitCode: 1 },
    reveal: "powershell",
    desktopHosted: true,
  },
  {
    name: "fails instead of starting an invisible Explorer from session 0",
    session: 0,
    reveal: "no-desktop",
  },
] as const satisfies ReadonlyArray<{
  readonly name: string;
  readonly registry?: MockSpawnResult;
  readonly handler?: MockSpawnResult;
  readonly only?: string;
  readonly opener?: WindowsShellOpen.WindowsFolderOpenResult;
  readonly reveal: "explorer" | "desktop-select" | "folder" | "powershell" | "no-desktop";
  readonly session?: number;
  readonly desktopHosted?: boolean;
  readonly lookups?: number;
}>)("$name", (testCase) =>
  Effect.gen(function* () {
    const registry: MockSpawnResult | undefined =
      "registry" in testCase ? testCase.registry : undefined;
    const handler: MockSpawnResult | undefined =
      "handler" in testCase ? testCase.handler : undefined;
    const only: string | undefined = "only" in testCase ? testCase.only : undefined;
    const desktopHosted = "desktopHosted" in testCase && testCase.desktopHosted;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
    yield* fileSystem.writeFileString(path.join(binDir, "explorer.EXE"), "");
    const spawned: ChildProcess.StandardCommand[] = [];
    const verbatim: Array<readonly [string, ReadonlyArray<string>]> = [];
    const desktopReveals: string[] = [];
    const folderOpens: string[] = [];
    const exit = yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      return yield* launcher
        .launchEditor({
          editor: "file-manager",
          cwd: "C:/Users/t3/my project/a,b.ts",
          reveal: true,
        })
        .pipe(Effect.exit);
    }).pipe(
      Effect.provideService(WindowsVerbatimSpawn, (command, args) =>
        Effect.sync(() => verbatim.push([command, args])),
      ),
      Effect.provide(
        layerTest({
          platform: "win32",
          env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD", SYSTEMROOT: "C:\\Windows" },
          existingPaths: ["C:/Users/t3/my project/a,b.ts"],
          onSpawn: (command) => spawned.push(command),
          revealInDesktopApp: (path) => {
            desktopReveals.push(path);
            return desktopHosted;
          },
          openFolder: (path) => {
            folderOpens.push(path);
            return "opener" in testCase ? testCase.opener : "failed";
          },
          spawnResult: (command) => {
            if (command.command === "C:\\Windows\\System32\\tasklist.exe") {
              const session = "session" in testCase ? testCase.session : 1;
              return { stdout: `"node.exe","4724","Services","${session}","60,464 K"\r\n` };
            }
            if (!command.command.endsWith("reg.exe")) return undefined;
            const key = String(command.args[1]);
            if (key.endsWith("\\command")) return handler ?? registry;
            return registry !== undefined && (only === undefined || key === `HKCR\\${only}\\shell`)
              ? registry
              : stockShellVerb(command);
          },
        }),
      ),
    );

    assert.deepEqual(
      spawned.map((command) => command.command),
      [
        "C:\\Windows\\System32\\tasklist.exe",
        ...Array(
          testCase.reveal === "no-desktop" ? 0 : "lookups" in testCase ? testCase.lookups : 3,
        ).fill("C:\\Windows\\System32\\reg.exe"),
      ],
    );
    assert.deepEqual(
      desktopReveals,
      testCase.reveal === "explorer" || testCase.reveal === "desktop-select"
        ? ["C:\\Users\\t3\\my project\\a,b.ts"]
        : [],
    );
    assert.deepEqual(
      verbatim,
      testCase.reveal === "explorer"
        ? [["C:\\Windows\\explorer.exe", ['/select,"C:\\Users\\t3\\my project\\a,b.ts"']]]
        : [],
    );
    assert.deepEqual(folderOpens, "opener" in testCase ? ["C:\\Users\\t3\\my project"] : []);
    if (testCase.reveal === "no-desktop") {
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.instanceOf(
          Cause.squash(exit.cause),
          ExternalLauncher.ExternalLauncherNoDesktopSessionError,
        );
      }
    } else if (testCase.reveal !== "powershell") {
      assert.isTrue(Exit.isSuccess(exit));
    } else {
      // The PowerShell launch is reached; this host has no powershell.exe to run it.
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, ExternalLauncher.ExternalLauncherCommandNotFoundError);
        assert.equal(
          (error as ExternalLauncher.ExternalLauncherCommandNotFoundError).command,
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        );
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const fakeKoffiNativeProbes = (input: {
  readonly sessionId?: number;
  readonly sessionOk?: number;
  readonly registry: Readonly<Record<string, { readonly status: number; readonly value?: string }>>;
}) =>
  ExternalLauncher.makeWindowsNativeProbes(
    () =>
      ({
        out: (type: unknown) => type,
        pointer: (type: unknown) => type,
        load: (library: string | null) => {
          if (library === "kernel32.dll") {
            return {
              func: (_cc: string, name: string) => {
                assert.equal(name, "ProcessIdToSessionId");
                return (_pid: number, sessionOut: [number]) => {
                  const ok = input.sessionOk ?? 1;
                  if (ok !== 0) sessionOut[0] = input.sessionId ?? 1;
                  return ok;
                };
              },
            };
          }
          if (library === "advapi32.dll") {
            return {
              func: (_cc: string, name: string) => {
                assert.equal(name, "RegGetValueW");
                return Object.assign(() => 0, {
                  async: (
                    _root: number,
                    subKey: string,
                    valueName: string | null,
                    _flags: number,
                    _typeOut: null,
                    data: Buffer,
                    bytes: Buffer,
                    callback: (error: Error | null, status: number) => void,
                  ) => {
                    const entry = input.registry[`${subKey}|${valueName ?? ""}`] ?? { status: 2 };
                    if (entry.status === 0 && entry.value !== undefined) {
                      const encoded = Buffer.from(`${entry.value}\0`, "utf16le");
                      const capacity = bytes.readUInt32LE(0);
                      bytes.writeUInt32LE(encoded.length, 0);
                      if (encoded.length > capacity) {
                        callback(null, 234);
                        return;
                      }
                      encoded.copy(data);
                    }
                    callback(null, entry.status);
                  },
                });
              },
            };
          }
          throw new Error(`Unexpected library: ${String(library)}`);
        },
      }) as unknown as ReturnType<Parameters<typeof ExternalLauncher.makeWindowsNativeProbes>[0]>,
  );

it.effect(
  "probes Windows session and HKCR folder handlers via koffi without spawning tasklist.exe or reg.exe",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-ffi-" });
      yield* fileSystem.writeFileString(path.join(binDir, "explorer.EXE"), "");

      const runReveal = (
        nativeProbes: ExternalLauncher.WindowsNativeProbesService,
        options: {
          readonly opener?: WindowsShellOpen.WindowsFolderOpenResult;
          readonly spawnResult?: (
            command: ChildProcess.StandardCommand,
          ) => MockSpawnResult | undefined;
        } = {},
      ) =>
        Effect.gen(function* () {
          const spawned: ChildProcess.StandardCommand[] = [];
          const verbatim: Array<readonly [string, ReadonlyArray<string>]> = [];
          const folderOpens: string[] = [];
          const exit = yield* Effect.gen(function* () {
            const launcher = yield* ExternalLauncher.ExternalLauncher;
            return yield* launcher
              .launchEditor({
                editor: "file-manager",
                cwd: "C:/Users/t3/my project/a,b.ts",
                reveal: true,
              })
              .pipe(Effect.exit);
          }).pipe(
            Effect.provideService(WindowsVerbatimSpawn, (command, args) =>
              Effect.sync(() => verbatim.push([command, args])),
            ),
            Effect.provide(
              layerTest({
                platform: "win32",
                env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD", SYSTEMROOT: "C:\\Windows" },
                existingPaths: ["C:/Users/t3/my project/a,b.ts"],
                nativeProbes,
                onSpawn: (command) => spawned.push(command),
                ...(options.spawnResult ? { spawnResult: options.spawnResult } : {}),
                openFolder: (folderPath) => {
                  folderOpens.push(folderPath);
                  return options.opener ?? "opened";
                },
              }),
            ),
          );
          return { exit, spawned, verbatim, folderOpens };
        });

      // Stock Windows: Directory/Drive = "none", Folder = ERROR_FILE_NOT_FOUND, interactive session.
      const stock = yield* runReveal(
        fakeKoffiNativeProbes({
          sessionId: 1,
          registry: {
            "Directory\\shell|": { status: 0, value: "none" },
            "Drive\\shell|": { status: 0, value: "none" },
            "Folder\\shell|": { status: 2 },
          },
        }),
      );
      assert.isTrue(Exit.isSuccess(stock.exit));
      assert.deepEqual(stock.spawned, []);
      assert.deepEqual(stock.verbatim, [
        ["C:\\Windows\\explorer.exe", ['/select,"C:\\Users\\t3\\my project\\a,b.ts"']],
      ]);

      // Session 0 fails immediately with ExternalLauncherNoDesktopSessionError and zero spawns.
      const session0 = yield* runReveal(fakeKoffiNativeProbes({ sessionId: 0, registry: {} }));
      assert.isTrue(Exit.isFailure(session0.exit));
      if (Exit.isFailure(session0.exit)) {
        assert.instanceOf(
          Cause.squash(session0.exit.cause),
          ExternalLauncher.ExternalLauncherNoDesktopSessionError,
        );
      }
      assert.deepEqual(session0.spawned, []);

      // Replacement file manager with a long command (>4096 bytes exercises ERROR_MORE_DATA retry).
      const longHandler = `"C:\\Tools\\${"a".repeat(2500)}\\files.exe" "%1"`;
      const replaced = yield* runReveal(
        fakeKoffiNativeProbes({
          sessionId: 1,
          registry: {
            "Directory\\shell|": { status: 0, value: "none" },
            "Drive\\shell|": { status: 0, value: "none" },
            "Folder\\shell|": { status: 0, value: "openindopus" },
            "Folder\\shell\\openindopus\\command|": { status: 0, value: longHandler },
          },
        }),
      );
      assert.isTrue(Exit.isSuccess(replaced.exit));
      assert.deepEqual(replaced.spawned, []);
      assert.deepEqual(replaced.folderOpens, ["C:\\Users\\t3\\my project"]);

      // Runtime koffi load failure falls back cleanly to tasklist.exe and reg.exe.
      const brokenKoffi = ExternalLauncher.makeWindowsNativeProbes(() => {
        throw new Error("koffi missing");
      });
      const fallback = yield* runReveal(brokenKoffi, {
        spawnResult: (command) => {
          if (command.command === "C:\\Windows\\System32\\tasklist.exe") {
            return { stdout: `"node.exe","4724","Console","1","60,464 K"\r\n` };
          }
          if (command.command.endsWith("reg.exe")) {
            return stockShellVerb(command);
          }
          return undefined;
        },
      });
      assert.isTrue(Exit.isSuccess(fallback.exit));
      assert.deepEqual(
        fallback.spawned.map((command) => command.command),
        [
          "C:\\Windows\\System32\\tasklist.exe",
          "C:\\Windows\\System32\\reg.exe",
          "C:\\Windows\\System32\\reg.exe",
          "C:\\Windows\\System32\\reg.exe",
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

for (const wsl of [false, true]) {
  it.effect.skipIf(windowsHost)(
    "selects a file over D-Bus on " + (wsl ? "WSLg without interop PowerShell" : "Linux"),
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
        for (const name of ["xdg-open", "xdg-mime", "gdbus", ...(wsl ? ["explorer.exe"] : [])]) {
          const filePath = path.join(binDir, name);
          yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
          yield* fileSystem.chmod(filePath, 0o755);
        }
        const target = "/workspace/media/a 'quoted' \"clip\" #100% ? é\\name.mp4";
        const spawnedCommands: ChildProcess.StandardCommand[] = [];
        yield* Effect.gen(function* () {
          const launcher = yield* ExternalLauncher.ExternalLauncher;
          yield* launcher.launchEditor({ editor: "file-manager", cwd: target, reveal: true });
        }).pipe(
          Effect.provide(
            layerTest({
              platform: "linux",
              env: {
                PATH: binDir,
                WAYLAND_DISPLAY: "wayland-1",
                ...(wsl
                  ? { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/1_interop" }
                  : {}),
              },
              existingPaths: [target],
              onSpawn: (command) => spawnedCommands.push(command),
              spawnResult: (command) =>
                command.command === "xdg-mime"
                  ? { stdout: "com.thisisgm.flea.desktop\n" }
                  : undefined,
            }),
          ),
        );

        const reveal = spawnedCommands.find((command) => command.command === "gdbus");
        assert.ok(reveal);
        assert.deepEqual(reveal.args, [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.FileManager1",
          "--object-path",
          "/org/freedesktop/FileManager1",
          "--method",
          "org.freedesktop.FileManager1.ShowItems",
          "[\"file:///workspace/media/a%20'quoted'%20%22clip%22%20%23100%25%20%3F%20%C3%A9%5Cname.mp4\"]",
          "",
        ]);
        assert.deepEqual(
          spawnedCommands.filter((command) => command.command !== "xdg-mime"),
          [reveal],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.effect(
  "memoizes editor discovery and refreshes in the background after the cache window",
  () => {
    let statCalls = 0;
    const rescanned = Deferred.makeUnsafe<void>();
    let initialScanDone = false;
    const fileInfo = { type: "File" } as FileSystem.File.Info;
    const layerLauncher = ExternalLauncher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            stat: () =>
              Effect.sync(() => {
                statCalls += 1;
                return fileInfo;
              }).pipe(
                Effect.tap(() =>
                  initialScanDone ? Deferred.succeed(rescanned, undefined) : Effect.void,
                ),
              ),
          }),
          Path.layer,
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.sync(() => makeMockDetachedHandle())),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;

      const first = yield* launcher.resolveAvailableEditors();
      assert.equal(first.includes("file-manager"), true);
      const statCallsAfterFirstScan = statCalls;
      initialScanDone = true;
      assert.isAbove(statCallsAfterFirstScan, 0);

      // Past the shared command-resolution cache TTL (30s) but within the
      // discovery cache window: the memoized set is reused without any scan.
      yield* TestClock.adjust("31 seconds");
      const second = yield* launcher.resolveAvailableEditors();
      assert.deepEqual([...second], [...first]);
      assert.equal(statCalls, statCallsAfterFirstScan);

      // Past the discovery cache window the next call still answers from the
      // memoized set and rescans in the background.
      yield* TestClock.adjust("30 seconds");
      const third = yield* launcher.resolveAvailableEditors();
      assert.deepEqual([...third], [...first]);
      yield* Deferred.await(rescanned);
      assert.isAbove(statCalls, statCallsAfterFirstScan);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerLauncher,
          Layer.succeed(HostProcess.Platform, "win32"),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                PATH: "C:\\t3-editor-discovery-cache-test",
                PATHEXT: ".COM;.EXE;.BAT;.CMD",
              },
            }),
          ),
          TestClock.layer(),
        ),
      ),
    );
  },
);
