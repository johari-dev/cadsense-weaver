/**
 * These functions run inside the API Explorer page, sent there as source text. They can use only their
 * arguments and the page's own globals, never anything else from this file or its imports.
 */
import type { ApplyCall, MatchedOperation } from "./allowedCalls.ts";

/** The parts of the page's client (Swagger UI's "system") that are used here. */
interface PageClient {
  readonly getConfigs: () => {
    readonly requestInterceptor: (request: object) => object | Promise<object>;
    readonly responseInterceptor: unknown;
  };
  readonly specSelectors: { readonly specJson: () => { readonly toJS: () => PageSpec } };
  readonly oas3Selectors: { readonly selectedServer: () => string | undefined };
  readonly authSelectors: { readonly authorized: () => { readonly size: number } | undefined };
  readonly fn: {
    readonly buildRequest: (options: object) => { readonly url: string; readonly method: string };
    readonly execute: (options: object) => Promise<PageClientResponse>;
  };
}

interface PageSpec {
  readonly paths?: Readonly<
    Record<
      string,
      Readonly<
        Record<
          string,
          {
            readonly operationId?: string;
            readonly requestBody?: { readonly content?: Readonly<Record<string, unknown>> };
          }
        >
      >
    >
  >;
}

interface PageClientResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly text?: string | Blob;
}

export interface PageCall extends Omit<MatchedOperation, "allowance"> {
  readonly method: ApplyCall["method"];
  readonly url: string;
  readonly server: string;
  readonly page: string;
  readonly body?: ApplyCall["body"];
}

export type PageAnswer =
  /** Nothing was sent. */
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "other-version"; readonly version: string }
  /** It was sent, and no complete answer came back. */
  | { readonly kind: "lost"; readonly reason: string }
  | {
      readonly kind: "answered";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly text: string;
    };

/** The page exports nothing, so its client is read from the props React keeps on the elements. */
export const findPageClient = (): PageClient | null => {
  interface Fiber {
    readonly memoizedProps?: { readonly getSystem?: unknown } | null;
    readonly return?: Fiber | null;
  }
  for (const element of document.querySelectorAll("#root *")) {
    for (const [key, value] of Object.entries(element)) {
      if (!key.startsWith("__reactFiber")) continue;
      for (let fiber = value as Fiber | null | undefined; fiber; fiber = fiber.return) {
        const getSystem = fiber.memoizedProps?.getSystem;
        if (typeof getSystem === "function") return getSystem() as PageClient;
      }
    }
  }
  return null;
};

/** Waits for the page to be usable. Any status but 200 is why it never will be. */
export const waitForPageClient = async (findClient: typeof findPageClient): Promise<number> => {
  while (!findClient()?.oas3Selectors.selectedServer()) {
    // Its script, and the API description its client is built from.
    for (const { name, responseStatus } of performance.getEntriesByType(
      "resource",
    ) as PerformanceResourceTiming[]) {
      const { origin, pathname } = new URL(name);
      const isNeeded =
        origin === location.origin &&
        (pathname === "/api/openapi" || pathname.startsWith("/glassworks/static/js/"));
      // Zero is a request without an answer, and 304 is one answered from the cache.
      if (isNeeded && ![0, 200, 304].includes(responseStatus)) return responseStatus;
    }
    // oxlint-disable-next-line effecttsgo/global-timers -- runs in the page, which has no Effect
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return 200;
};

/** Checks everything that must hold and sends the call in the same step, so nothing changes in between. */
export const callPageClient = async (
  findClient: typeof findPageClient,
  call: PageCall,
): Promise<PageAnswer> => {
  const refused = (reason: string): PageAnswer => ({ kind: "refused", reason });
  let response: Promise<PageClientResponse>;
  try {
    if (location.origin + location.pathname !== call.page) return refused("The page moved away.");
    const client = findClient();
    if (client === null) return refused("The page's client was not found.");

    const savedKeys: unknown = JSON.parse(localStorage.getItem("authorized") ?? "{}");
    if (client.authSelectors.authorized()?.size || Object.keys(savedKeys ?? {}).length > 0) {
      return refused("The page holds an API key. Remove it there to continue.");
    }

    const server = client.oas3Selectors.selectedServer();
    if (server !== call.server) {
      const version = /\/api\/(v\d+)$/.exec(server ?? "")?.[1];
      return version !== undefined && server === call.server.replace(/v\d+$/, version)
        ? { kind: "other-version", version }
        : refused("The page is set to another server.");
    }

    const spec = client.specSelectors.specJson().toJS();
    const operation = spec.paths?.[call.template]?.[call.method.toLowerCase()];
    if (operation?.operationId === undefined) return refused("The page does not offer this call.");
    const { requestInterceptor, responseInterceptor } = client.getConfigs();
    const options = {
      spec,
      server,
      operationId: operation.operationId,
      parameters: call.parameters,
      ...(call.body === undefined
        ? {}
        : {
            requestBody: call.body,
            requestContentType: Object.keys(operation.requestBody?.content ?? {})[0],
          }),
      // Following a redirect would send the write again, to an address nobody checked.
      requestInterceptor: async (request: object) => ({
        ...(await requestInterceptor(request)),
        redirect: "error",
      }),
      responseInterceptor,
    };

    const built = client.fn.buildRequest(options);
    const segments = (url: string) => {
      const { origin, pathname, search } = new URL(url);
      return JSON.stringify([origin, search, pathname.split("/").map(decodeURIComponent)]);
    };
    if (built.method !== call.method || segments(built.url) !== segments(call.url)) {
      return refused("The page would send a different call.");
    }
    response = client.fn.execute(options);
  } catch (error) {
    return refused(String(error));
  }

  try {
    const { status, headers, text } = await response.catch(
      (error: { readonly response?: PageClientResponse }) => {
        if (error.response) return error.response;
        throw error;
      },
    );
    return {
      kind: "answered",
      status,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, String(value)]),
      ),
      text: typeof text === "string" ? text : ((await text?.text()) ?? ""),
    };
  } catch (error) {
    return { kind: "lost", reason: String(error) };
  }
};
