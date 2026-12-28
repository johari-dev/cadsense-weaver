// oxlint-disable effecttsgo/node-builtin-import -- part of the main script of a bare Electron process
/** A local cad.onshape.com, and any other site the scenarios need, behind one TLS port. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";

export const DID = "d".repeat(24);
export const WID = "a".repeat(24);
export const EID = "e".repeat(24);
export const MID = "b".repeat(24);
export const USERS = { ada: "1".repeat(24), bob: "2".repeat(24) } as const;
export type User = keyof typeof USERS;

export interface SeenRequest {
  readonly method: string;
  readonly host: string;
  readonly url: string;
  readonly signedIn: boolean;
}
export type Reply = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) => void | Promise<void>;

const EXPLORER_PAGE = NodePath.join(import.meta.dirname, "../explorer/testing/explorer-page.html");
const operation = (operationId: string, withBody = false) => ({
  operationId,
  ...(withBody
    ? { requestBody: { content: { "application/json;charset=UTF-8; qs=0.09": {} } } }
    : {}),
});
const EXPLORER_SPEC = {
  servers: [{ url: "https://cad.onshape.com/api/v17" }],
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
  },
};

const SIGN_IN_PAGE = `<h1>Sign in</h1><script type="module">
  let person = null;
  while (person === null) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    person = await (await fetch("/person")).json();
  }
  await fetch("/sign-in-as", { method: "POST", body: person });
  location = "/documents";
</script>`;

/** One empty page. */
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

/** Sign-ins outlive the app, as on the real site, so they live in a file the runs share. */
export const start = async (options: {
  readonly port: number;
  readonly key: string;
  readonly cert: string;
  readonly sessionsFile: string;
  /** Whether a sign-in's cookie values stop working once the app has restarted with a newer one. */
  readonly refuseOldValues: boolean;
  /** Whoever is at the computer. The sign-in page asks until someone is, and signs them in. */
  readonly signInAs?: () => User | undefined;
  /** Answers the signed-in user's API calls, instead of only repeating what was asked. */
  readonly api?: (path: string, ...reply: Parameters<Reply>) => Promise<void>;
}) => {
  const sessions: Record<string, User> = NodeFS.existsSync(options.sessionsFile)
    ? JSON.parse(NodeFS.readFileSync(options.sessionsFile, "utf8"))
    : {};
  const saveSessions = () => NodeFS.writeFileSync(options.sessionsFile, JSON.stringify(sessions));
  const seen: Array<SeenRequest> = [];
  /** Answers for API paths, instead of the ordinary ones. For what the page loads, only a delay. */
  const replies = new Map<string, Reply>();
  /** The newest cookie value of every sign-in, which outlives the app too. */
  const valuesFile = `${options.sessionsFile}.values`;
  const newest: Record<string, number> = NodeFS.existsSync(valuesFile)
    ? JSON.parse(NodeFS.readFileSync(valuesFile, "utf8"))
    : {};
  const oldestAccepted = options.refuseOldValues ? { ...newest } : {};
  let answers = Math.max(0, ...Object.values(newest));

  const json = (
    response: NodeHttp.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string | ReadonlyArray<string>> = {},
  ) => {
    response.writeHead(status, {
      "content-type": "application/json;charset=utf-8",
      "x-api-version": "v17",
      "x-rate-limit-remaining": "99",
      ...headers,
    } as NodeHttp.OutgoingHttpHeaders);
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const issue = (sid: string) => {
    newest[sid] = ++answers;
    NodeFS.writeFileSync(valuesFile, JSON.stringify(newest));
    return `${sid}.${answers}`;
  };
  const cookies = (sid: string) => [
    // The real site replaces the cookie with every answer and accepts older values for hours. It does not
    // give it a lifetime, but must not be able to make Chromium store it by doing so.
    `on=${issue(sid)}; Domain=.onshape.com; Path=/; Secure; HttpOnly; Max-Age=86400`,
    "XSRF-TOKEN=x; Path=/; Secure",
    "_u=u; Path=/; Secure; HttpOnly",
  ];

  const sidOf = (request: NodeHttp.IncomingMessage) => {
    const [, sid = "", value] =
      /(?:^|; )on=([^.;]+)\.(\d+)/.exec(request.headers.cookie ?? "") ?? [];
    return value === undefined || Number(value) < (oldestAccepted[sid] ?? 0) ? undefined : sid;
  };

  const userOf = (request: NodeHttp.IncomingMessage) => sessions[sidOf(request) ?? ""];

  const server = NodeHttps.createServer(
    { key: NodeFS.readFileSync(options.key), cert: NodeFS.readFileSync(options.cert) },
    async (request, response) => {
      const host = request.headers.host ?? "";
      const url = request.url ?? "";
      const sid = sidOf(request);
      const user = userOf(request);
      seen.push({ method: request.method ?? "", host, url, signedIn: sid !== undefined });
      const page = (body: string) => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(`<!doctype html><title>${host}${url}</title>${body}`);
      };
      if (url.endsWith(".pdf")) {
        response.writeHead(200, { "content-type": "application/pdf" });
        return response.end(PDF);
      }
      if (host !== "cad.onshape.com") return page("another site");
      if (url === "/glassworks/explorer/") {
        response.writeHead(200, { "content-type": "text/html" });
        return response.end(NodeFS.readFileSync(EXPLORER_PAGE));
      }
      if (url === "/api/openapi") {
        await replies.get(url)?.(request, response);
        return json(response, 200, EXPLORER_SPEC);
      }
      if (url === "/sign-in-as" && request.method === "POST") {
        let name = "";
        for await (const chunk of request) name += String(chunk);
        const fresh = `secret${NodeCrypto.randomUUID().replaceAll("-", "")}`;
        sessions[fresh] = name as User;
        saveSessions();
        return json(response, 200, {}, { "set-cookie": cookies(fresh) });
      }
      if (url === "/person") return json(response, 200, options.signInAs?.() ?? null);
      if (url === "/signin" && options.signInAs !== undefined) return page(SIGN_IN_PAGE);
      if (!url.startsWith("/api/")) return page('<iframe src="https://other.example/"></iframe>');
      const path = url.slice("/api/v17".length).split("?")[0]!;
      const reply = replies.get(path);
      if (reply !== undefined) return reply(request, response);
      if (path === "/users/sessioninfo") {
        return user === undefined
          ? json(response, 204, undefined)
          : json(
              response,
              200,
              { id: USERS[user], name: user, email: "private@example.com" },
              { "set-cookie": cookies(sid!) },
            );
      }
      if (user !== undefined && options.api !== undefined) {
        return options.api(path, request, response);
      }
      return user === undefined
        ? json(response, 401, { message: "Unauthenticated API request", status: 401 })
        : json(response, 200, { read: path, by: user }, { "set-cookie": cookies(sid!) });
    },
  );
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  await listen();

  return {
    /** Let the OS choose an unused port at listen time when the caller requests port zero. */
    get port() {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("The local site is not listening");
      return address.port;
    },
    seen,
    replies,
    json,
    /** Who sent this request. */
    userOf,
    /** The cookies an answer to this request would set, as whoever sent it. */
    cookiesFor: (request: NodeHttp.IncomingMessage) => cookies(sidOf(request) ?? ""),
    listen,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    /** Ends every sign-in on the site's side. */
    revokeAll: () => {
      for (const sid of Object.keys(sessions)) delete sessions[sid];
      saveSessions();
    },
  };
};
