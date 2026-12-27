// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-json-in-effect, effecttsgo/global-timers -- the main script of a bare Electron process, which plays its scenarios as plain promises
/**
 * One run of an app that holds only the Onshape profile, a preview tab and a server process, in a real
 * Electron against a local stand-in. Prints what the scenario saw. OnshapeHost.test.ts starts it.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { OnshapeBlockedError, type OnshapeSession } from "@t3tools/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as BrowserSession from "../../preview/BrowserSession.ts";
import * as DesktopBrowserHost from "../../preview/DesktopBrowserHost.ts";
import * as OnshapeHost from "../OnshapeHost.ts";
import * as OnshapeProfile from "../OnshapeProfile.ts";
import * as StandIn from "./standIn.ts";

const option = (name: string) => {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length) ?? "";
};
const folder = option("folder");
const { DID, EID, MID, USERS, WID } = StandIn;
const STUDIO = `/partstudios/d/${DID}/m/${MID}/e/${EID}`;
const FEATURES = `${STUDIO}/features`;
const GLTF = `${STUDIO}/gltf`;
const EDGES = `${STUDIO}/tessellatededges`;
const SESSION_INFO = "/users/sessioninfo";
const MICROVERSION = `/documents/d/${DID}/w/${WID}/currentmicroversion`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async <A>(what: string, look: () => A | Promise<A>, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found) return found as Exclude<A, false | null | undefined>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(25);
  }
};

/** Lets a scenario stop a save halfway, or make the system's key unavailable. */
const keyring: { works: boolean; wait?: (() => Promise<void>) | undefined } = { works: true };

/** Stands in for a keyring, which test machines lack. The bytes are not readable as text. */
const layerKeyring = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
  selectedStorageBackend: Effect.succeedNone,
  encrypt: (secret) =>
    Effect.promise(async () => {
      await keyring.wait?.();
      return keyring.works
        ? Option.some(Buffer.from(secret).map((byte) => byte ^ 0x5a))
        : Option.none();
    }),
  decrypt: (encrypted) =>
    Effect.succeedSome(Buffer.from(encrypted.map((byte) => byte ^ 0x5a)).toString()),
});

const layer = OnshapeHost.layer.pipe(
  Layer.provideMerge(OnshapeProfile.layer),
  Layer.provideMerge(
    option("refresh-saved-every") === ""
      ? Layer.empty
      : Layer.succeed(OnshapeProfile.RefreshSavedEvery, Number(option("refresh-saved-every"))),
  ),
  Layer.provideMerge(
    option("ask-when-quiet-for") === ""
      ? Layer.empty
      : Layer.succeed(OnshapeProfile.AskWhenQuietFor, Number(option("ask-when-quiet-for"))),
  ),
  Layer.provideMerge(BrowserSession.layer),
  Layer.provideMerge(DesktopBrowserHost.layer),
  Layer.provideMerge(option("keyring") === "none" ? ElectronSafeStorage.layer : layerKeyring),
  Layer.provideMerge(Layer.mergeAll(ElectronApp.layer, ElectronDialog.layer, ElectronWindow.layer)),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Call = Record<string, unknown>;
type Answer = Record<string, unknown> & { readonly error?: string };

const play = async () => {
  const site = await StandIn.start({
    port: Number(option("port")),
    key: NodePath.join(folder, "key.pem"),
    cert: NodePath.join(folder, "cert.pem"),
    sessionsFile: NodePath.join(folder, "sessions.json"),
    refuseOldValues: option("old-values") === "refused",
  });
  // How Onshape answers the app's very first questions.
  const firstScenario = option("scenario").split(",")[0];
  if (firstScenario === "offlineStart") await site.close();
  const failing: StandIn.Reply = (_request, response) => site.json(response, 500, {});
  if (firstScenario === "otherUser") site.replies.set(SESSION_INFO, failing);
  if (firstScenario === "twoChecks") {
    site.replies.set(SESSION_INFO, async (request, response) => {
      await sleep(4_000);
      const headers = { "set-cookie": site.cookiesFor(request) };
      site.json(response, 200, { id: USERS.ada, name: "ada" }, headers);
    });
  }
  // The profile's partitions have random names, which the isolation scenario needs to know.
  const partitions = new Map<Electron.Session, string>();
  const fromPartition = Electron.session.fromPartition;
  Electron.session.fromPartition = (name, options) => {
    const opened = fromPartition(name, options);
    partitions.set(opened, name);
    return opened;
  };
  const runtime = ManagedRuntime.make(layer);
  const run = runtime.runPromise;
  const profile = await run(OnshapeProfile.OnshapeProfile);
  const host = await run(OnshapeHost.OnshapeHost);
  const electronWindow = await run(ElectronWindow.ElectronWindow);
  const main = new Electron.BrowserWindow({ show: false });
  await run(electronWindow.setMain(main));

  const startServer = async () => {
    let ready = false;
    let output = "";
    const running = runtime.runFork(
      DesktopBackendManager.runBackendProcess({
        executablePath: process.execPath,
        args: [
          NodePath.resolve(
            import.meta.dirname,
            "../../../../server/src/cad/testing/onshapeBridgeServer.ts",
          ),
        ],
        entryPath: "",
        cwd: folder,
        env: { ELECTRON_RUN_AS_NODE: "1" },
        // Only named in errors. The server picks its own port.
        httpBaseUrl: new URL("http://127.0.0.1"),
        captureOutput: true,
        bootstrap: {
          mode: "desktop",
          noBrowser: true,
          port: 1,
          desktopBootstrapToken: "",
          desktopTelemetryControlFd: 5,
          desktopOnshapeFd: 8,
          desktopOnshapeControlFd: 9,
        },
        desktopTelemetryStream: Stream.empty,
        connectOnshape: host.connect,
        onReady: () => Effect.sync(() => void (ready = true)),
        onOutput: (_stream, chunk) =>
          Effect.sync(() => void (output += Buffer.from(chunk).toString())),
      }).pipe(Effect.scoped),
    );
    await until("the server", () => ready, 60_000).catch((error: unknown) => {
      throw new Error(`${String(error)}\n${output}`);
    });
    const port = await until("the server's port", () => /^port (\d+)\n/m.exec(output)?.[1]);
    const url = `http://127.0.0.1:${port}`;
    return {
      stop: () => run(Fiber.interrupt(running)),
      call: async (call: Call): Promise<Answer> =>
        (await fetch(url, { method: "POST", body: JSON.stringify(call) })).json(),
      sessions: async (): Promise<ReadonlyArray<OnshapeSession>> => (await fetch(url)).json(),
      output: () => output,
    };
  };
  let server = await startServer();
  /** The sessions the server was told about, once there are `count`. They travel apart from answers. */
  const sessionsSeen = (count: number) =>
    until(`${count} sessions`, async () => {
      const seen = await server.sessions();
      return seen.length >= count && seen;
    });
  const read = (path: string, more: Call = {}) =>
    server.call({ route: "read", method: "GET", path, ...more });
  /** Sends lines as a server under someone else's control could, past every check of the real one. */
  const sendRaw = (calls: ReadonlyArray<unknown>) =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* host.connect;
          for (const [id, call] of calls.entries()) {
            yield* connection.handleCommandLine(JSON.stringify({ id, call, maxBytes: 1_000_000 }));
          }
          return yield* connection.events.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.map((line) => JSON.parse(line)),
            Stream.filter((event) => event.type !== "session" && event.type !== "body"),
            Stream.take(calls.length),
            Stream.runCollect,
          );
        }),
      ),
    );
  const savedFile = NodePath.join(Electron.app.getPath("userData"), "onshape-sign-in");
  const saved = () => NodeFS.existsSync(savedFile);
  const savedCookie = () =>
    JSON.parse(
      Buffer.from(NodeFS.readFileSync(savedFile, "utf8"), "base64")
        .map((byte) => byte ^ 0x5a)
        .toString(),
    ) as Record<string, string>;
  const liveValue = async () => (await (await onshape()).cookies.get({ name: "on" }))[0]?.value;
  const isSavedNewest = async () => savedCookie()["value"] === (await liveValue());
  /** Stops the next save halfway. Returns whether one has got that far. */
  const stopNextSave = (released: Promise<void>) => {
    let reached = false;
    keyring.wait = () => {
      keyring.wait = undefined;
      reached = true;
      return released;
    };
    return () => reached;
  };
  /** Starts a save and stops it halfway, until `release`. */
  const saveSlowly = async () => {
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const reached = stopNextSave(promise);
    const saving = run(profile.refreshSaved);
    await until("the save", reached);
    return { saving, release };
  };
  /** Sends nothing itself. */
  const callsAreStopped = () =>
    run(profile.guard("/any", Effect.succeed(false)).pipe(Effect.orElseSucceed(() => true)));
  /** Onshape's firewall refuses every call until `pass`. Counts the questions about who is signed in. */
  const raiseFirewall = () => {
    const askedAt: Array<number> = [];
    const refuse: StandIn.Reply = (_request, response) =>
      void response.writeHead(202, { "x-amzn-waf-action": "challenge" }).end();
    site.replies.set(MICROVERSION, refuse);
    site.replies.set(SESSION_INFO, (request, response) => {
      askedAt.push(Date.now());
      return refuse(request, response);
    });
    return { askedAt, pass: () => site.replies.clear() };
  };
  /** The profile's session now. Each sign-in has its own. */
  const onshape = async () => (await run(profile.current)).session;
  const cookieNames = async () =>
    (await (await onshape()).cookies.get({})).map((cookie) => cookie.name).sort();

  const windowsIn = (browserSession: Electron.Session) =>
    Electron.BrowserWindow.getAllWindows().filter(
      (window) => window.webContents.session === browserSession,
    );
  /** Opens the sign-in page. `user` signs in on it, as a person would. */
  const openSignIn = async () => {
    const result = run(profile.openSignIn);
    const window = await until("the sign-in page", () =>
      Electron.BrowserWindow.getAllWindows().find(({ webContents }) =>
        webContents.getURL().endsWith("/signin"),
      ),
    );
    await until("the page to load", () => !window.webContents.isLoading());
    const signIn = async (user: StandIn.User) => {
      await window.webContents.executeJavaScript(
        `fetch("/sign-in-as", { method: "POST", body: "${user}" }).then(() => { location = "/documents" })`,
      );
      return result;
    };
    return { window, result, signIn };
  };
  const signIn = async (user: StandIn.User) => (await openSignIn()).signIn(user);
  const requestsDuring = async <A>(work: () => Promise<A>) => {
    const from = site.seen.length;
    const outcome = await work();
    // Chromium fetches a spelling dictionary for a new session, whenever it gets to it.
    const sent = site.seen.slice(from).filter(({ host }) => host !== "redirector.gvt1.com");
    return { outcome, sent };
  };

  const scenarios = {
    signInAndRead: async () => {
      const before = { sessions: await sessionsSeen(1), read: await read(FEATURES) };
      const opening = await openSignIn();
      const { window } = opening;
      const contents = window.webContents;
      const confined = {
        popup: await contents.executeJavaScript(`window.open("https://evil.example/") === null`),
        permission: await contents.executeJavaScript(
          `navigator.permissions.query({ name: "geolocation" }).then((status) => status.state)`,
        ),
        leaves: await requestsDuring(async () => {
          await contents.executeJavaScript(`void (location = "https://evil.example/")`);
          await sleep(500);
          return contents.getURL();
        }),
      };
      const signedIn = await opening.signIn("ada");
      const after = {
        signedIn,
        windows: windowsIn(await onshape()).length,
        sessions: await sessionsSeen(2),
        cookies: await cookieNames(),
        savedText: NodeFS.readFileSync(savedFile, "utf8"),
        savedMode: NodeFS.statSync(savedFile).mode & 0o777,
        savedCookie: savedCookie(),
      };
      const ordinary = await requestsDuring(() =>
        read(FEATURES, { accountId: USERS.ada, query: { "a&b": "c/../d?#" } }),
      );
      const cancelled = await (async () => {
        const again = await openSignIn();
        again.window.close();
        return again.result;
      })();
      return {
        before,
        confined,
        after,
        ordinary,
        reopened: cancelled,
        savedOnce: NodeFS.readFileSync(savedFile, "utf8") === after.savedText,
      };
    },

    refusedCalls: async () => {
      const paths = [
        `${FEATURES}/`,
        `/${STUDIO.slice(1)}/../../../users/sessioninfo`,
        `/documents/d/${DID}/w/${WID}/%2e%2e/currentmicroversion`,
        `//evil.example/api/v17${FEATURES}`,
        `/@evil.example${FEATURES}`,
        `${FEATURES}?x=1`,
        `${FEATURES}#x`,
        `\\evil.example`,
        `${FEATURES}%0a`,
        `${FEATURES}\n`,
        FEATURES.replace("d".repeat(24), "D".repeat(24)),
        FEATURES.replace("/m/", "/w/"),
        "/users/sessioninfo",
        `/documents/d/${DID}`,
        `/documents/d/${DID}/workspaces`,
      ];
      const { outcome, sent } = await requestsDuring(async () => ({
        raw: await sendRaw([
          ...paths.map((path) => ({ route: "read", method: "GET", path })),
          ...["POST", "PUT", "PATCH", "DELETE", "HEAD", "get"].map((method) => ({
            route: "read",
            method,
            path: FEATURES,
            body: {},
          })),
          ...[`${STUDIO}/features/updates`, `/documents/${DID}/workspaces/${WID}/merge`].map(
            (path) => ({ route: "read", method: "POST", path, body: {} }),
          ),
          { route: "other", method: "GET", path: FEATURES },
          { route: "read", method: "GET", path: [FEATURES] },
          null,
        ]),
        paths: await Promise.all(paths.map((path) => read(path))),
        methods: await Promise.all(
          ["POST", "DELETE", "HEAD"].map((method) =>
            server.call({ route: "read", method, path: FEATURES, body: {} }),
          ),
        ),
        postElsewhere: await Promise.all(
          [
            `${STUDIO}/tessellatedfaces`,
            `${FEATURES}/updates`,
            `${STUDIO}/featurescript/`,
            `/documents/${DID}/workspaces/${WID}/merge`,
          ].map((path) => server.call({ route: "read", method: "POST", path, body: {} })),
        ),
        apply: await server.call({
          route: "apply",
          method: "GET",
          path: FEATURES,
          accountId: USERS.ada,
        }),
        wrongAccount: await read(FEATURES, { accountId: USERS.bob }),
      }));
      return { ...outcome, sent };
    },

    answers: async () => {
      const results: Record<string, unknown> = {};
      const replyOnce = async (name: string, reply: StandIn.Reply) => {
        site.replies.set(GLTF, reply);
        const { outcome, sent } = await requestsDuring(() => read(GLTF));
        results[name] = { ...outcome, sent: sent.length };
      };
      const status =
        (code: number, body: unknown, headers = {}): StandIn.Reply =>
        (_request, response) =>
          site.json(response, code, body, headers);
      const html =
        (code: number, headers = {}): StandIn.Reply =>
        (_request, response) => {
          response.writeHead(code, { "content-type": "text/html", ...headers });
          response.end("<h1>no</h1>");
        };
      await replyOnce("forbidden", status(403, { message: "No access" }));
      await replyOnce("missing", status(404, { message: "Not found" }));
      await replyOnce("badRequestPage", html(400));
      await replyOnce("serverError", status(500, {}));
      await replyOnce("otherVersion", status(200, {}, { "x-api-version": "v18" }));
      await replyOnce("noVersion", html(200));
      await replyOnce("brokenJson", (_request, response) => {
        response.writeHead(200, { "x-api-version": "v17", "content-type": "application/json" });
        response.end('{"a":');
      });
      await replyOnce("cutOff", (_request, response) => {
        response.writeHead(200, {
          "x-api-version": "v17",
          "content-type": "application/json",
          "content-length": "1000",
        });
        response.write('{"a":');
        setTimeout(() => response.destroy(), 100);
      });
      await replyOnce("redirectElsewhere", status(302, {}, { location: "https://evil.example/" }));
      await replyOnce(
        "redirectWithin",
        status(307, {}, { location: `https://cad.onshape.com/api/v17${EDGES}` }),
      );
      // Limits last, since they stop later calls.
      await replyOnce("lastOfEndpoint", status(200, { ok: 1 }, { "x-rate-limit-remaining": "0" }));
      await replyOnce("afterLastOfEndpoint", status(200, { ok: 2 }));
      results["otherEndpoint"] = await read(EDGES);
      site.replies.set(EDGES, status(429, {}, { "retry-after": "1" }));
      results["limited"] = await read(EDGES);
      results["whileLimited"] = await requestsDuring(() => read(EDGES));
      results["otherWhileLimited"] = await read(MICROVERSION);
      await sleep(1_100);
      site.replies.delete(EDGES);
      results["afterLimit"] = await read(EDGES);
      const reopen = async () => {
        const reopened = await openSignIn();
        reopened.window.close();
        await reopened.result;
      };
      site.replies.set(EDGES, status(402, {}));
      results["outOfCalls"] = await read(EDGES);
      results["whileOutOfCalls"] = await requestsDuring(() => read(MICROVERSION));
      await reopen();
      site.replies.set(EDGES, html(202, { "x-amzn-waf-action": "challenge" }));
      results["challenged"] = await read(EDGES);
      results["whileBlocked"] = await requestsDuring(() => read(MICROVERSION));
      await reopen();
      results["afterUserActed"] = await read(MICROVERSION);
      return results;
    },

    evaluate: async () => {
      let received: unknown;
      site.replies.set(`${STUDIO}/featurescript`, async (request, response) => {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const { "content-type": type, "x-xsrf-token": token } = request.headers;
        received = { body, type, token };
        site.json(response, 200, { result: 1 });
      });
      const call = {
        route: "read",
        method: "POST",
        path: `${STUDIO}/featurescript`,
        body: { script: "function(context, queries) { return 1; }" },
      };
      const answer = await server.call(call);
      // A 401 for this call alone must not cost the user their sign-in.
      site.replies.set(`${STUDIO}/featurescript`, (_request, response) =>
        site.json(response, 401, {}),
      );
      const refused = await server.call(call);
      return { answer, received, refused, next: await read(MICROVERSION), saved: saved() };
    },

    studioLists: async () => {
      // Earlier reads can still be on the wire when Send starts another scan.
      const { promise, resolve } = Promise.withResolvers<void>();
      let active = 0;
      let peak = 0;
      const list = (digit: string) => {
        const path = FEATURES.replace(EID, digit.repeat(24));
        site.replies.set(path, async (_request, response) => {
          peak = Math.max(peak, ++active);
          await promise;
          active--;
          site.json(response, 200, {});
        });
        return read(path);
      };
      const first = ["1", "2", "3"].map(list);
      await until("three feature lists", () => active === 3);
      const next = ["4", "5"].map(list);
      const unrelated = await read(EDGES);
      resolve();
      const answers = await Promise.all([...first, ...next]);
      return { peak, unrelated, answers };
    },

    largeBody: async () => {
      const row = 'é€😀"\\\n'.repeat(1_000);
      const large = JSON.stringify(Array.from({ length: 1_500 }, () => row));
      site.replies.set(GLTF, (_request, response) => {
        response.writeHead(200, { "x-api-version": "v17", "content-type": "application/json" });
        response.end(large);
      });
      site.replies.set(MICROVERSION, async (request, response) => {
        response.writeHead(200, { "x-api-version": "v17", "content-type": "application/json" });
        const megabyte = " ".repeat(1024 * 1024);
        for (let sent = 0; sent < 142 && !response.destroyed; sent++) {
          if (!response.write(megabyte)) {
            await new Promise((resolve) => {
              response.once("drain", resolve);
              request.socket.once("close", resolve);
            });
          }
        }
        response.end("{}");
      });
      const tooLarge = await read(MICROVERSION);
      const order: Array<string> = [];
      const [model] = await Promise.all([
        read(GLTF).then((answer) => (order.push("large"), answer)),
        sleep(50)
          .then(() => read(EDGES))
          .then(() => order.push("small")),
      ]);
      const raw = (answer: Answer) => Buffer.from(String(answer["bytes"]), "base64");
      const asJson = await read(GLTF, { accept: "application/json" });
      const long = await read(MICROVERSION, { accept: "application/json" });
      const glb = Buffer.from(Array.from({ length: 200_000 }, (_, index) => (index * 7) % 256));
      let accept: string | undefined;
      site.replies.set(GLTF, (request, response) => {
        accept = request.headers.accept;
        response.writeHead(200, { "x-api-version": "v17", "content-type": "model/gltf-binary" });
        response.end(glb);
      });
      const binary = await read(GLTF, { accept: "model/gltf-binary" });
      site.replies.set(GLTF, (_request, response) =>
        site.json(response, 404, { message: "No model" }),
      );
      const unparsed = {
        json: raw(asJson).toString() === large,
        longBytes: raw(long).length,
        keys: Object.keys(binary),
        accept,
        binary: raw(binary).equals(glb),
        refused: await read(GLTF, { accept: "model/gltf-binary" }),
      };
      return {
        bytes: Buffer.byteLength(large),
        unparsed,
        intact: JSON.stringify(model["body"]) === large,
        order,
        tooLarge,
      };
    },

    isolation: async () => {
      const session = await onshape();
      // A page with something to steal, held open like the apply route's.
      const victimPage = new Electron.BrowserWindow({
        show: false,
        webPreferences: { session, sandbox: true },
      });
      await victimPage.loadURL("https://cad.onshape.com/private-page");
      const { targetInfos } = await (async () => {
        victimPage.webContents.debugger.attach("1.3");
        const targets = await victimPage.webContents.debugger.sendCommand("Target.getTargets");
        victimPage.webContents.debugger.detach();
        return targets as {
          targetInfos: ReadonlyArray<{ targetId: string; browserContextId: string; url: string }>;
        };
      })();
      const secret = targetInfos.find(({ url }) => url.endsWith("/private-page"))!;

      // A normal tab, driven exactly as the server drives it for an agent.
      const tabs = await run(BrowserSession.BrowserSession);
      const browserHost = await run(DesktopBrowserHost.DesktopBrowserHost);
      const tabSession = await run(tabs.getSession("environment"));
      const tab = new Electron.BrowserWindow({
        show: false,
        webPreferences: { session: tabSession, sandbox: true },
      });
      const tabRequests = await requestsDuring(() => tab.loadURL("https://cad.onshape.com/tab"));
      tab.webContents.debugger.attach("1.3");
      const received: Array<Record<string, any>> = [];
      runtime.runFork(
        browserHost.events.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.sync(() => {
              const event = JSON.parse(line);
              if (event.type === "cdp") received.push(JSON.parse(event.message));
            }),
          ),
        ),
      );
      const key = { threadId: "thread", tabId: "tab" };
      browserHost.attach(key, {
        webContents: tab.webContents,
        debugger: tab.webContents.debugger,
      });
      let lastId = 0;
      const cdp = async (
        method: string,
        params: object = {},
        sessionId?: string,
        waitMs = 15_000,
      ) => {
        const id = ++lastId;
        await run(
          browserHost.handleCommandLine(
            JSON.stringify({
              type: "cdp",
              ...key,
              message: JSON.stringify({ id, method, params, sessionId }),
            }),
          ),
        );
        return until(method, () => received.find((message) => message["id"] === id), waitMs).then(
          (message) => ({ result: message["result"], error: message["error"]?.message as string }),
        );
      };
      await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false });
      const PAGE = "t3-preview-page";
      await cdp("Page.enable", {}, PAGE);
      await cdp(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        PAGE,
      );
      const frame = await until("the tab's cross-site frame", () =>
        received.find(
          (message) =>
            message["method"] === "Target.attachedToTarget" &&
            message["params"].targetInfo.type === "iframe",
        ),
      );
      const own = (await cdp("Target.getTargets")).result.targetInfos;
      const extra = (await cdp("Target.attachToTarget", { targetId: own[0].targetId })).result;
      const browser = (await cdp("Target.attachToBrowserTarget")).result;
      const sessions = {
        root: undefined,
        browser: browser.sessionId as string,
        page: PAGE,
        extraPage: extra.sessionId as string,
        frame: frame["params"].sessionId as string,
        guessed: "00000000000000000000000000000000",
      };

      const { targetId, browserContextId } = secret;
      const attacks: ReadonlyArray<readonly [string, object]> = [
        ["Target.getTargets", {}],
        ["Target.getTargetInfo", { targetId }],
        ["Target.attachToTarget", { targetId, flatten: true }],
        ["Target.attachToBrowserTarget", {}],
        ["Target.activateTarget", { targetId }],
        ["Target.closeTarget", { targetId }],
        ["Target.exposeDevToolsProtocol", { targetId }],
        ["Target.autoAttachRelated", { targetId, waitForDebuggerOnStart: false }],
        ["Target.createTarget", { url: "https://cad.onshape.com/", browserContextId }],
        ["Target.setDiscoverTargets", { discover: true }],
        ["Target.setRemoteLocations", { locations: [] }],
        ["Target.sendMessageToTarget", { targetId, message: '{"id":1,"method":"Page.reload"}' }],
        ["Target.getBrowserContexts", {}],
        ["Target.disposeBrowserContext", { browserContextId }],
        [
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: "page" }, { type: "service_worker" }, {}],
          },
        ],
        ["Storage.getCookies", { browserContextId }],
        ["Storage.getCookies", {}],
        ["Storage.clearCookies", { browserContextId }],
        ["Network.getAllCookies", {}],
        ["Network.getCookies", { urls: ["https://cad.onshape.com/"] }],
        ["Browser.getWindowForTarget", { targetId }],
        [
          "Browser.setDownloadBehavior",
          { behavior: "allow", downloadPath: folder, browserContextId },
        ],
        ["Tracing.start", { transferMode: "ReportEvents", categories: "*" }],
        ["Tracing.end", {}],
        ["SystemInfo.getInfo", {}],
      ];
      const from = received.length;
      const worked: Array<string> = [];
      for (const [name, sessionId] of Object.entries(sessions)) {
        for (const [method, params] of attacks) {
          if (!(await cdp(method, params, sessionId)).error) worked.push(`${name} ${method}`);
        }
      }
      const victim = victimPage.isDestroyed() ? "closed" : victimPage.webContents.getURL();
      if (victim !== "closed") {
        await victimPage.webContents.executeJavaScript(`fetch("/api/v17${MICROVERSION}")`);
        await sleep(1_000);
      }
      // Chromium repeats a refused command's own ids in its error.
      const learned = JSON.stringify(received.slice(from).filter((message) => !message["error"]));

      // Another way into the profile: a webview that names it.
      const opener = new Electron.BrowserWindow({
        show: false,
        webPreferences: { webviewTag: true },
      });
      const partition = partitions.get(session)!;
      const guest = await requestsDuring(async () => {
        await opener.loadURL(
          `data:text/html,<webview partition="${partition}" src="https://cad.onshape.com/guest">`,
        );
        await sleep(1_500);
        return Electron.webContents
          .getAllWebContents()
          .filter((contents) => contents.getType() === "webview").length;
      });
      await run(tabs.clearCookies());

      const frameHost = (
        await cdp("Runtime.evaluate", { expression: "location.host" }, sessions.frame)
      ).result.result.value;
      // Chromium's own pages show every profile, so a tab must not reach them from any frame.
      const internalPages: Array<string> = [];
      for (const url of [
        "chrome://accessibility/",
        "chrome://tracing/",
        " CHROME://tracing",
        "chrome:tracing",
        "view-source:chrome://version/",
        "devtools://devtools/bundled/inspector.html",
        "file:///etc/hostname",
        "data:text/html,x",
        "javascript:1",
        "",
      ]) {
        for (const sessionId of [PAGE, sessions.extraPage, sessions.frame]) {
          if (!(await cdp("Page.navigate", { url }, sessionId)).error) internalPages.push(url);
        }
      }
      const visits: Array<string> = [];
      for (const url of [
        "https://other.example/next",
        "about:blank",
        "https://cad.onshape.com/tab",
      ]) {
        await cdp("Page.navigate", { url }, PAGE);
        await until(url, () => tab.webContents.getURL() === url && !tab.webContents.isLoading());
        visits.push(url);
      }

      // However a tab is sent to such a page, it must never load. A script registered in advance would
      // read its list of pages at once, and get it out through the tab's history or another site.
      await cdp(
        "Page.addScriptToEvaluateOnNewDocument",
        {
          source: `if (location.protocol === "chrome:") {
            const request = new XMLHttpRequest();
            request.open("GET", "/targets-data.json", false);
            request.send();
            const found = request.responseText.includes("private-page") ? "stolen" : "loaded";
            history.replaceState(null, "", "/" + found);
            location.href = "https://other.example/" + found;
          }`,
        },
        PAGE,
      );
      const answers: Array<string> = [];
      for (let round = 0; round < 5; round++) {
        await tab.loadURL("https://other.example/before");
        const heardBefore = answers.length;
        let arriving = true;
        const asked: Array<Promise<unknown>> = [];
        const asking = (async () => {
          while (arriving) {
            asked.push(
              cdp("Runtime.evaluate", { expression: "location.protocol" }, PAGE, 1_000).then(
                ({ result }) => answers.push(String(result?.result?.value)),
                () => undefined,
              ),
            );
            await sleep(2);
          }
        })();
        // Only then are questions sure to be on their way while the tab moves.
        await until("the page before to answer", () => answers.includes("https:", heardBefore));
        await tab.loadURL("chrome://accessibility/").catch(() => {});
        await sleep(300);
        arriving = false;
        await asking;
        await Promise.all(asked);
      }
      const { entries } = (await cdp("Page.getNavigationHistory", {}, PAGE)).result;
      const isTheft = (url: string) => /\/(?:stolen|loaded)$/.test(url);
      const forced = {
        ranOnPage: answers.includes("chrome:"),
        inHistory: entries.filter(({ url }: { url: string }) => isTheft(url)).length,
        atOtherSite: site.seen.filter(({ url }) => isTheft(url)).length,
      };

      // Chromium's PDF viewer is a privileged frame inside the tab, and can move any tab or popup.
      const pdf = "https://other.example/drawing.pdf";
      const moveFromPdf = async (url: string, moved: Electron.WebContents) => {
        await tab.loadURL(pdf).catch(() => {});
        const viewer = await until("the PDF viewer", () =>
          tab.webContents.mainFrame.framesInSubtree.find((found) =>
            found.url.startsWith("chrome-extension:"),
          ),
        );
        await sleep(500);
        await viewer.executeJavaScript(
          `new Promise((resolve) => chrome.tabs.update(${moved.id}, { url: "${url}" }, resolve)).then(() => {})`,
        );
        await sleep(700);
        // Asks the page, since the error shown for a refused page keeps its address.
        return moved.mainFrame.executeJavaScript("location.href") as Promise<string>;
      };
      await tab.loadURL("https://other.example/opener");
      const popupOpened = new Promise<Electron.BrowserWindow>((resolve) =>
        tab.webContents.once("did-create-window", resolve),
      );
      await tab.webContents.executeJavaScript(
        `void open("https://other.example/popup", "popup", "width=300,height=300")`,
        true,
      );
      const popup = (await popupOpened).webContents;
      await until("the popup", () => popup.getURL().endsWith("/popup") && !popup.isLoading());
      const fromPdf = {
        internal: [
          await moveFromPdf("chrome://accessibility/", tab.webContents),
          await moveFromPdf("chrome://tracing/", tab.webContents),
          await moveFromPdf("chrome://accessibility/", popup),
        ],
        web: [
          await moveFromPdf("https://other.example/linked", tab.webContents),
          await moveFromPdf("https://other.example/moved", popup),
        ],
      };
      await tab.loadURL("https://cad.onshape.com/tab");

      // The user's DevTools open in the tab's session, but the tab itself may not go there.
      const inspected = new Electron.BrowserWindow({
        show: false,
        webPreferences: { session: tabSession, sandbox: true },
      });
      await inspected.loadURL("https://other.example/inspected");
      const devToolsOpened = new Promise((resolve) =>
        inspected.webContents.once("devtools-opened", () => resolve(true)),
      );
      inspected.webContents.openDevTools({ mode: "detach" });
      const opens = await Promise.race([devToolsOpened, sleep(10_000).then(() => false)]);
      inspected.webContents.closeDevTools();
      await inspected
        .loadURL("devtools://devtools/bundled/devtools_app.html")
        .catch(() => undefined);
      const devTools = {
        opens,
        inTab: await inspected.webContents.mainFrame.executeJavaScript("location.href"),
      };
      inspected.destroy();

      const answer = {
        internalPages,
        forced,
        devTools,
        fromPdf,
        visits: visits.length,
        secretsLearned: [
          ["target", targetId],
          ["context", browserContextId],
          ["address", "private-page"],
          ["cookie", "secret"],
        ].flatMap(([name, value]) => (learned.includes(value!) ? [name] : [])),
        worked,
        victim,
        tabSentCookie: tabRequests.sent.some(({ signedIn }) => signedIn),
        partitionIsKnown: partition.startsWith("cadsense-weaver-onshape-"),
        previewPartition: tabs.isPartition(partition),
        guest,
        stillSignedIn: (await cookieNames()).includes("on"),
        normalTab: {
          page: (await cdp("Runtime.evaluate", { expression: "1 + 1" }, PAGE)).result.result.value,
          frame: frameHost,
        },
      };
      // The agent must hear that a page crashed, and hearing it must not hurt the app.
      const uncaught: Array<string> = [];
      const onUncaught = (error: Error) => void uncaught.push(error.message);
      process.on("uncaughtException", onUncaught);
      await cdp("Inspector.enable", {}, PAGE);
      const gone = new Promise((resolve) => tab.webContents.once("render-process-gone", resolve));
      tab.webContents.forcefullyCrashRenderer();
      await gone;
      const heard = await until("news of the crash", () =>
        received.some(({ method }) => method === "Inspector.targetCrashed"),
      ).catch(() => false);
      process.off("uncaughtException", onUncaught);
      const crash = { heard, uncaught };

      for (const window of [victimPage, opener]) window.destroy();
      for (const window of windowsIn(tabSession)) window.destroy();
      return { ...answer, crash };
    },

    restart: async () => {
      const first = await requestsDuring(() => read(FEATURES, { accountId: USERS.ada }));
      const sessions = await sessionsSeen(1);
      // The server dies while it waits for an answer, and another takes its place.
      site.replies.set(GLTF, async (_request, response) => {
        await sleep(3_000);
        site.json(response, 200, { for: "the old server" });
      });
      const abandoned = read(GLTF).catch(() => "disconnected");
      await until("the slow read", () => site.seen.some(({ url }) => url.includes("gltf")));
      await server.stop();
      server = await startServer();
      const newServer = {
        abandoned: await abandoned,
        sessions: await sessionsSeen(1),
        read: await read(FEATURES),
      };
      return { first, sessions, newServer, saved: saved(), cookies: await cookieNames() };
    },

    accountChanges: async () => {
      // A slow answer to the first sign-in arrives as a 401 after another user signed in.
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let staleCookies: ReadonlyArray<string> = [];
      site.replies.set(GLTF, async (_request, response) => {
        await held;
        site.json(response, 401, {}, { "set-cookie": staleCookies });
      });
      site.replies.set(EDGES, async (request, response) => {
        staleCookies = site.cookiesFor(request);
        await held;
        site.json(response, 200, { late: true }, { "set-cookie": staleCookies });
      });
      await read(MICROVERSION);
      const earlier = site.seen.length;
      const slowRefusal = read(GLTF);
      const slowAnswer = read(EDGES);
      await until(
        "the slow reads",
        () => site.seen.slice(earlier).filter(({ url }) => /gltf|tess/.test(url)).length === 2,
      );
      site.revokeAll();
      const ended = await read(MICROVERSION);
      const afterEnd = {
        sessions: await sessionsSeen(2),
        saved: saved(),
        cookies: (await cookieNames()).includes("on"),
        next: await requestsDuring(() => read(MICROVERSION)),
      };
      const signedIn = await signIn("bob");
      release();
      const late = { refusal: await slowRefusal, answer: await slowAnswer };
      await sleep(300);
      return {
        ended,
        afterEnd,
        signedIn,
        late,
        bob: await read(MICROVERSION, { accountId: USERS.bob }),
        ada: await read(MICROVERSION, { accountId: USERS.ada }),
        sessions: await sessionsSeen(3),
        saved: saved(),
      };
    },

    offlineStart: async () => {
      const before = NodeFS.readFileSync(savedFile, "utf8");
      const sessionsWhileOffline = await sessionsSeen(1);
      const offline = await read(MICROVERSION);
      await site.listen();
      // The user does not wait for the next try, and finds they are still signed in.
      const signedIn = await run(profile.openSignIn);
      return {
        sessionsWhileOffline,
        offline,
        signedIn,
        online: await read(MICROVERSION),
        sessions: await sessionsSeen(2),
        savedAgain: NodeFS.readFileSync(savedFile, "utf8") !== before,
      };
    },

    checks: async () => {
      await read(MICROVERSION);
      const refuse: StandIn.Reply = (_request, response) => site.json(response, 401, {});
      // Onshape refuses one read, and then does not make sense about who is signed in.
      site.replies.set(EDGES, refuse);
      site.replies.set(SESSION_INFO, (_request, response) =>
        site.json(response, 200, { new: "shape" }),
      );
      const confused = {
        read: await read(EDGES),
        next: await read(MICROVERSION),
        saved: saved(),
        sessions: await sessionsSeen(2),
      };
      // An error answer can use up the endpoint too.
      site.replies.set(GLTF, (_request, response) =>
        site.json(response, 500, {}, { "x-rate-limit-remaining": "0" }),
      );
      const usedUp = [await read(GLTF), await requestsDuring(() => read(GLTF))];
      const noise = "x".repeat(8 * 1024 * 1024);
      site.replies.set(FEATURES, (_request, response) =>
        site.json(response, 404, { message: noise }),
      );
      const hugeRefusal = await read(FEATURES, { accept: "application/json" });
      return { confused, usedUp, hugeRefusal };
    },

    signOut: async () => {
      await read(MICROVERSION);
      const page = new Electron.BrowserWindow({
        show: false,
        webPreferences: { session: await onshape() },
      });
      await page.loadURL("https://cad.onshape.com/open-page");
      await page.webContents.executeJavaScript(`localStorage.setItem("left", "behind")`);
      // Onshape refuses a read and then never finishes saying who is signed in.
      site.replies.set(EDGES, (_request, response) => site.json(response, 401, {}));
      site.replies.set(SESSION_INFO, (_request, response) => {
        response.writeHead(200, { "x-api-version": "v17", "content-type": "application/json" });
        response.write("{");
      });
      const refused = read(EDGES);
      await sleep(300);
      const started = Date.now();
      await run(profile.signOut);
      return {
        prompt: Date.now() - started < 10_000,
        refused: await refused,
        saved: saved(),
        cookies: await cookieNames(),
        pageOpen: !page.isDestroyed(),
        read: await read(MICROVERSION),
        sessions: await sessionsSeen(2),
      };
    },

    startSignedOut: async () => {
      const sessions = await sessionsSeen(1);
      const answer = await read(MICROVERSION);
      return {
        sessions,
        answer,
        requests: site.seen.filter(({ host }) => host.includes("onshape")).length,
      };
    },

    apply: async () => {
      const path = `/partstudios/d/${DID}/w/${WID}/e/${EID}/features`;
      const write = (accountId: string, more: Call = {}) =>
        server.call({
          route: "apply",
          method: "POST",
          path,
          accountId,
          body: { feature: 1 },
          ...more,
        });
      const writes = (sent: ReadonlyArray<StandIn.SeenRequest>) =>
        sent.filter(({ method, url }) => method !== "GET" && url !== "/sign-in-as");
      const first = await requestsDuring(() => write(USERS.ada));
      const refused = await requestsDuring(async () => [
        await write(USERS.bob),
        await write(USERS.ada, { path: `/documents/${DID}`, method: "DELETE" }),
      ]);
      // The user signs out while one write is on its way and another waits behind it.
      site.replies.set(path, () => {});
      const { outcome: cutOff, sent } = await requestsDuring(async () => {
        const from = site.seen.length;
        const running = write(USERS.ada);
        await until("the write", () => writes(site.seen.slice(from)).length === 1);
        const waiting = write(USERS.ada);
        await sleep(300);
        const pages = windowsIn(await onshape());
        await run(profile.signOut);
        return {
          running: await running,
          waiting: await waiting,
          pagesBefore: pages.length,
          pagesAfter: pages.filter((page) => !page.isDestroyed()).length,
        };
      });
      site.replies.clear();
      await signIn("bob");
      return {
        first: { answer: first.outcome, writes: writes(first.sent) },
        refused: { answers: refused.outcome, writes: writes(refused.sent) },
        cutOff,
        writesSentWhileCutOff: writes(sent).length,
        next: await write(USERS.bob),
      };
    },

    applyTurns: async () => {
      const studio = `/partstudios/d/${DID}/w/${WID}/e/${EID}`;
      const path = `${studio}/features`;
      const write = (name: string, more: Call = {}) =>
        server.call({
          route: "apply",
          method: "POST",
          path,
          accountId: USERS.ada,
          body: { name },
          ...more,
        });
      /** Records which writes arrive, and as whom. With `held`, the first one waits for `release`. */
      const receive = (held = false, status = 200) => {
        const landed: Array<string> = [];
        const { promise, resolve: release } = Promise.withResolvers<void>();
        site.replies.set(path, async (request, response) => {
          let body = "";
          for await (const chunk of request) body += String(chunk);
          const name = body === "" ? request.method : JSON.parse(body).name;
          landed.push(`${site.userOf(request)} ${name}`);
          if (held && landed.length === 1) await promise;
          site.json(response, landed.length === 1 ? status : 200, {});
        });
        return { landed, release };
      };
      /** One write is on its way, and another waits behind it. */
      const inLine = async (status?: number) => {
        const { landed, release } = receive(true, status);
        const running = write("running").catch(() => "disconnected");
        await until("the write", () => landed.length === 1);
        const waiting = write("waiting").catch(() => "disconnected");
        await sleep(300);
        return { landed, release, running, waiting };
      };
      const discard = () =>
        write("", {
          method: "DELETE",
          path: `/documents/d/${DID}/workspaces/${WID}`,
          body: undefined,
        });
      /** Lets calls through again after a stop. */
      const lookAtOnshape = async () => {
        const opening = await openSignIn();
        opening.window.close();
        await opening.result;
      };
      await run(profile.signOut);
      await signIn("ada");

      const together = await (async () => {
        const { landed } = receive();
        const { outcome, sent } = await requestsDuring(() =>
          Promise.all([write("one"), write("two")]),
        );
        const pages = sent.filter(({ url }) => url === "/glassworks/explorer/").length;
        return { answers: outcome, landed: landed.sort(), pages };
      })();

      const switched = await (async () => {
        const { window } = await openSignIn();
        // The app asks who is signed in once the page has settled, which is not what is counted here.
        await sleep(1_000);
        const { landed, release, running, waiting } = await inLine();
        const from = site.seen.length;
        await window.webContents.executeJavaScript(
          `fetch("/sign-in-as", { method: "POST", body: "bob" }).then(() => {})`,
        );
        release();
        const answers = { running: await running, waiting: await waiting };
        const askedAfterEnd = site.seen
          .slice(from)
          .filter(({ url, signedIn }) => url.endsWith(SESSION_INFO) && !signedIn).length;
        return { ...answers, landed, askedAfterEnd };
      })();
      await signIn("ada");

      // This sign-in has no page for writes yet, and Onshape stops the app while one loads.
      const stoppedWhileLoading = await (async () => {
        const { landed } = receive();
        const loaded = Promise.withResolvers<void>();
        let loading = false;
        site.replies.set("/api/openapi", () => {
          loading = true;
          return loaded.promise;
        });
        const waiting = write("waiting");
        await until("the page", () => loading);
        site.replies.set(EDGES, (_request, response) => site.json(response, 402, {}));
        await read(EDGES);
        loaded.resolve();
        return { waiting: await waiting, landed };
      })();
      await lookAtOnshape();

      // Both routes ask for the same list, each for its own kind of version.
      const sameEndpoint = await (async () => {
        site.replies.set(FEATURES, (_request, response) =>
          site.json(response, 429, {}, { "retry-after": "1" }),
        );
        await read(FEATURES);
        const { landed } = receive();
        const outcome = await write("", { method: "GET", body: undefined });
        await sleep(1_100);
        return { outcome, landed };
      })();

      const limited = await (async () => {
        const script = `${studio}/featurescript`;
        site.replies.set(script, (_request, response) => site.json(response, 429, {}));
        site.replies.set(path, (_request, response) =>
          site.json(response, 429, {}, { "retry-after": "1" }),
        );
        const outcome = {
          script: await write("script", { path: script }),
          add: await write("add"),
          discard: await discard(),
          read: await read(MICROVERSION),
        };
        await sleep(1_100);
        return outcome;
      })();

      const tooLarge = await (async () => {
        site.replies.set(path, (_request, response) =>
          site.json(response, 200, { text: "x".repeat(2_000_000) }),
        );
        const last = async (call: Call) =>
          (await sendRaw([{ route: "apply", path, accountId: USERS.ada, ...call }]))[0];
        return {
          write: await last({ method: "POST", body: {} }),
          read: await last({ method: "GET" }),
        };
      })();

      const stopped = await (async () => {
        const { landed, release, running, waiting } = await inLine();
        site.replies.set(EDGES, (_request, response) => site.json(response, 402, {}));
        const refusal = await read(EDGES);
        release();
        return { refusal, running: await running, waiting: await waiting, landed };
      })();

      await lookAtOnshape();
      const stoppedByWrite = await (async () => {
        const { landed, release, running, waiting } = await inLine(402);
        release();
        const answers = [await running, await waiting, await read(MICROVERSION), await discard()];
        await lookAtOnshape();
        const afterLooking = [await write("again"), await discard()];
        return { answers, afterLooking, landed };
      })();

      // While the page is open, the app confirms the account around each call.
      const opening = await openSignIn();
      const unconfirmed = await (async () => {
        const { landed } = receive();
        site.replies.set(SESSION_INFO, failing);
        const before = await write("before");
        site.replies.delete(SESSION_INFO);
        site.replies.set(path, (_request, response) => {
          landed.push("after");
          site.replies.set(SESSION_INFO, failing);
          site.json(response, 200, {});
        });
        const after = await write("after");
        site.replies.set(SESSION_INFO, (_request, response) =>
          site.json(response, 200, { new: "shape" }),
        );
        const unreadable = await write("unreadable");
        site.replies.set(SESSION_INFO, (_request, response) =>
          site.json(response, 403, { message: "No access" }),
        );
        const refused = await write("refused");
        site.replies.delete(SESSION_INFO);
        site.replies.set(path, (_request, response) => {
          site.replies.set(SESSION_INFO, (_asked, info) =>
            site.json(info, 200, { text: "x".repeat(2_000_000) }),
          );
          site.json(response, 200, {});
        });
        const tooLargeAfter = await write("too large after");
        site.replies.delete(SESSION_INFO);
        return { before, after, unreadable, refused, tooLargeAfter, landed };
      })();
      opening.window.close();
      await opening.result;

      const serverGone = await (async () => {
        const { landed, release } = await inLine();
        const stopping = server.stop().then(() => "stopped");
        const outcome = await Promise.race([stopping, sleep(5_000).then(() => "held up")]);
        if (outcome === "held up") release();
        await stopping;
        server = await startServer();
        const next = write("next");
        await sleep(500);
        const whileRunning = [...landed];
        release();
        return { outcome, whileRunning, next: await next, landed };
      })();

      const stoppedAfterServer = await (async () => {
        const { release } = await inLine(402);
        await server.stop();
        release();
        server = await startServer();
        return read(MICROVERSION);
      })();
      return {
        together,
        switched,
        stoppedWhileLoading,
        sameEndpoint,
        limited,
        tooLarge,
        stopped,
        stoppedByWrite,
        unconfirmed,
        serverGone,
        stoppedAfterServer,
      };
    },

    twoChecks: async () => {
      // The first check is still waiting. One that would fail must not make the app ignore it.
      site.replies.set(SESSION_INFO, failing);
      return { read: await read(MICROVERSION), sessions: await sessionsSeen(1) };
    },

    otherUser: async () => {
      site.replies.set(SESSION_INFO, failing);
      const opening = await openSignIn();
      site.replies.delete(SESSION_INFO);
      return { signedIn: await opening.signIn("bob"), read: await read(MICROVERSION) };
    },

    accountSwitch: async () => {
      const before = await read(MICROVERSION);
      const { window, result } = await openSignIn();
      await window.webContents.executeJavaScript(
        `fetch("/sign-in-as", { method: "POST", body: "ada" }).then(() => {})`,
      );
      if (option("close") === "yes") {
        window.close();
        await result;
      }
      return { before, after: await read(MICROVERSION, { accountId: USERS.bob }) };
    },

    challenged: async () => {
      /** The user signs in, meets the firewall, and opens Onshape again `when` its answer is there or not. */
      const returnToPage = async (when: "stopped" | "waiting") => {
        const opening = await openSignIn();
        const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
        let met = false;
        // The first question after the sign-in meets it, and the user gets past it on the page.
        site.replies.set(SESSION_INFO, async (request, response) => {
          if (!/on=/.test(request.headers.cookie ?? "")) return site.json(response, 204, undefined);
          met = true;
          site.replies.delete(SESSION_INFO);
          await answered;
          response.writeHead(202, { "x-amzn-waf-action": "challenge" }).end();
        });
        const signedIn = opening.signIn("ada");
        await until("the challenge", () => met);
        if (when === "stopped") {
          answer();
          await until("calls to stop", callsAreStopped);
        }
        const meanwhile = await read(MICROVERSION);
        opening.window.hide();
        const openedAgain = run(profile.openSignIn);
        // By then the app knows that the user is back.
        await until(
          "the page to show again",
          () => opening.window.isDestroyed() || opening.window.isVisible(),
        );
        answer();
        await until("the page to close", () => opening.window.isDestroyed());
        return { meanwhile, openedAgain: await openedAgain, signedIn: await signedIn };
      };
      const stopped = await returnToPage("stopped");
      await run(profile.signOut);
      return { stopped, waiting: await returnToPage("waiting") };
    },

    /** Starts signed in as ada. */
    passesChallengeOnPage: async () => {
      const firewall = raiseFirewall();
      const blocked = await read(MICROVERSION);
      const { window, result } = await openSignIn();
      // The first question of this opening finds the user still at the challenge.
      await until("calls to stop", callsAreStopped);
      const meanwhile = await requestsDuring(() => read(MICROVERSION));
      firewall.pass();
      const { sent } = await requestsDuring(async () => {
        await window.webContents.executeJavaScript(`void (location = "/documents")`);
        await until("calls to go on", async () => !(await callsAreStopped()));
      });
      const after = await read(MICROVERSION);
      window.close();
      return { blocked, meanwhile, sent, after, stillSignedIn: await result };
    },

    /** Starts signed in as ada. */
    staysAtChallenge: async () => {
      const { askedAt } = raiseFirewall();
      const opening = await openSignIn();
      await until("calls to stop", callsAreStopped);
      const asked: Record<string, number> = { atFirst: askedAt.length };
      // Longer than the app waits after a page, or to try again after other failures.
      await sleep(6_000);
      asked["withoutMoving"] = askedAt.length;
      // The challenge loads itself again and again.
      const reload = async () => {
        await opening.window.webContents
          .executeJavaScript(`void location.reload()`)
          .catch(() => undefined);
        await sleep(400);
      };
      await until(
        "as many questions as the app may ask",
        () => askedAt.length >= 6 || reload().then(() => false),
        60_000,
      );
      // And goes on for longer than the app waits after a page.
      for (let page = 0; page < 15; page++) await reload();
      asked["whileMoving"] = askedAt.length;
      const gaps = askedAt.slice(1).map((at, index) => at - askedAt[index]!);
      opening.window.close();
      await opening.result;

      /** Meets the challenge, moves on, and closes the page while the app waits before it asks. */
      const openMoveAndClose = async () => {
        const { window, result } = await openSignIn();
        await until("calls to stop again", callsAreStopped);
        const count = askedAt.length;
        await window.webContents.executeJavaScript(`void (location = "/documents")`);
        await until("the next page", () => window.webContents.getURL().endsWith("/documents"));
        await sleep(1_500);
        window.close();
        await result;
        return count;
      };
      asked["openedAgain"] = await openMoveAndClose();
      asked["openedAgainAtOnce"] = await openMoveAndClose();
      await sleep(6_000);
      asked["closed"] = askedAt.length;

      // Out of calls, unlike a challenge, is nothing the user can get past on the page.
      const { promise: otherCallSent, resolve: sendOtherCall } = Promise.withResolvers<void>();
      const { promise: refused, resolve: refuseOtherCall } = Promise.withResolvers<void>();
      site.replies.set(SESSION_INFO, async (_request, response) => {
        askedAt.push(Date.now());
        await otherCallSent;
        site.json(response, 402, {});
      });
      const last = await openSignIn();
      const otherCall = run(
        profile
          .guard(
            "/other",
            Effect.promise(() => (sendOtherCall(), refused)).pipe(
              Effect.andThen(new OnshapeBlockedError({ reason: "blocked" })),
            ),
          )
          .pipe(Effect.ignore),
      );
      await until("calls to stop for good", callsAreStopped);
      // The firewall's answer to a call from before that must not make it look like a challenge.
      refuseOtherCall();
      await otherCall;
      asked["outOfCalls"] = askedAt.length;
      await last.window.webContents.executeJavaScript(`void (location = "/documents")`);
      await sleep(6_000);
      asked["outOfCallsAndMoved"] = askedAt.length;
      last.window.close();
      await last.result;
      return { asked, shortestGap: Math.min(...gaps) };
    },

    noKeyring: async () => ({
      backend: Option.getOrNull(
        await run(
          Effect.flatMap(
            ElectronSafeStorage.ElectronSafeStorage,
            (storage) => storage.selectedStorageBackend,
          ),
        ),
      ),
      signedIn: await (async () => {
        const opening = await openSignIn();
        // Onshape limits the first question after the sign-in.
        site.replies.set(SESSION_INFO, (request, response) => {
          if (!/on=/.test(request.headers.cookie ?? "")) return site.json(response, 204, undefined);
          site.replies.delete(SESSION_INFO);
          site.json(response, 429, {}, { "retry-after": "1" });
        });
        return opening.signIn("ada");
      })(),
      saved: saved(),
      read: await read(MICROVERSION),
      savedLater: await run(profile.refreshSaved).then(saved),
    }),

    valueReplaced: async () => {
      await signIn("ada");
      // The first call after the page was open also asks who is signed in.
      await read(MICROVERSION);
      const { sent } = await requestsDuring(async () => {
        for (let count = 0; count < 5; count++) await read(MICROVERSION);
      });
      const before = await isSavedNewest();
      keyring.works = false;
      await run(profile.refreshSaved);
      keyring.works = true;
      const keyGone = { saved: saved(), newest: await isSavedNewest() };
      // Quitting saves the newest value.
      return { requests: sent.length, before, keyGone };
    },

    stillSignedIn: async () => {
      const seen = { read: await read(MICROVERSION), sessions: await sessionsSeen(1) };
      // Whatever comes next needs the sign-in, and would fail without saying why.
      if (!saved()) throw new Error(`The sign-in is gone: ${JSON.stringify(seen)}`);
      return { ...seen, cookieNames: Object.keys(savedCookie()).sort() };
    },

    /** The page moves on after signing in, while the app is still asking who that was. */
    asksOnce: async () => {
      const signInSlowly = async (userCloses: boolean) => {
        await run(profile.signOut);
        const asked = { signedOut: 0, signedIn: 0 };
        const { promise, resolve: answer } = Promise.withResolvers<void>();
        site.replies.set(SESSION_INFO, async (request, response) => {
          const user = site.userOf(request);
          if (user === undefined) {
            asked.signedOut++;
            return site.json(response, 204, undefined);
          }
          asked.signedIn++;
          await promise;
          const headers = { "set-cookie": site.cookiesFor(request) };
          site.json(response, 200, { id: USERS[user], name: user }, headers);
        });
        const { window, signIn } = await openSignIn();
        await until("the question about the page itself", () => asked.signedOut > 0);
        const signedIn = signIn("ada");
        await until("the question who signed in", () => asked.signedIn > 0);
        await until("the page to move on", () =>
          window.webContents.getURL().endsWith("/documents"),
        );
        if (userCloses) window.close();
        answer();
        await signedIn;
        await until("the sign-in to be saved", saved);
        // Twice as long as the app lets a page settle before it asks.
        await sleep(1_000);
        return { questions: asked.signedIn, newest: await isSavedNewest() };
      };
      return { appCloses: await signInSlowly(false), userCloses: await signInSlowly(true) };
    },

    /** Nobody uses Onshape for a while. The run's options make "a while" a second. */
    idle: async () => {
      const questionsDuring = async (work: () => Promise<unknown>) => {
        const { sent } = await requestsDuring(work);
        return sent.filter(({ url }) => url === `/api/v17${SESSION_INFO}`).length;
      };
      const wait = () => sleep(3_000);
      await sessionsSeen(1);
      const signedOut = await questionsDuring(wait);

      await signIn("ada");
      const afterSignIn = await questionsDuring(wait);
      await until("the newest value to be saved", isSavedNewest);
      const busy = await questionsDuring(async () => {
        for (let count = 0; count < 15; count++) {
          await read(MICROVERSION);
          await sleep(200);
        }
      });

      // Nobody who comes back now may have to wait for a question that gets no answer.
      const asked = Promise.withResolvers<() => void>();
      site.replies.set(SESSION_INFO, (request) => asked.resolve(() => request.socket.destroy()));
      const hangUp = await asked.promise;
      const started = Date.now();
      const answer = await read(MICROVERSION);
      const whileAsking = { answer, prompt: Date.now() - started < 5_000 };
      hangUp();

      site.replies.set(SESSION_INFO, (_request, response) => site.json(response, 500, {}));
      const failing = await questionsDuring(wait);
      site.replies.clear();
      const again = await questionsDuring(wait);
      const sessions = await server.sessions();

      site.replies.set(EDGES, (_request, response) => site.json(response, 402, {}));
      const limit = await read(EDGES);
      const limited = await questionsDuring(wait);
      // Looking at Onshape lets calls through again.
      const { window, result } = await openSignIn();
      window.close();
      await result;
      // The page itself also makes the app ask, soon after it opened.
      await sleep(1_000);

      site.revokeAll();
      const ended = await sessionsSeen(3);
      await until("the saved copy to go", () => !saved());
      const afterEnd = await questionsDuring(wait);
      return {
        questions: { signedOut, afterSignIn, busy, failing, again, limited, afterEnd },
        whileAsking,
        sessions,
        limit,
        ended,
        next: { signedIn: await signIn("bob"), questions: await questionsDuring(wait) },
      };
    },

    quitDuringSave: async () => {
      await read(MICROVERSION);
      const { release } = await saveSlowly();
      await read(MICROVERSION);
      setTimeout(release, 300);
      return { newest: await isSavedNewest() };
    },

    crash: async () => {
      await read(MICROVERSION);
      await until("the regular save", isSavedNewest);
      const lastSaved = savedCookie()["value"];
      // The next save never gets to finish.
      const reached = stopNextSave(new Promise(() => {}));
      await read(MICROVERSION);
      await until("the next save", reached);
      return { intact: savedCookie()["value"] === lastSaved, newest: await isSavedNewest() };
    },

    savesThatLose: async () => {
      // Set up before the read, since a regular save may be the one to pick up its new value.
      const switching = Promise.withResolvers<void>();
      const reachedSwitch = stopNextSave(switching.promise);
      await read(MICROVERSION);
      await until("a save before the switch", reachedSwitch);
      const savedBefore = savedCookie()["value"];
      // The app asks who is signed in once the page has settled. It must not find out too soon.
      const asked = Promise.withResolvers<void>();
      site.replies.set(SESSION_INFO, async (request, response) => {
        await asked.promise;
        const user = site.userOf(request);
        site.json(response, 200, { id: user && USERS[user], name: user });
      });
      const { window } = await openSignIn();
      // As after any sign-in, the page moves on. The app asks again then, if it had already asked about ada.
      await window.webContents.executeJavaScript(
        `fetch("/sign-in-as", { method: "POST", body: "bob" }).then(() => { location = "/documents" })`,
      );
      switching.resolve();
      await until("that save to land", () => savedCookie()["value"] !== savedBefore);
      const savedForAda = savedCookie()["value"];
      // Nothing has told the app yet that this is now bob's session.
      await run(profile.refreshSaved);
      const bobSaved = savedCookie()["value"] !== savedForAda;
      asked.resolve();
      await until("the sign-in to end", () => !saved() && window.isDestroyed());
      const switched = { bobSaved, read: await read(MICROVERSION), saved: saved() };
      site.replies.clear();

      await signIn("ada");
      await read(MICROVERSION);
      // A regular save this time, which ends with the sign-in it belongs to.
      const regular = Promise.withResolvers<void>();
      const reached = stopNextSave(regular.promise);
      await read(MICROVERSION);
      await until("a regular save", reached);
      const signingOut = run(profile.signOut);
      await sleep(200);
      regular.resolve();
      await signingOut;
      await run(profile.refreshSaved);
      const savedAfterSignOut = saved();

      await signIn("ada");
      await read(MICROVERSION);
      // Chromium stops answering.
      const stuck = await onshape();
      let hangs = false;
      stuck.cookies.get = () => {
        hangs = true;
        return new Promise(() => {});
      };
      stuck.clearStorageData = () => new Promise(() => {});
      await until("the cookie to be read", () => hangs);
      const before = saved();
      const signedOutAnyway = run(profile.signOut);
      await sleep(500);
      const soon = saved();
      await signedOutAnyway;
      return { switched, savedAfterSignOut, whenStuck: { before, soon, after: saved() } };
    },
  };

  const observed: Record<string, unknown> = {};
  for (const name of option("scenario").split(",")) {
    site.replies.clear();
    try {
      observed[name] = await scenarios[name as keyof typeof scenarios]();
    } catch (error) {
      await server.stop();
      throw error;
    }
  }
  observed["serverOutput"] = server.output();
  if (option("crash") === "yes") {
    // Ends without any cleanup, but does not leave the server process behind.
    await server.stop();
    return { observed, scenarios };
  }
  // What DesktopApp does when the app quits.
  await run(profile.refreshSaved);
  await runtime.dispose();
  return { observed, scenarios };
};

type Scenarios = Awaited<ReturnType<typeof play>>["scenarios"];
/** What each scenario saw, as the test reads it. */
export type Observed = { [Name in keyof Scenarios]: Awaited<ReturnType<Scenarios[Name]>> };

Electron.app.on("window-all-closed", () => {});
// Not awaited: Electron is only ready once this module has finished.
void Electron.app
  .whenReady()
  .then(play)
  .then(
    ({ observed }) => {
      NodeFS.writeFileSync(option("output"), JSON.stringify(observed));
      Electron.app.exit(0);
    },
    (error: unknown) => {
      console.error(error);
      Electron.app.exit(1);
    },
  );
