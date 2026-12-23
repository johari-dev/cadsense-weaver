/// <reference lib="dom" />
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  type OnshapeSession,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts";
import type { Browser, WebApp } from "@e2e-dev/web";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect, type Screen } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { bearerToken, rpcClient, runPromise, type T3, test } from "./app.ts";

type Session = typeof OnshapeSession.Encoded;
interface Desktop {
  /** What the desktop app reports through the server. Null is a server without Onshape. */
  readonly report: (session: Session | null) => void;
  readonly opened: () => number;
  /** Closes the sign-in window. Every call that opened or focused it settles together. */
  readonly close: (outcome: "signed-in" | "closed" | "failed") => void;
  /** Ends a sign-out, which reports signed out before it deletes the saved sign-in. */
  readonly finishSignOut: (outcome: "deleted" | "failed") => void;
}
declare global {
  interface Window {
    onshapeDesktop: Desktop;
  }
}

/**
 * Stands in for the two edges a scenario cannot have: the desktop app's window, and the status it
 * sends through the server. Runs in the page before the app loads. The rest is the real stack.
 */
function installDesktop(input: {
  cad: boolean;
  token: string | null;
  settings: Record<string, unknown>;
  session: Session | null;
}) {
  if (input.cad) localStorage.setItem("cad", "on");

  let session = input.session;
  const subscribers = new Map<number | string, WebSocket>();
  const tell = (socket: WebSocket, requestId: number | string) =>
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify(
          session === null
            ? {
                _tag: "Exit",
                requestId,
                exit: {
                  _tag: "Failure",
                  cause: [{ _tag: "Fail", error: { _tag: "CadNotAvailableError" } }],
                },
              }
            : { _tag: "Chunk", requestId, values: [session] },
        ),
      }),
    );
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    override send(data: Parameters<WebSocket["send"]>[0]) {
      if (typeof data === "string" && data.includes('"tag":"cad.subscribeSession"')) {
        const requestId = (JSON.parse(data) as { id: number | string }).id;
        subscribers.set(requestId, this);
        queueMicrotask(() => tell(this, requestId));
        return;
      }
      // The server never saw the subscription, so it must not see its acknowledgements either.
      if (typeof data === "string" && data.includes('"_tag":"Ack"')) {
        if (subscribers.has((JSON.parse(data) as { requestId: number | string }).requestId)) return;
      }
      super.send(data);
    }
  };

  let waiting: Array<PromiseWithResolvers<boolean>> = [];
  let opened = 0;
  let signingOut = Promise.withResolvers<void>();
  const report = (next: Session | null) => {
    session = next;
    for (const [requestId, socket] of subscribers) tell(socket, requestId);
  };
  window.onshapeDesktop = {
    report,
    opened: () => opened,
    close: (outcome) => {
      for (const call of waiting) {
        if (outcome === "failed") call.reject(new Error("The window could not open."));
        else call.resolve(outcome === "signed-in");
      }
      waiting = [];
    },
    finishSignOut: (outcome) => {
      if (outcome === "deleted") signingOut.resolve();
      else signingOut.reject(new Error("The saved sign-in could not be deleted."));
    },
  };
  if (input.token === null) return;

  const bridge: Record<string, unknown> = {
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentBearerToken: async () => input.token,
    getClientSettings: async () => input.settings,
    getPreferredSystemLanguages: () => ["en-US"],
    getSystemLocale: () => "en-US",
    getClientPlatform: () => "linux",
    getAppBranding: () => null,
    getWindowZoomFactor: () => 1,
    getWindowFullscreenState: () => false,
    preview: undefined,
    openOnshapeSignIn: () => {
      opened += 1;
      const call = Promise.withResolvers<boolean>();
      waiting.push(call);
      return call.promise;
    },
    signOutOfOnshape: () => {
      signingOut = Promise.withResolvers<void>();
      report({ _tag: "signed-out" });
      return signingOut.promise;
    },
  };
  // The rest of the desktop app does nothing: listeners never fire, and calls resolve empty.
  const desktopBridge = new Proxy(bridge, {
    get: (target, key: string) =>
      key in target ? target[key] : key.startsWith("on") ? () => () => {} : async () => null,
  });
  Object.assign(window, { desktopBridge });
}

const SIGNED_IN: Session = {
  _tag: "signed-in",
  accountId: "0123456789abcdef01234567",
  name: "Sam Rivera",
};
const ENDED: Session = { _tag: "signed-out", ended: true };

/** Answers the server's checks as a signed-in Codex CLI. No scenario here starts a turn. */
const SIGNED_IN_AGENT = `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.156.1");
  process.exit(0);
}
const results = {
  initialize: { userAgent: "codex/0.156.1", codexHome: process.cwd(), platformFamily: "unix", platformOs: "linux" },
  "account/read": { account: { type: "apiKey" }, requiresOpenaiAuth: true },
  "model/list": { data: [] },
  "skills/list": { data: [] },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = results[method];
  console.log(JSON.stringify(result ? { id, result } : { id, error: { code: -32601, message: "Method not found" } }));
}
`;

/** Welcome offers the Onshape row once an agent is ready. */
async function readyAgent(app: WebApp): Promise<AsyncDisposable> {
  const instanceId = ProviderInstanceId.make("onshape-demo");
  const update = (providerInstanceMutation: ProviderInstanceMutation) =>
    runPromise(
      rpcClient(app.baseUrl ?? "").pipe(
        Effect.flatMap((client) =>
          client["server.updateSettings"]({ patch: {}, providerInstanceMutation }),
        ),
        Effect.scoped,
      ),
    );
  const directory = await runPromise(Effect.map(Path.Path, (path) => path.join(T3_HOME, "bin")));
  const binaryPath = writeFakeCli({ directory, name: "onshape-demo", source: SIGNED_IN_AGENT });
  await update({
    operation: "upsert",
    instanceId,
    instance: {
      driver: ProviderDriverKind.make("codex"),
      displayName: "Demo agent",
      enabled: true,
      config: { setupMode: "existing", binaryPath },
    },
  });
  return {
    [Symbol.asyncDispose]: async () => {
      await update({ operation: "remove", instanceId });
    },
  };
}

interface Fixtures {
  readonly t3: T3;
  readonly app: WebApp;
  readonly browser: Browser;
  readonly screen: Screen;
}

async function openPage(
  { t3, app, browser, screen }: Fixtures,
  path: "/welcome" | "/settings/tools",
  options: { client?: "desktop" | "web"; cad?: boolean; session?: Session | null } = {},
) {
  const { client = "desktop", cad = true, session = { _tag: "signed-out" } } = options;
  const settings = {
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: path === "/welcome" ? null : "2026-01-01T00:00:00.000Z",
  };
  await browser.addInitScript(installDesktop, {
    cad,
    token: client === "desktop" ? await runPromise(bearerToken(app.baseUrl ?? "")) : null,
    settings,
    session,
  });
  await browser.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  // The desktop app keeps its page in the hash.
  await t3.open(client === "desktop" ? `/#${path}` : path, settings);
  return {
    text: (value: string) => screen.getByText(value, { exact: false }),
    button: (name: string) => screen.getByRole("button", name, { exact: true }),
    report: (next: Session | null) =>
      browser.evaluate((value) => (window.onshapeDesktop.report(value), null), next),
    close: (outcome: "signed-in" | "closed" | "failed") =>
      browser.evaluate((value) => (window.onshapeDesktop.close(value), null), outcome),
    finishSignOut: (outcome: "deleted" | "failed") =>
      browser.evaluate((value) => (window.onshapeDesktop.finishSignOut(value), null), outcome),
  };
}

const OPTIONAL = "Optional. Sign in to edit Part Studios next to your chat.";
const OPEN = "Waiting for you to sign in on Onshape's page…";
const CLOSED = "The Onshape window closed before you signed in.";
const LATER = "You can sign in later from the CAD panel";
const SIGN_OUT = "Sign out of Onshape";
const NEEDS_DESKTOP = "Signing in to Onshape needs the desktop app.";

test("Welcome signs in to Onshape through the window and never blocks Start", async ({
  t3,
  app,
  browser,
  screen,
}) => {
  await using _agent = await readyAgent(app);
  const page = await openPage({ t3, app, browser, screen }, "/welcome");
  await expect(page.text(OPTIONAL)).toBeVisible({ timeout: 30_000 });
  await expect(page.text("agents cannot open that profile")).toBeVisible();
  await expect(page.text(LATER)).toBeVisible();
  await expect(page.button("Start")).toBeEnabled();
  await app.screenshot("welcome-1-signed-out");

  await page.button("Sign in to Onshape").tap();
  await expect(page.text(OPEN)).toBeVisible();
  await expect(page.button("Start")).toBeEnabled();
  await app.screenshot("welcome-2-window-open");
  // A lost window can be brought back.
  await page.button("Show window").tap();
  expect(await browser.evaluate(() => window.onshapeDesktop.opened())).toBe(2);

  await page.close("closed");
  await expect(page.text(CLOSED)).toBeVisible();
  await expect(page.button("Start")).toBeEnabled();
  await app.screenshot("welcome-3-cancelled");

  await page.button("Sign in to Onshape").tap();
  await page.close("failed");
  await expect(page.text("Could not open the Onshape sign-in window").first()).toBeVisible();
  await expect(page.text(OPTIONAL)).toBeVisible();

  // The window closes before the status arrives, and the row must not go back to signed out.
  await page.button("Sign in to Onshape").tap();
  await page.close("signed-in");
  await expect(page.text(OPEN)).toBeVisible();
  await page.report(SIGNED_IN);
  await expect(page.text("Signed in as Sam Rivera")).toBeVisible();
  await expect(page.button("Sign in to Onshape")).toBeHidden();
  await expect(page.text(LATER)).toBeHidden();
  await app.screenshot("welcome-4-signed-in");

  await page.report(ENDED);
  await expect(page.text("Your Onshape session ended.")).toBeVisible();
  await expect(page.button("Sign in to Onshape")).toBeVisible();
  await app.screenshot("welcome-5-session-ended");

  await browser.setViewport({ width: 390, height: 844 });
  await expect(page.button("Sign in to Onshape")).toBeVisible();
  expect(
    await browser.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  await app.screenshot("welcome-6-narrow");
});

test("Settings shows who is signed in to Onshape and signs out", async ({
  t3,
  app,
  browser,
  screen,
}) => {
  const page = await openPage({ t3, app, browser, screen }, "/settings/tools");
  await expect(page.text(OPTIONAL)).toBeVisible({ timeout: 30_000 });
  await app.screenshot("settings-1-signed-out");

  // Leaving the page keeps track of the window that is still open.
  await page.button("Sign in to Onshape").tap();
  await screen.getByRole("button", "About", { exact: true }).tap();
  await expect(page.button("Show window")).toBeHidden();
  await screen.getByRole("button", "Tools", { exact: true }).tap();
  await expect(page.button("Show window")).toBeVisible();
  await app.screenshot("settings-2-window-open");

  await page.report(SIGNED_IN);
  await page.close("signed-in");
  await expect(page.text("Signed in as Sam Rivera")).toBeVisible();
  await app.screenshot("settings-3-signed-in");

  // The status says signed out while the desktop app is still deleting the saved sign-in.
  await page.button(SIGN_OUT).tap();
  await expect(page.text(OPTIONAL)).toBeVisible();
  await expect(page.button(SIGN_OUT)).toBeDisabled();
  await expect(page.button("Sign in to Onshape")).toBeHidden();
  await page.finishSignOut("failed");
  await expect(page.text("Your saved Onshape sign-in could not be deleted").first()).toBeVisible();
  await expect(page.button("Sign in to Onshape")).toBeVisible();
  await app.screenshot("settings-6-sign-out-incomplete");

  await page.report(SIGNED_IN);
  await page.button(SIGN_OUT).tap();
  await page.finishSignOut("deleted");
  await expect(page.button(SIGN_OUT)).toBeHidden();
  await expect(page.text(OPTIONAL)).toBeVisible();

  await page.button("Sign in to Onshape").tap();
  await page.close("closed");
  await expect(page.text(CLOSED)).toBeVisible();
  await app.screenshot("settings-4-cancelled");

  // A session that ends later replaces the message about the closed window.
  await page.report(SIGNED_IN);
  await expect(page.text("Signed in as Sam Rivera")).toBeVisible();
  await page.report(ENDED);
  await expect(page.text("Your Onshape session ended.")).toBeVisible();
  await app.screenshot("settings-5-session-ended");

  await screen.getByRole("combobox", "Search settings").fill("onshape");
  await expect(screen.getByRole("option").first()).toBeVisible();
});

for (const path of ["/welcome", "/settings/tools"] as const) {
  test(`In a browser ${path} says Onshape needs the desktop app`, async ({
    t3,
    app,
    browser,
    screen,
  }) => {
    await using _agent = await readyAgent(app);
    const page = await openPage({ t3, app, browser, screen }, path, { client: "web" });
    await expect(page.text(NEEDS_DESKTOP)).toBeVisible({ timeout: 30_000 });
    await expect(page.button("Sign in to Onshape")).toBeHidden();
    await app.screenshot(`web${path.replaceAll("/", "-")}`);
    await page.report(SIGNED_IN);
    await expect(page.text("Signed in as Sam Rivera")).toBeVisible();
    await expect(page.button(SIGN_OUT)).toBeHidden();
  });
}

// What a server that the desktop app did not start answers.
for (const [client, message] of [
  ["desktop", "Onshape sign-in is not available right now."],
  ["web", NEEDS_DESKTOP],
] as const) {
  test(`A server without Onshape shows no button that does nothing (${client})`, async ({
    t3,
    app,
    browser,
    screen,
  }) => {
    await using _agent = await readyAgent(app);
    const page = await openPage({ t3, app, browser, screen }, "/welcome", {
      client,
      session: null,
    });
    await expect(page.text(message)).toBeVisible({ timeout: 30_000 });
    await expect(page.button("Sign in to Onshape")).toBeHidden();
    await expect(page.button("Start")).toBeEnabled();
  });
}

test("With CAD off nothing mentions Onshape in Welcome", async ({ t3, app, browser, screen }) => {
  await using _agent = await readyAgent(app);
  const page = await openPage({ t3, app, browser, screen }, "/welcome", { cad: false });
  await expect(page.button("Start")).toBeEnabled({ timeout: 30_000 });
  await expect(page.text("Onshape")).toBeHidden();
});

test("With CAD off nothing mentions Onshape in Settings or its search", async ({
  t3,
  app,
  browser,
  screen,
}) => {
  const page = await openPage({ t3, app, browser, screen }, "/settings/tools", { cad: false });
  await expect(page.text("MCP gateway").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.text("Onshape")).toBeHidden();
  const search = screen.getByRole("combobox", "Search settings");
  await search.fill("mcp gateway");
  await expect(screen.getByRole("option").first()).toBeVisible();
  await search.fill("onshape");
  await expect(screen.getByRole("option")).toBeHidden();
});
