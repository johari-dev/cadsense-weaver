/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- drives a separate process, outside any Effect
/** The built desktop app with its own server, on a throwaway home. Its pages reach only the local Onshape. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CommandId, type DesktopBridge, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { chromium, type Page } from "playwright-core";

// @ts-expect-error -- a build script without types
import { ensureElectronRuntime } from "../../../apps/desktop/scripts/ensure-electron-runtime.mjs";

import { environmentId, rpcClient, runPromise } from "../app.ts";

/** The checkout whose built app runs. `prove-scenario.ts` names it for its web scenarios in the same way. */
const DESKTOP = NodePath.resolve(
  import.meta.dirname,
  process.env.T3_SCENARIO_APP_DIR ?? "../../..",
  "apps/desktop",
);

// Node runs no exit handlers when one of these ends it, and the handlers below are the only cleanup.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  // Every time, or a second Ctrl-C would cut the cleanup short.
  process.on(signal, () => process.exit(1));
}

/** A folder that is gone once this script ends. */
export const makeTemporaryFolder = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cad-panel-"));
  process.once("exit", () =>
    NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }),
  );
  return folder;
};

/** Fills a home the first start finds: one project, a scripted agent, and no provider that costs money. */
export const prepareHome = (folder: string) => {
  const [home, data] = [NodePath.join(folder, "home"), NodePath.join(folder, "data")];
  const project = NodePath.join(folder, "Bracket project");
  for (const path of [home, NodePath.join(data, "userdata"), project]) {
    NodeFS.mkdirSync(path, { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(project, "README.md"), "# Bracket\n");
  const agent = writeFakeCli({
    directory: NodePath.join(folder, "bin"),
    name: "scripted-codex",
    source: NodeFS.readFileSync(NodePath.join(import.meta.dirname, "agent.mjs"), "utf8"),
  });
  const providerInstances = Object.fromEntries(
    ["claudeAgent", "cursor", "opencode", "antigravity"].map((driver) => [
      driver,
      { driver, enabled: false },
    ]),
  );
  NodeFS.writeFileSync(
    NodePath.join(data, "userdata/settings.json"),
    JSON.stringify({
      // The server would otherwise ask the network about new models and agent versions.
      enableProviderUpdateChecks: false,
      defaultModelSelection: { instanceId: "codex", model: "scripted" },
      providerInstances: {
        ...providerInstances,
        codex: {
          driver: "codex",
          enabled: true,
          config: {
            setupMode: "existing",
            binaryPath: agent,
            homePath: NodePath.join(home, "codex"),
          },
        },
      },
    }),
  );
  return { home, data, project };
};
export type Home = ReturnType<typeof prepareHome>;

const listProcesses = () =>
  NodeChildProcess.execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
/** The server runs in a process group of its own, so it is found as the app's descendant. */
const processTree = (root: number) => {
  let listed: string;
  try {
    listed = listProcesses();
  } catch {
    // A second Ctrl-C ends `ps` too.
    listed = listProcesses();
  }
  const all = listed
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  const tree = [root];
  for (const pid of tree)
    tree.push(...all.flatMap(([child, parent]) => (parent === pid ? [child] : [])));
  return tree;
};

/** Chromium prints the address when it listens. Playwright's own Electron mode crashes this app. */
const devToolsAddress = (child: NodeChildProcess.ChildProcess, log: string) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const address = /DevTools listening on (ws:\/\/\S+)/.exec(output)?.[1];
      if (address !== undefined) resolve(address);
      NodeFS.appendFileSync(log, chunk);
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.once("exit", (code, signal) =>
      reject(new Error(`The app exited (${code ?? signal}).\n${output.slice(-2000)}`)),
    );
    // Without a display it neither starts nor exits.
    setTimeout(
      () => reject(new Error(`The app did not start. Is there a display?\n${output.slice(-2000)}`)),
      30_000,
    ).unref();
  });

export interface RunningApp {
  readonly page: Page;
  /** Lets the desktop app shut down its server and save the window. */
  readonly quit: () => Promise<void>;
  /** Ends the app and its server at once, as a power cut would. */
  readonly kill: () => Promise<void>;
}

export const launch = async (input: {
  readonly home: Home;
  readonly onshapePort: number;
  readonly log: string;
  /** Draws with the machine's GPU, for measurements. Otherwise in software, as on CI. */
  readonly gpu: boolean;
}): Promise<RunningApp> => {
  const { home, data } = input.home;
  const child = NodeChildProcess.spawn(
    ensureElectronRuntime(),
    [
      "--no-sandbox",
      "--remote-debugging-port=0",
      // The app's pages reach only its own server and the local Onshape.
      `--host-resolver-rules=MAP cad.onshape.com 127.0.0.1:${input.onshapePort}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`,
      "--ignore-certificate-errors",
      ...(input.gpu
        ? ["--use-angle=gl-egl", "--ignore-gpu-blocklist"]
        : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]),
      DESKTOP,
    ],
    {
      // A group of its own, so that Ctrl-C reaches only this script. An app that quits by itself then
      // would leave its server without the parent it is found by.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "",
        // Chromium's own headless display crashes when this app opens its window. CI has xvfb-run.
        DISPLAY: process.env.DISPLAY ?? "",
        // The key to that display, which X would otherwise look for in the empty home.
        ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
        HOME: home,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        XDG_RUNTIME_DIR: home,
        // Or the app finds the real one, and with it the keyring of whoever runs this.
        DBUS_SESSION_BUS_ADDRESS: "disabled:",
        T3CODE_HOME: data,
        // Like the app above, for the browser that draws an agent's pictures: CI's Ubuntu blocks sandboxes.
        T3CODE_SERVER_BROWSER_SANDBOX: "0",
        ...(input.gpu
          ? {
              GALLIUM_DRIVER: "d3d12",
              MESA_LOADER_DRIVER_OVERRIDE: "d3d12",
              LD_LIBRARY_PATH: "/usr/lib/wsl/lib",
            }
          : {}),
      },
    },
  );
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const killTree = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    for (const pid of processTree(child.pid!)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It went with its parent.
      }
    }
  };
  // The app must not outlive this script. First, because it still writes to its home.
  process.prependOnceListener("exit", killTree);
  const kill = async () => {
    killTree();
    await exited;
    process.off("exit", killTree);
  };
  try {
    const browser = await chromium.connectOverCDP(await devToolsAddress(child, input.log));
    const context = browser.contexts()[0]!;
    const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 60_000 }));
    await page.evaluate(() => window.resizeTo(1440, 900));
    const quit = async () => {
      await page.close({ runBeforeUnload: true });
      // On a Mac, closing the last window leaves the app running.
      if (HostProcess.Platform.defaultValue() === "darwin") child.kill("SIGTERM");
      await runPromise(Effect.promise(() => exited).pipe(Effect.timeout("15 seconds")));
      process.off("exit", killTree);
    };
    return { page, quit, kill };
  } catch (error) {
    await kill();
    throw error;
  }
};

/** The server this window uses, and the token the app itself signs in with. */
const connection = (page: Page) =>
  page.evaluate(async () => {
    const bridge = (window as typeof window & { desktopBridge: DesktopBridge }).desktopBridge;
    const [primary] = bridge.getLocalEnvironmentBootstraps();
    return {
      origin: primary!.httpBaseUrl!,
      token: (await bridge.getLocalEnvironmentBearerToken())!,
    };
  });

type Client = Effect.Success<ReturnType<typeof rpcClient>>;
/** Asks the app's server directly, for what a scenario only sets up or checks. */
export const ask = async <A, E>(page: Page, use: (client: Client) => Effect.Effect<A, E>) => {
  const { origin, token } = await connection(page);
  return runPromise(
    rpcClient(origin.replace(/\/$/, ""), token).pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.timeout("30 seconds"),
    ),
  );
};

/** From the first screen to the page with the agents, the sign-in and "Start", which sets up without a link. */
export const openAgentsPage = (page: Page) =>
  page.getByRole("link", { name: "Codex", exact: true }).click();

export const addProject = (page: Page, title: string, folder: string) =>
  ask(page, (client) =>
    client["projects.mutate"]({
      type: "project.create",
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      projectId: ProjectId.make(NodeCrypto.randomUUID()),
      title,
      workspaceRoot: folder,
    }),
  );

/** Starts a thread and returns the address that shows it. */
export const startThread = async (page: Page, projectId: ProjectId, title: string) => {
  const { origin } = await connection(page);
  const environment = await runPromise(
    environmentId(origin.replace(/\/$/, "")).pipe(Effect.timeout("30 seconds")),
  );
  const { threadId } = await ask(page, (client) =>
    client["orchestration.launchThread"]({
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      projectId,
      title,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "scripted" },
      runtimeMode: "full-access",
      interactionMode: "default",
      initialMessage: { text: "Hello", attachments: [] },
    }),
  );
  return `#/${environment}/${encodeURIComponent(threadId)}`;
};
