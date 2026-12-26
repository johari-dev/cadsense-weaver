// oxlint-disable effecttsgo/node-builtin-import -- the main script of a bare Electron process
/**
 * Runs the apply route in a real Electron against a local Onshape and prints what each scenario saw.
 * Every https request is answered here, so nothing can reach the network. Pass a folder holding a saved
 * copy of the real page (`index.html`, its scripts, `openapi.json`) to run against that instead.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type OnshapeError, OnshapeUserId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Electron from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronWindow from "../../../electron/ElectronWindow.ts";
import * as OnshapeGate from "../../OnshapeGate.ts";
import * as OnshapeExplorer from "../OnshapeExplorer.ts";
import { findPageClient } from "../pageScripts.ts";

const ORIGIN = "https://cad.onshape.com";
const DID = "d".repeat(24);
const WID = "a".repeat(24);
const EID = "e".repeat(24);
const STUDIO = `/partstudios/d/${DID}/w/${WID}/e/${EID}`;
const TABLE = `/variables/d/${DID}/w/${WID}/e/${EID}/variables`;

const pageCopy = process.argv.at(-1)?.startsWith("--page=")
  ? process.argv.at(-1)!.slice("--page=".length)
  : undefined;

const operation = (operationId: string, withBody = false) => ({
  operationId,
  ...(withBody
    ? { requestBody: { content: { "application/json;charset=UTF-8; qs=0.09": {} } } }
    : {}),
});
const standInSpec = {
  servers: [{ url: `${ORIGIN}/api/v17` }],
  paths: {
    "/documents/d/{did}/workspaces": {
      get: operation("getDocumentWorkspaces"),
      post: operation("createWorkspace", true),
    },
    "/documents/d/{did}/workspaces/{wid}": { delete: operation("deleteWorkspace") },
    "/documents/d/{did}/{wv}/{wvid}/currentmicroversion": {
      get: operation("getCurrentMicroversion"),
    },
    "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/features": {
      get: operation("getPartStudioFeatures"),
      post: operation("addPartStudioFeature", true),
    },
    "/partstudios/d/{did}/w/{wid}/e/{eid}/features/updates": {
      post: operation("updateFeatures", true),
    },
    "/partstudios/d/{did}/w/{wid}/e/{eid}/features/rollback": {
      post: operation("updateRollback", true),
    },
    "/partstudios/d/{did}/w/{wid}/e/{eid}/features/featureid/{fid}": {
      post: operation("updatePartStudioFeature", true),
      delete: operation("deletePartStudioFeature"),
    },
    "/assemblies/d/{did}/w/{wid}/e/{eid}/transformedinstances": {
      post: operation("insertTransformedInstances", true),
    },
    "/assemblies/d/{did}/{wvm}/{wvmid}/e/{eid}/features": {
      post: operation("addFeature", true),
    },
    "/metadata/d/{did}/{wvm}/{wvmid}/e/{eid}/{iden}/{pid}": {
      post: operation("updateWVEPMetadata", true),
    },
    "/variables/d/{did}/w/{wid}/e/{eid}/variables": { post: operation("setVariables", true) },
    "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/featurescript": {
      post: operation("evalFeatureScript", true),
    },
    "/documents/{did}/workspaces/{wid}/merge": { post: operation("mergeIntoWorkspace", true) },
    "/documents/{did}/w/{wid}/restore/{vm}/{vmid}": { post: operation("restoreFromHistory", true) },
  },
};

const spec: typeof standInSpec = pageCopy
  ? JSON.parse(NodeFS.readFileSync(NodePath.join(pageCopy, "openapi.json"), "utf8"))
  : standInSpec;

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", "x-api-version": "v17", ...init.headers },
  });

/** A local Onshape on its own empty profile. Scenarios replace `answer` and the page as they need. */
const makeOnshape = Effect.fn("harness.makeOnshape")(function* (name: string) {
  const session = Electron.session.fromPartition(`harness-${name}`);
  const onshape = {
    session,
    requests: [] as Array<SeenRequest>,
    pageLoads: 0,
    spec: spec as unknown,
    answer: (_request: SeenRequest): Response | Promise<Response> => json({ ok: true }),
    servePage: () =>
      new Response(
        NodeFS.readFileSync(
          pageCopy
            ? NodePath.join(pageCopy, "index.html")
            : NodePath.join(import.meta.dirname, "explorer-page.html"),
        ),
        { headers: { "content-type": "text/html" } },
      ),
    page: undefined as (() => Response) | undefined,
    /** Answers for single addresses the page needs. */
    special: {} as Record<string, () => Response | Promise<Response>>,
  };
  const servePage = (pathname: string) => {
    const special = onshape.special[pathname];
    if (special) return special();
    if (pathname === "/glassworks/explorer/") {
      onshape.pageLoads++;
      if (onshape.page) return onshape.page();
      return onshape.servePage();
    }
    if (pathname === "/api/openapi") {
      return json(onshape.spec);
    }
    if (pageCopy && pathname.endsWith(".js")) {
      const script = NodePath.join(pageCopy, NodePath.basename(pathname));
      return new Response(NodeFS.readFileSync(script), {
        headers: { "content-type": "application/javascript" },
      });
    }
    return new Response(null, { status: 204 });
  };
  session.protocol.handle("https", async (request) => {
    const url = new URL(request.url);
    if (url.origin !== ORIGIN) return new Response(null, { status: 204 });
    if (
      !/^\/api\/v\d+\/(documents|partstudios|variables|assemblies|metadata)\//.test(url.pathname)
    ) {
      return servePage(url.pathname);
    }
    const seen = {
      method: request.method,
      path: url.pathname + url.search,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    };
    onshape.requests.push(seen);
    return onshape.answer(seen);
  });
  yield* Effect.promise(() =>
    session.cookies.set({ url: ORIGIN, name: "XSRF-TOKEN", value: "token-1", secure: true }),
  );
  return onshape;
});
type Onshape = Effect.Success<ReturnType<typeof makeOnshape>>;

const explorerWindow = (onshape: Onshape) => {
  const contents = Electron.webContents
    .getAllWebContents()
    .find((candidate) => candidate.session === onshape.session);
  return (contents && Electron.BrowserWindow.fromWebContents(contents)) ?? undefined;
};

/** Never answers, and says when Onshape has the request. */
const hold = (onshape: Onshape) => {
  const received = Deferred.makeUnsafe<void>();
  onshape.answer = () => {
    Deferred.doneUnsafe(received, Exit.void);
    return new Promise<Response>(() => {});
  };
  return Deferred.await(received);
};

const settle = (effect: ReturnType<OnshapeExplorer.OnshapeExplorer["call"]>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) =>
      Result.isSuccess(result)
        ? result.success
        : {
            error: result.failure._tag,
            ...("maybeSent" in result.failure ? { maybeSent: result.failure.maybeSent } : {}),
            ...("reason" in result.failure ? { reason: result.failure.reason } : {}),
            ...("retryAfterSeconds" in result.failure
              ? { retryAfterSeconds: result.failure.retryAfterSeconds }
              : {}),
            ...("actual" in result.failure ? { actual: result.failure.actual } : {}),
          },
    ),
  );

const apply = (
  method: OnshapeExplorer.ApplyCall["method"],
  path: string,
  body?: OnshapeExplorer.ApplyCall["body"],
): OnshapeExplorer.ApplyCall => ({
  route: "apply",
  accountId: OnshapeUserId.make("f".repeat(24)),
  method,
  path,
  ...(body === undefined ? {} : { body }),
});
const ADD = apply("POST", `${STUDIO}/features`, { feature: { name: "Extrude 1" } });
const READ = apply("GET", `${STUDIO}/features`);

const AWKWARD_JSON =
  '{"__proto__":{"a":1},"n":0.012700000000000001,"s":"  é \\u0000 `${x}` </script>","list":[null,true]}';
const AWKWARD_BODY = JSON.parse(AWKWARD_JSON) as OnshapeExplorer.ApplyCall["body"];

type ScenarioError = OnshapeError | ElectronWindow.ElectronWindowCreateError;
interface Tools {
  readonly onshape: Onshape;
  readonly explorer: OnshapeExplorer.OnshapeExplorer;
  readonly main: Electron.BrowserWindow;
  /** What the owner does when the sign-in ends. */
  readonly end: Effect.Effect<void>;
}

const summary = (onshape: Onshape) =>
  onshape.requests.map(({ method, path }) => `${method} ${path}`);

/** One write that something interrupts after Onshape received it, then a read. */
const lostWrite = (disturb: (window: Electron.BrowserWindow) => void) =>
  Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const received = hold(onshape);
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* received;
    const window = explorerWindow(onshape)!;
    const { id } = window;
    disturb(window);
    const outcome = yield* Fiber.join(write);
    onshape.answer = () => json({ features: [] });
    const next = yield* settle(explorer.call(READ));
    return { outcome, next, sent: summary(onshape), newPage: explorerWindow(onshape)?.id !== id };
  });

const answered = (answer: (request: SeenRequest) => Response, call = ADD, next = READ) =>
  Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    onshape.answer = answer;
    const first = yield* settle(explorer.call(call));
    onshape.answer = () => json({ ok: true });
    const second = yield* settle(explorer.call(next));
    return { first, second, sent: summary(onshape) };
  });

const refused = (call: OnshapeExplorer.ApplyCall) =>
  Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const outcome = yield* settle(explorer.call(call));
    return { outcome, sent: summary(onshape), pageLoads: onshape.pageLoads };
  });

const SPEC = "/api/openapi";
const SCRIPT = "/glassworks/static/js/main.js";
/** The page itself loads, and something it needs to start does not. */
const refusedPart = (address: string, refusal: () => Response) =>
  Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    onshape.special[address] = refusal;
    if (address === SCRIPT) {
      onshape.page = () =>
        new Response(`<script src="${SCRIPT}"></script>`, {
          headers: { "content-type": "text/html" },
        });
    }
    const outcomes = yield* Effect.forEach([READ, ADD], (call) => settle(explorer.call(call)), {
      concurrency: "unbounded",
    });
    return { outcomes, sent: summary(onshape), pageLoads: onshape.pageLoads };
  });
const challenge = () =>
  new Response("<p>Checking</p>", {
    status: 202,
    headers: { "content-type": "text/html", "x-amzn-waf-action": "challenge" },
  });

/** Makes the page a challenge that never finishes loading. */
const hangChallenge = (onshape: Onshape) => {
  onshape.special["/challenge.js"] = () => new Promise<Response>(() => {});
  onshape.page = () =>
    new Response(`<p>Checking</p><script src="/challenge.js"></script>`, {
      status: 202,
      headers: { "content-type": "text/html", "x-amzn-waf-action": "challenge" },
    });
};

/** The main window closes when the page has loaded and is still starting. */
const mainClosesWhileStarting = (shown: boolean) =>
  Effect.fnUntraced(function* ({ onshape, explorer, main }: Tools) {
    const asked = Deferred.makeUnsafe<void>();
    const release = Promise.withResolvers<void>();
    onshape.special[SPEC] = () => {
      Deferred.doneUnsafe(asked, Exit.void);
      // The real page asks twice, and a response can be read only once.
      return release.promise.then(() => json(onshape.spec));
    };
    if (shown) yield* explorer.show;
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(asked);
    // Real time, so that the call is waiting in the page by now.
    yield* TestClock.withLive(Effect.sleep("300 millis"));
    main.destroy();
    const openAfter = explorerWindow(onshape) !== undefined;
    release.resolve();
    return { outcome: yield* Fiber.join(write), sent: summary(onshape), openAfter };
  });

/** Onshape limits a call that has an allowance of its own. */
const limitedAlone = (call: OnshapeExplorer.ApplyCall) =>
  Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    onshape.answer = () => json({}, { status: 429 });
    const first = yield* settle(explorer.call(call));
    onshape.answer = () => json({ ok: true });
    const second = yield* settle(explorer.call(call));
    const add = yield* settle(explorer.call(ADD));
    const discard = yield* settle(
      explorer.call(apply("DELETE", `/documents/d/${DID}/workspaces/${WID}`)),
    );
    return { first, second, add, discard, sent: summary(onshape) };
  });

const scenarios = {
  everyAllowedCall: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const calls = [
      apply("GET", `/documents/d/${DID}/workspaces`),
      apply("POST", `/documents/d/${DID}/workspaces`, { name: "b", workspaceId: WID }),
      apply("DELETE", `/documents/d/${DID}/workspaces/${WID}`),
      apply("GET", `/documents/d/${DID}/w/${WID}/currentmicroversion`),
      READ,
      ADD,
      apply("POST", `${STUDIO}/features/updates`, { features: [] }),
      apply("POST", `${STUDIO}/features/rollback`, { rollbackIndex: 0 }),
      apply("POST", `/assemblies/d/${DID}/w/${WID}/e/${EID}/transformedinstances`, {
        transformGroups: [],
      }),
      apply("POST", `/assemblies/d/${DID}/w/${WID}/e/${EID}/features`, { feature: {} }),
      apply("POST", `/metadata/d/${DID}/w/${WID}/e/${EID}/p/${encodeURIComponent("J/H+D")}`, {
        properties: [],
      }),
      apply("POST", TABLE, [{ name: "width", type: "LENGTH", expression: "50 mm" }]),
      apply("POST", `${STUDIO}/features/featureid/${encodeURIComponent("Fa/b+c_0")}`, {
        feature: {},
      }),
      apply("DELETE", `${STUDIO}/features/featureid/${encodeURIComponent("Fa/b+c_0")}`),
      apply("POST", `${STUDIO}/featurescript`, { script: "x" }),
      apply("POST", `/documents/${DID}/workspaces/${WID}/merge`, { type: "workspace", id: WID }),
      apply("POST", `/documents/${DID}/w/${WID}/restore/m/${EID}`, {}),
    ];
    const outcomes = yield* Effect.forEach(calls, (call) => settle(explorer.call(call)));
    return { outcomes, sent: summary(onshape), pageLoads: onshape.pageLoads };
  }),
  bodyAndHeaders: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(apply("POST", `${STUDIO}/features`, AWKWARD_BODY)));
    return { expected: AWKWARD_JSON, request: onshape.requests[0] };
  }),
  emptyAnswer: answered(
    () => new Response(null, { status: 200 }),
    apply("DELETE", `/documents/d/${DID}/workspaces/${WID}`),
  ),

  queryRefused: refused({ ...READ, query: { rollbackBarIndex: "1" } }),
  otherPathRefused: refused(apply("DELETE", `/documents/${DID}`)),
  otherMethodRefused: refused(apply("DELETE", `${STUDIO}/features`)),
  versionWorkspaceRefused: refused(
    apply("GET", `/partstudios/d/${DID}/v/${WID}/e/${EID}/features`),
  ),
  badIdRefused: refused(apply("DELETE", `/documents/d/${DID}/workspaces/${WID}%2Fx`)),
  encodedIdRefused: refused(
    apply("POST", `${STUDIO}/features`.replace("/d/d", "/d/%64"), { feature: {} }),
  ),
  encodedWorkspaceRefused: refused(
    apply("POST", `${STUDIO}/features`.replace("/w/", "/%77/"), { feature: {} }),
  ),
  oddIdsRefused: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const ids = ["x/..;/..;/y", "x\\..\\y", "%2e%2e", "a b", "é"];
    const outcomes = yield* Effect.forEach(ids, (id) =>
      settle(
        explorer.call(apply("DELETE", `${STUDIO}/features/featureid/${encodeURIComponent(id)}`)),
      ),
    );
    return { outcomes, sent: summary(onshape) };
  }),
  climbingInsideIdRefused: refused(
    apply("DELETE", `${STUDIO}/features/featureid/${encodeURIComponent("a/../../b")}`),
  ),
  climbingIdRefused: refused(apply("DELETE", `${STUDIO}/features/featureid/%2e%2e`)),
  missingBodyRefused: refused(apply("POST", `/documents/${DID}/workspaces/${WID}/merge`)),
  listElsewhereRefused: refused(apply("POST", `${STUDIO}/features`, [{ feature: {} }])),
  tableWithoutListRefused: refused(apply("POST", TABLE, { name: "width" })),
  unexpectedBodyRefused: refused(
    apply("DELETE", `/documents/d/${DID}/workspaces/${WID}`, { force: true }),
  ),

  otherVersion: Effect.fnUntraced(function* (tools: Tools) {
    tools.onshape.spec = { ...spec, servers: [{ url: `${ORIGIN}/api/v18` }] };
    return yield* refused(ADD)(tools);
  }),
  otherHost: Effect.fnUntraced(function* (tools: Tools) {
    tools.onshape.spec = { ...spec, servers: [{ url: "https://other.example/api/v17" }] };
    return yield* refused(ADD)(tools);
  }),
  movedOperation: Effect.fnUntraced(function* (tools: Tools) {
    // The client prefers an address given for one path over the selected server.
    const template = "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/features";
    tools.onshape.spec = {
      ...spec,
      paths: {
        ...spec.paths,
        [template]: { ...spec.paths[template], servers: [{ url: `${ORIGIN}/api/v18` }] },
      },
    };
    return yield* refused(ADD)(tools);
  }),
  pageWithoutClient: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const loaded = Deferred.makeUnsafe<void>();
    onshape.page = () => {
      Deferred.doneUnsafe(loaded, Exit.void);
      return new Response("<p>Down for maintenance</p>", {
        headers: { "content-type": "text/html" },
      });
    };
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(loaded);
    yield* TestClock.adjust("30 seconds");
    const outcome = yield* Fiber.join(write);
    return { outcome, sent: summary(onshape), windowOpen: explorerWindow(onshape) !== undefined };
  }),
  challengedPage: Effect.fnUntraced(function* (tools: Tools) {
    tools.onshape.page = () =>
      new Response("<p>Checking</p>", { status: 405, headers: { "content-type": "text/html" } });
    return yield* refused(ADD)(tools);
  }),
  challengeReloads: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    onshape.page = () =>
      new Response("<script>location.reload()</script>", {
        status: 202,
        headers: { "content-type": "text/html", "x-amzn-waf-action": "challenge" },
      });
    const outcomes = yield* Effect.forEach([ADD, ADD], (call) => settle(explorer.call(call)), {
      concurrency: "unbounded",
    });
    return { outcomes, sent: summary(onshape) };
  }),
  challengeShown: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    onshape.page = challenge;
    yield* explorer.show;
    const outcome = yield* settle(explorer.call(ADD));
    return { outcome, sent: summary(onshape), visible: explorerWindow(onshape)?.isVisible() };
  }),
  challengeHangs: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    hangChallenge(onshape);
    const outcomes = yield* Effect.forEach([READ, ADD], (call) => settle(explorer.call(call)), {
      concurrency: "unbounded",
    });
    return { outcomes, sent: summary(onshape), pageLoads: onshape.pageLoads };
  }),
  challengeHangsShown: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    hangChallenge(onshape);
    yield* explorer.show;
    return { visible: explorerWindow(onshape)?.isVisible() };
  }),
  reloadsIntoChallenge: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(READ));
    const { webContents } = explorerWindow(onshape)!;
    hangChallenge(onshape);
    const arrived = Deferred.makeUnsafe<void>();
    webContents.once("did-navigate", () => Deferred.doneUnsafe(arrived, Exit.void));
    yield* Effect.callback<void>((resume) => {
      webContents.once("did-start-navigation", () => resume(Effect.void));
      webContents.reload();
    });
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(arrived);
    yield* TestClock.adjust("30 seconds");
    const outcomes = [yield* Fiber.join(write), yield* settle(explorer.call(ADD))];
    return { outcomes, sent: summary(onshape), pageLoads: onshape.pageLoads };
  }),
  offlinePage: Effect.fnUntraced(function* (tools: Tools) {
    tools.onshape.page = () => Response.error();
    return yield* refused(ADD)(tools);
  }),
  limitedSpec: refusedPart(SPEC, () => json({}, { status: 429 })),
  challengedSpec: refusedPart(SPEC, challenge),
  limitedScript: refusedPart(SCRIPT, () => new Response("", { status: 429 })),
  challengedScript: refusedPart(SCRIPT, challenge),
  missingSpec: refusedPart(SPEC, () => new Response("", { status: 404 })),
  brokenPage: Effect.fnUntraced(function* (tools: Tools) {
    tools.onshape.page = () => new Response("oops", { status: 503 });
    return yield* refused(ADD)(tools);
  }),
  savedKey: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(READ));
    yield* Effect.promise(() =>
      explorerWindow(onshape)!.webContents.executeJavaScript(
        `localStorage.setItem("authorized", '{"BasicAuth":{"value":{"username":"k","password":"s"}}}')`,
      ),
    );
    const outcome = yield* settle(explorer.call(ADD));
    return { outcome, sent: summary(onshape) };
  }),

  keyInUse: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(READ));
    // As typed into the page's own dialog, which does not have to save it.
    const saved = yield* Effect.promise(() =>
      explorerWindow(onshape)!.webContents.executeJavaScript(`
        (${findPageClient.toString()})().authActions.authorize({ BasicAuth: {
          name: "BasicAuth",
          schema: { type: "http", scheme: "basic" },
          value: { username: "k", password: "s" },
        } });
        localStorage.getItem("authorized")`),
    );
    const outcome = yield* settle(explorer.call(ADD));
    return { saved, outcome, sent: summary(onshape) };
  }),

  closedDuringWrite: lostWrite((window) => window.close()),
  reloadedDuringWrite: lostWrite((window) => window.webContents.reload()),
  // The page refuses to go there, so it stays, with its request still open.
  navigatedDuringWrite: lostWrite(
    (window) => void window.webContents.executeJavaScript(`location.href = "/documents"`),
  ),
  crashedDuringWrite: lostWrite((window) => window.webContents.forcefullyCrashRenderer()),
  writeTimedOut: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const received = hold(onshape);
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* received;
    const { id } = explorerWindow(onshape)!;
    yield* TestClock.adjust("2 minutes");
    const outcome = yield* Fiber.join(write);
    onshape.answer = () => json({ features: [] });
    const next = yield* settle(explorer.call(READ));
    return { outcome, next, sent: summary(onshape), newPage: explorerWindow(onshape)?.id !== id };
  }),
  redirectedWrite: answered(({ path }) =>
    path.endsWith("/features")
      ? new Response(null, { status: 307, headers: { location: `${path}/elsewhere` } })
      : json({ ok: true }),
  ),
  changedWhileWaiting: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const answer = Promise.withResolvers<Response>();
    const received = Deferred.makeUnsafe<void>();
    onshape.answer = () => {
      Deferred.doneUnsafe(received, Exit.void);
      return answer.promise;
    };
    const first = yield* Effect.forkChild(settle(explorer.call(READ)));
    yield* Deferred.await(received);
    const call = { ...apply("POST", `${STUDIO}/features`, { name: "checked" }) };
    const second = yield* Effect.forkChild(settle(explorer.call(call)));
    yield* Effect.yieldNow;
    Object.assign(call, { method: "GET", body: { name: "changed" } });
    onshape.answer = () => json({ ok: true });
    answer.resolve(json({ ok: true }));
    yield* Fiber.join(first);
    const outcome = yield* Fiber.join(second);
    return { outcome, sent: summary(onshape), body: onshape.requests.at(-1)?.body };
  }),
  connectionLost: answered(() => Response.error()),
  serverError: answered(() => json({ message: "oops" }, { status: 500 })),
  unreadableAnswer: answered(
    () => new Response("<p>hello</p>", { headers: { "content-type": "text/html" } }),
  ),
  rejected: answered(() => json({ message: "Bad expression" }, { status: 400 })),
  forbidden: answered(() => json({ message: "No access" }, { status: 403 })),
  signedOut: answered(() => json({ message: "Unauthenticated" }, { status: 401 })),
  limitedWithTime: Effect.fnUntraced(function* (tools: Tools) {
    const limited = yield* answered(
      () => json({}, { status: 429, headers: { "retry-after": "90" } }),
      ADD,
      ADD,
    )(tools);
    // Asking again must not extend the wait.
    yield* TestClock.adjust("89500 millis");
    yield* settle(tools.explorer.call(ADD));
    yield* TestClock.adjust("500 millis");
    return { ...limited, afterWait: yield* settle(tools.explorer.call(ADD)) };
  }),
  limitedWhileOthersWait: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    onshape.answer = () => json({}, { status: 429, headers: { "retry-after": "0" } });
    const outcomes = yield* Effect.forEach([ADD, ADD, ADD], (call) => settle(explorer.call(call)), {
      concurrency: "unbounded",
    });
    return { outcomes, sent: summary(onshape) };
  }),
  limitedWithoutTime: answered(() => json({}, { status: 402 })),
  limitedFeatureScript: limitedAlone(apply("POST", `${STUDIO}/featurescript`, { script: "x" })),
  limitedFeatureList: limitedAlone(READ),
  limitedFeatureDelete: answered(
    () => json({}, { status: 429 }),
    apply("DELETE", `${STUDIO}/features/featureid/Fa`),
    apply("DELETE", `${STUDIO}/features/featureid/Fb`),
  ),
  challengedFeatureScript: answered(
    () => new Response("", { status: 202, headers: { "x-amzn-waf-action": "challenge" } }),
    apply("POST", `${STUDIO}/featurescript`, { script: "x" }),
  ),
  blocked: answered(
    () => new Response("<p>403</p>", { status: 403, headers: { "content-type": "text/html" } }),
  ),
  challenged: answered(
    () => new Response("", { status: 202, headers: { "x-amzn-waf-action": "challenge" } }),
  ),

  crashedWhileIdle: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(READ));
    const { webContents } = explorerWindow(onshape)!;
    yield* Effect.callback<void>((resume) => {
      webContents.once("destroyed", () => resume(Effect.void));
      webContents.forcefullyCrashRenderer();
    });
    return yield* settle(explorer.call(READ));
  }),
  concurrentCalls: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    let active = 0;
    let most = 0;
    onshape.answer = async () => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return json({});
    };
    const names = ["one", "two", "three"];
    yield* Effect.forEach(
      names,
      (name) => explorer.call(apply("POST", `${STUDIO}/features`, { name })),
      { concurrency: "unbounded" },
    );
    return { most, bodies: onshape.requests.map((request) => request.body) };
  }),
  cancelledWrite: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    const answer = Promise.withResolvers<Response>();
    const received = Deferred.makeUnsafe<void>();
    onshape.answer = () => {
      Deferred.doneUnsafe(received, Exit.void);
      return answer.promise;
    };
    const write = yield* Effect.forkChild(explorer.call(ADD));
    yield* Deferred.await(received);
    const queued = yield* Effect.forkChild(explorer.call(READ));
    const cancelled = yield* Effect.forkChild(Fiber.interrupt(write));
    // Real time, so that a read sent too early would have arrived.
    yield* TestClock.withLive(Effect.sleep("500 millis"));
    const whilePending = summary(onshape);
    onshape.answer = () => json({});
    answer.resolve(json({}));
    yield* Fiber.join(cancelled);
    yield* Fiber.join(queued);
    return { whilePending, sent: summary(onshape) };
  }),

  signInEnds: Effect.fnUntraced(function* ({ onshape, explorer, end }: Tools) {
    const received = hold(onshape);
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* received;
    const waiting = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Effect.yieldNow;
    yield* end;
    const outcomes = [yield* Fiber.join(write), yield* Fiber.join(waiting)];
    outcomes.push(yield* settle(explorer.call(ADD)));
    return {
      outcomes,
      sent: summary(onshape),
      pageLoads: onshape.pageLoads,
      windowOpen: explorerWindow(onshape) !== undefined,
    };
  }),
  signInEndsWhileLoading: Effect.fnUntraced(function* ({ onshape, explorer, end }: Tools) {
    const loading = Deferred.makeUnsafe<void>();
    onshape.page = () => {
      Deferred.doneUnsafe(loading, Exit.void);
      return new Response("<p>Loading</p>", { headers: { "content-type": "text/html" } });
    };
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(loading);
    yield* end;
    const outcome = yield* Fiber.join(write);
    return { outcome, sent: summary(onshape), windowOpen: explorerWindow(onshape) !== undefined };
  }),

  idlePageCloses: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(READ));
    const open = [explorerWindow(onshape)?.isVisible()];
    yield* TestClock.adjust("119 seconds");
    open.push(explorerWindow(onshape)?.isVisible());
    yield* TestClock.adjust("1 second");
    open.push(explorerWindow(onshape)?.isVisible());
    const next = yield* settle(explorer.call(READ));
    return { open, next, pageLoads: onshape.pageLoads };
  }),
  navigatedWhileIdle: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* settle(explorer.call(READ));
    const { webContents } = explorerWindow(onshape)!;
    yield* Effect.callback<void>((resume) => {
      webContents.once("will-navigate", () => resume(Effect.void));
      void webContents.executeJavaScript(`location.href = "?elsewhere"`);
    });
    const next = yield* settle(explorer.call(READ));
    return { next, url: webContents.getURL(), pageLoads: onshape.pageLoads };
  }),
  shownPageStays: Effect.fnUntraced(function* ({ onshape, explorer }: Tools) {
    yield* explorer.show;
    yield* settle(explorer.call(READ));
    yield* TestClock.adjust("1 hour");
    const window = explorerWindow(onshape)!;
    const visible = window.isVisible();
    yield* Effect.callback<void>((resume) => {
      window.once("closed", () => resume(Effect.void));
      window.close();
    });
    const next = yield* settle(explorer.call(READ));
    return {
      visible,
      next,
      visibleAfter: explorerWindow(onshape)?.isVisible(),
      pageLoads: onshape.pageLoads,
    };
  }),
  mainWindowCloses: Effect.fnUntraced(function* ({ onshape, explorer, main }: Tools) {
    const received = Deferred.makeUnsafe<void>();
    const answer = Promise.withResolvers<Response>();
    onshape.answer = () => {
      Deferred.doneUnsafe(received, Exit.void);
      return answer.promise;
    };
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(received);
    const waiting = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Effect.yieldNow;
    main.destroy();
    const openDuringWrite = explorerWindow(onshape) !== undefined;
    answer.resolve(json({ ok: true }));
    const outcome = yield* Fiber.join(write);
    return {
      openDuringWrite,
      outcome,
      waiting: yield* Fiber.join(waiting),
      sent: summary(onshape),
      pageLoads: onshape.pageLoads,
      openAfter: explorerWindow(onshape) !== undefined,
    };
  }),
  mainWindowClosesDuringLastWrite: Effect.fnUntraced(function* ({
    onshape,
    explorer,
    main,
  }: Tools) {
    const received = Deferred.makeUnsafe<void>();
    const answer = Promise.withResolvers<Response>();
    onshape.answer = () => {
      Deferred.doneUnsafe(received, Exit.void);
      return answer.promise;
    };
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(received);
    main.destroy();
    answer.resolve(json({ ok: true }));
    const outcome = yield* Fiber.join(write);
    return { outcome, openAfter: explorerWindow(onshape) !== undefined };
  }),
  mainWindowClosesWhileIdle: Effect.fnUntraced(function* ({ onshape, explorer, main }: Tools) {
    yield* settle(explorer.call(READ));
    const openBefore = explorerWindow(onshape) !== undefined;
    main.destroy();
    return { openBefore, openAfter: explorerWindow(onshape) !== undefined };
  }),
  mainWindowClosesWhileStarting: mainClosesWhileStarting(false),
  mainWindowClosesWhileStartingShown: mainClosesWhileStarting(true),
  mainWindowClosesWhileLoadHangs: Effect.fnUntraced(function* ({ onshape, explorer, main }: Tools) {
    const asked = Deferred.makeUnsafe<void>();
    onshape.special["/glassworks/explorer/"] = () => {
      Deferred.doneUnsafe(asked, Exit.void);
      return new Promise<Response>(() => {});
    };
    const write = yield* Effect.forkChild(settle(explorer.call(ADD)));
    yield* Deferred.await(asked);
    main.destroy();
    const openAfter = explorerWindow(onshape) !== undefined;
    return { outcome: yield* Fiber.join(write), sent: summary(onshape), openAfter };
  }),
  mainWindowClosesWhileLoading: Effect.fnUntraced(function* ({ onshape, explorer, main }: Tools) {
    const servePage = onshape.servePage;
    onshape.page = () => {
      main.destroy();
      return servePage();
    };
    const outcome = yield* settle(explorer.call(ADD));
    return { outcome, sent: summary(onshape), openAfter: explorerWindow(onshape) !== undefined };
  }),
} satisfies Record<string, (tools: Tools) => Effect.Effect<unknown, ScenarioError>>;

export type Observations = {
  readonly [Name in keyof typeof scenarios]: Effect.Success<ReturnType<(typeof scenarios)[Name]>>;
};

const run = (name: string, scenario: (tools: Tools) => Effect.Effect<unknown, ScenarioError>) =>
  Effect.gen(function* () {
    const onshape = yield* makeOnshape(name);
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const main = yield* Effect.acquireRelease(electronWindow.create({ show: false }), (window) =>
      Effect.sync(() => window.destroy()),
    );
    yield* electronWindow.setMain(main);
    const signIn = yield* Scope.fork(yield* Effect.scope);
    const explorer = yield* OnshapeExplorer.make(onshape.session, OnshapeGate.make().guard).pipe(
      Scope.provide(signIn),
    );
    const end = Scope.close(signIn, Exit.void);
    return yield* scenario({ onshape, explorer, main, end });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestClock.layer(),
        ElectronWindow.layer,
        // On macOS the app stays when its windows close, so nothing would be left to test.
        Layer.succeed(HostProcess.Platform, "linux"),
      ),
    ),
  );

Electron.app.on("window-all-closed", () => {});
void Electron.app.whenReady().then(async () => {
  const observations: Record<string, unknown> = {};
  for (const [name, scenario] of Object.entries(scenarios)) {
    const exit = await Effect.runPromiseExit(run(name, scenario));
    observations[name] = Exit.isSuccess(exit) ? exit.value : { failed: String(exit.cause) };
  }
  process.stdout.write(`\nOBSERVATIONS ${JSON.stringify(observations)}\n`, () =>
    Electron.app.exit(0),
  );
});
