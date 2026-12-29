import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { OrchestratorMcpFailure, PreviewAutomationError, type ThreadId } from "@t3tools/contracts";

import packageJson from "../../package.json" with { type: "json" };
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as CadBatches from "../cad/batch/CadBatches.ts";
import { CAD_ENABLED, CAD_HOLDS_ENABLED, CAD_PLACING_ENABLED } from "../cad/enabled.ts";
import * as CadPartAndRobot from "../cad/assembly/CadPartAndRobot.ts";
import * as CadLocalRebuilds from "../cad/local/CadLocalRebuilds.ts";
import * as CadMirror from "../cad/mirror/CadMirror.ts";
import * as CadModels from "../cad/models/CadModels.ts";
import * as CadAssemblies from "../cad/assembly/CadAssemblies.ts";
import * as CadBoughtParts from "../cad/assembly/CadBoughtParts.ts";
import * as CadPlacedDrawing from "../cad/assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "../cad/assembly/CadPlacedParts.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as CadPictures from "../cad/pictures/CadPictures.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import {
  compactAppMcpToolOutput,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@t3tools/shared/toolOutput";
import { resolveAppMcpToolId, type AppMcpToolId } from "@t3tools/shared/appMcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { CadToolkit } from "./toolkits/cad/tools.ts";
import * as CadView from "./toolkits/cad/view.ts";
import * as CadHandlers from "./toolkits/cad/handlers.ts";
import { currentVerdict, lateDrawing, previewNotice } from "./toolkits/cad/preview.ts";
import * as CadLoaded from "./toolkits/cad/loaded.ts";
import * as CadPlace from "./toolkits/cad/place.ts";
import * as CadDrive from "./toolkits/cad/drive.ts";
import * as CadMates from "./toolkits/cad/mates.ts";
import * as CadRobot from "./toolkits/cad/robot.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import { HtmlPreviewTool, HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { routineSpan } from "@t3tools/shared/observability";

const unauthorized = (presentedToken: boolean) =>
  HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid MCP credential of a running agent is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": presentedToken ? 'Bearer error="invalid_token"' : "Bearer",
      },
    },
  );

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

// The first protocol is the fallback for clients that offer an unknown version.
const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

/**
 * Effect answers 400 to a notification a sessionless protocol does not define, because it requires
 * `_meta` before it checks the method. The Go MCP SDK still sends `notifications/roots/list_changed`
 * there and closes its connection on that 400. Remove once Effect ignores undefined notifications.
 */
const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const method = request.headers["mcp-method"];
  const protocol = mcpProtocols.find(
    (candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
  );
  if (
    request.method !== "POST" ||
    protocol?.runtime._tag !== "Stateless" ||
    !method?.startsWith("notifications/") ||
    protocol.clientRpcs.requests.has(method)
  ) {
    return false;
  }
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return (
    Predicate.isReadonlyObject(message) &&
    message.jsonrpc === "2.0" &&
    message.method === method &&
    !Predicate.hasProperty(message, "id")
  );
});

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const isPreviewLines = Schema.is(Schema.Array(Schema.String));
const isInputRequired = Schema.is(McpSchema.InputRequired);

/** Which tools an agent of a thread has loaded from the start, where Claude Code would have it look them up. */
export type LoadedTools<R> = Effect.Effect<
  (threadId: ThreadId) => Effect.Effect<ReadonlySet<string>>,
  never,
  R
>;
const nothingLoaded: LoadedTools<never> = Effect.succeed(() => Effect.succeed(new Set()));

/** Asking for the list takes a few hundred bytes. Larger requests are calls, and need not be read twice. */
const MAX_LIST_REQUEST_BYTES = 10_000;
const listsTools = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  const length = Number(request.headers["content-length"] ?? 0);
  if (request.method !== "POST" || length > MAX_LIST_REQUEST_BYTES) return false;
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return Predicate.isReadonlyObject(message) && message.method === "tools/list";
});

/**
 * The list of tools with these marked as loaded. A registered tool has one description for every thread, so the
 * mark is added to the answer. Whatever does not look like that list goes on as it is.
 */
const withLoaded = (
  response: HttpServerResponse.HttpServerResponse,
  loaded: ReadonlySet<string>,
): HttpServerResponse.HttpServerResponse => {
  const { body } = response;
  if (loaded.size === 0 || body._tag !== "Uint8Array") return response;
  const mark = (tool: unknown) =>
    Predicate.isReadonlyObject(tool) && typeof tool.name === "string" && loaded.has(tool.name)
      ? {
          ...tool,
          _meta: {
            ...(Predicate.isReadonlyObject(tool._meta) ? tool._meta : {}),
            "anthropic/alwaysLoad": true,
          },
        }
      : tool;
  const text = new TextDecoder().decode(body.body);
  // One message, on its own or as an event.
  const marked = text.replace(/^(data: )?(\{.*\})$/m, (line, event: string = "", json: string) => {
    const message = Option.getOrNull(decodeJsonText(json));
    if (!Predicate.isReadonlyObject(message)) return line;
    const { result } = message;
    if (!Predicate.isReadonlyObject(result) || !Array.isArray(result.tools)) return line;
    return (
      event + encodeJsonText({ ...message, result: { ...result, tools: result.tools.map(mark) } })
    );
  });
  return HttpServerResponse.setBody(
    response,
    HttpBody.uint8Array(new TextEncoder().encode(marked), body.contentType),
  );
};

const makeMcpAuthMiddleware = Effect.fn("McpHttpServer.makeAuthMiddleware")(function* <R>(
  loadedTools: LoadedTools<R>,
) {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const loadedFor = yield* loadedTools;
  const authenticateRequest = Effect.fn("McpHttpServer.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    const token = parseBearerToken(request) ?? "";
    const invocation = yield* registry.resolve(token);
    if (invocation !== undefined) return invocation;
    yield* Effect.logWarning("rejected MCP request with an unusable credential", {
      reason:
        authorization === undefined
          ? "missing_authorization_header"
          : authorization.split(" ", 1)[0]?.toLowerCase() !== "bearer"
            ? "unsupported_scheme"
            : token.length === 0
              ? "missing_bearer_token"
              : "unknown_or_expired_token",
    });
    return unauthorized(token.length > 0);
  });
  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    const isList = yield* listsTools(request);
    const response = yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
      Effect.map(normalizeMcpHttpResponse),
    );
    return isList ? withLoaded(response, yield* loadedFor(admitted.thread.threadId)) : response;
  }) satisfies McpAuthMiddleware;
});

const layerMcpAuthMiddleware = <R>(loadedTools: LoadedTools<R>) =>
  HttpRouter.middleware<{
    provides: McpInvocationContext.McpInvocationContext;
  }>()(makeMcpAuthMiddleware(loadedTools)).layer;

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");
const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use preview_evaluate)");
  }
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const kept = entries.slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = ["actionTimeline", "networkEntries", "consoleEntries"] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  let visibleTextChars = Math.min(metadata.visibleText.length, MAX_SNAPSHOT_VISIBLE_TEXT_CHARS);
  let ariaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    // Logs shed first, oldest first. Below the floors, the locator-bearing tree goes last.
    const key =
      shedOrder.find((candidate) => lists[candidate].length > 0) ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : ariaTreeChars > 0
              ? "accessibilityTree"
              : undefined);
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const keep = Math.floor(lists[key].length / 2);
      dropped[key] += lists[key].length - keep;
      lists[key] = keep === 0 ? [] : lists[key].slice(-keep);
    }
    text = encodeJsonText(value());
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
  const screenshotPath = path.join(config.browserArtifactsDir, fileName);
  yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(screenshotPath, data)),
    Effect.mapError((cause) => new PreviewScreenshotSaveError({ screenshotPath, cause })),
  );
  return screenshotPath;
});

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors contain server-authored recovery guidance, never page output.
  const message =
    isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    isOrchestratorMcpFailure(firstFailure)
      ? firstFailure.message
      : parameterValidationMessage(firstFailure);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
});

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(PreviewSnapshotToolkit);
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.flatMap(({ encodedResult }) =>
            Effect.gen(function* () {
              const snapshot = encodedResult as SnapshotMetadata & {
                readonly url: string;
                readonly screenshot: {
                  readonly mimeType?: "image/png";
                  readonly data?: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly fullScreenshot?: { readonly data: string };
              };
              const { screenshot, fullScreenshot, ...page } = snapshot;
              const includeImage = payload?.includeImage === true;
              const needsPixels = payload?.save === true || includeImage;
              if (needsPixels && (screenshot.mimeType !== "image/png" || !screenshot.data)) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Preview snapshot did not contain requested PNG pixels.",
                });
              }
              const png =
                needsPixels && screenshot.data
                  ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                  : undefined;
              const screenshotPath =
                payload?.save === true && png
                  ? yield* saveScreenshot(
                      snapshot.url,
                      fullScreenshot
                        ? new Uint8Array(Buffer.from(fullScreenshot.data, "base64"))
                        : png,
                    )
                  : undefined;
              // Providers replay images on later requests, and some reject them; include images only when requested.
              if (screenshotPath !== undefined && !includeImage) {
                const saved = {
                  url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                  screenshotPath,
                };
                return new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: saved,
                  content: [{ type: "text", text: encodeJsonText(saved) }],
                });
              }
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: "image/png" as const,
                  width: screenshot.width,
                  height: screenshot.height,
                },
                ...(screenshotPath === undefined ? {} : { screenshotPath }),
              };
              const bounded = boundSnapshotMetadata(metadata);
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent:
                  bounded.omitted.length === 0
                    ? bounded.value
                    : { ...bounded.value, omitted: bounded.omitted },
                content: [
                  {
                    type: "text",
                    text: encodeJsonText({
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                    }),
                  },
                  { type: "text", text: bounded.text },
                  ...(bounded.omitted.length === 0
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text: `Snapshot text was bounded. Omitted: ${bounded.omitted.join("; ")}.`,
                        },
                      ]),
                  ...(includeImage && png
                    ? [{ type: "image" as const, data: png, mimeType: "image/png" as const }]
                    : []),
                ],
              });
            }),
          ),
          Effect.provide(saveServices),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: Effect.succeed,
          }),
        );
      }),
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png" | "image/jpeg";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the wrong
 * shape for a screenshot: the model needs image content.
 */
const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* <
  T extends Tool.Any,
  E,
  R,
>(
  tool: T,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: string | ((error: E) => string),
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: imageToolFailure(tool.name, operation, failureText),
            onSuccess: ({ encodedResult }) => {
              const { screenshot, ...rest } = encodedResult as ImageToolResult;
              const metadata = {
                ...rest,
                screenshot: {
                  mimeType: screenshot.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: metadata,
                  content: [
                    { type: "text", text: JSON.stringify(metadata) },
                    {
                      type: "image" as const,
                      data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                      mimeType: screenshot.mimeType,
                    },
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

const registerCadView = Effect.fn("McpHttpServer.registerCadView")(function* () {
  const services = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | CadMirror.CadMirror
    | CadModels.CadModels
    | CadBatches.CadBatches
    | CadLocalRebuilds.CadLocalRebuilds
    | CadPictures.CadPictures
    | CadPartAndRobot.CadPartAndRobot
  >();
  const built = yield* decodeAsAdvertised(CadView.CadViewToolkit);
  yield* registerImageTool(
    CadView.CadViewTool,
    (payload) =>
      built
        .handle("cad_view", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    Effect.provideContext(services),
    "view",
    (error) => {
      const reason =
        isOrchestratorMcpFailure(error) || AiError.isAiError(error)
          ? error.message
          : "The picture failed.";
      return `${reason} A missing picture does not change a saved edit. Do not mention the missing picture unless the user asked for a view or it prevents you from answering.`;
    },
  );
});

const registerCadViewRobot = Effect.fn("McpHttpServer.registerCadViewRobot")(function* () {
  const services = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | CadAssemblies.CadAssemblies
    | CadPlacedDrawing.CadPlacedDrawing
    | CadPlacedParts.CadPlacedParts
    | CadPartAndRobot.CadPartAndRobot
    | CadBoughtParts.CadBoughtParts
    | CadPartAndRobot.CadPartAndRobot
    | CadPictures.CadPictures
  >();
  const built = yield* decodeAsAdvertised(CadRobot.CadViewRobotToolkit);
  yield* registerImageTool(
    CadRobot.CadViewRobotTool,
    (payload) =>
      built
        .handle("cad_view_robot", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    Effect.provideContext(services),
    "view",
    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "The picture failed.",
  );
});

const SCREENSHOT_TOOLS: ReadonlySet<string> = new Set([
  "preview_snapshot",
  "html_preview",
  "cad_view",
  "cad_view_robot",
]);

/** A screenshot tool's images and details, in the shape an MCP result takes on a tool item. */
const isCallToolResult = Schema.is(McpSchema.CallToolResult);

function screenshotToolOutput(result: unknown): Record<string, unknown> | undefined {
  if (!isCallToolResult(result) || result.isError === true) return undefined;
  const images = result.content.flatMap((block) => {
    if (block.type !== "image") return [];
    const data = Buffer.from(block.data).toString("base64");
    return data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
      ? [{ type: "image", mimeType: block.mimeType, data }]
      : [];
  });
  const details = Predicate.isObject(result.structuredContent)
    ? (result.structuredContent as Record<string, unknown>)
    : undefined;
  if (images.length === 0) return details;
  return {
    content: images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    ...(details === undefined ? {} : { structuredContent: details }),
  };
}

/**
 * ACP runtimes and Code Mode wrappers can drop or replace structured MCP tool results on
 * completion. Recording each thread-scoped call's compact result before returning lets adapters
 * recover sent messages, IDs, counts, and error flags without depending on output passthrough.
 */
const withToolResultCapture = Effect.fn("McpHttpServer.withToolResultCapture")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isNone(mcpSessions)) {
    return yield* registration;
  }
  const capturingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const toolName = options.tool.name;
      // html_render tracks its own path/hash recovery with publish cleanup in HtmlRender.
      if (toolName === HTML_RENDER_TOOL_NAME) {
        return server.addTool(options);
      }
      return server.addTool({
        ...options,
        // Untraced: withToolSpans already opens a span per tool call.
        handle: Effect.fnUntraced(function* (payload) {
          const scopeOption = yield* Effect.serviceOption(
            McpInvocationContext.McpInvocationContext,
          );
          const thread = Option.getOrUndefined(scopeOption)?.thread;
          const epoch =
            thread === undefined
              ? undefined
              : yield* mcpSessions.value.toolResultEpoch(thread.threadId);
          return yield* options.handle(payload).pipe(
            Effect.onExit(
              Effect.fnUntraced(function* (exit) {
                if (thread === undefined) return;
                if (exit._tag === "Success" && isInputRequired(exit.value)) {
                  return;
                }
                if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) {
                  return;
                }
                const screenshot =
                  exit._tag === "Success" &&
                  SCREENSHOT_TOOLS.has(resolveAppMcpToolId(toolName) ?? toolName) &&
                  (yield* mcpSessions.value.areToolResultImagesRecovered(thread.providerInstanceId))
                    ? screenshotToolOutput(exit.value)
                    : undefined;
                const output =
                  exit._tag === "Success"
                    ? (screenshot ?? compactAppMcpToolOutput(toolName, exit.value))
                    : { isError: true };
                if (output === undefined) return;
                yield* mcpSessions.value.recordToolResult(
                  thread.threadId,
                  toolName,
                  payload,
                  output,
                  { providerSessionId: thread.providerSessionId, epoch },
                );
              }),
            ),
          );
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, capturingServer));
});

/** CAD tools share these two result formats, including tools that return a picture. */
const withPreviewNotice = Effect.fnUntraced(function* (
  batches: CadBatches.CadBatches["Service"],
  local: CadLocalRebuilds.CadLocalRebuilds["Service"] | undefined,
  mirror: CadMirror.CadMirror["Service"] | undefined,
  result: McpSchema.CallToolResult | McpSchema.InputRequired,
  isEdit: boolean,
) {
  if (isInputRequired(result)) return result;
  const caller = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(caller)) return result;
  const thread = caller.value.thread;
  const [verdict, drawing] = yield* Effect.all(
    [
      currentVerdict(batches, thread),
      local && mirror
        ? lateDrawing(thread, local, mirror, !isEdit || !!result.isError).pipe(
            Effect.catchDefect(() => Effect.succeed([])),
          )
        : Effect.succeed([]),
    ],
    { concurrency: "unbounded" },
  );
  // The next tool can be cad_view describing the same partial drawing.
  // Keep the comparison and any warnings the picture didn't already give.
  const shown =
    Predicate.isObject(result.structuredContent) &&
    Predicate.hasProperty(result.structuredContent, "notes") &&
    isPreviewLines(result.structuredContent.notes)
      ? result.structuredContent.notes
      : [];
  const preview = [
    ...drawing.filter((line) => !shown.includes(line)),
    ...previewNotice(thread, verdict),
  ];
  if (!preview.length) return result;
  if (result.isError || !Predicate.isObject(result.structuredContent))
    return new McpSchema.CallToolResult({
      ...result,
      content: [...result.content, { type: "text", text: preview.join("\n") }],
    });
  const previous =
    Predicate.hasProperty(result.structuredContent, "preview") &&
    isPreviewLines(result.structuredContent.preview)
      ? result.structuredContent.preview
      : [];
  const structuredContent = {
    ...result.structuredContent,
    preview: [...previous, ...preview],
  };
  return new McpSchema.CallToolResult({
    ...result,
    structuredContent,
    content: [
      { type: "text", text: encodeJsonText(structuredContent) },
      ...result.content.filter((block) => block.type !== "text"),
    ],
  });
});

/** Each tool call gets a span named for its tool; arguments stay out, as they carry prompts and IDs. */
const withToolSpans = Effect.fn("McpHttpServer.withToolSpans")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const batches = yield* Effect.serviceOption(CadBatches.CadBatches);
  const local = Option.getOrUndefined(
    yield* Effect.serviceOption(CadLocalRebuilds.CadLocalRebuilds),
  );
  const mirror = Option.getOrUndefined(yield* Effect.serviceOption(CadMirror.CadMirror));
  const tracingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const name = options.tool.name;
      return server.addTool({
        ...options,
        // Never the current span: Toolkit.handle annotates that one with the raw arguments.
        handle: (payload) =>
          Effect.useSpan(
            `mcp.tool.${name}`,
            {
              attributes: {
                "rpc.system": "mcp",
                "rpc.method": "tools/call",
                "mcp.tool.name": name,
              },
            },
            () => {
              const call = options.handle(payload);
              return name.startsWith("cad_") && Option.isSome(batches)
                ? Effect.flatMap(call, (result) =>
                    withPreviewNotice(batches.value, local, mirror, result, name === "cad_edit"),
                  )
                : call;
            },
          ),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, tracingServer));
});

/** `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one. */
const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const tool = tools[options.tool.name];
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...options.tool,
                inputSchema: advertisedJsonSchema(tool),
              }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

/** Hands each call the services its registration was built with; the request's own still win. */
const provideRegistrationServices = <Services>() =>
  McpServer.middleware<{ provides: Services }>()(
    Effect.map(
      Effect.context<Services>(),
      (services) => (effect) =>
        Effect.updateContext(effect, (request: Context.Context<never>) =>
          Context.merge(services, request),
        ),
    ),
  );

/**
 * Tools declare their handler services as request-level dependencies. Those
 * built with the server are provided here; `McpInvocationContext` is left to
 * the transport, whose auth middleware resolves it per request.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(
    withToolResultCapture(
      withToolSpans(
        withAdvertisedSchemas(toolkit, McpServer.registerToolkit(decodeAsAdvertised(toolkit))),
      ),
    ),
  ).pipe(
    Layer.provide(
      provideRegistrationServices<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >().layer,
    ),
    Layer.provide(McpServer.McpServer.layer),
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

/** A served tool without work-log copy in `APP_MCP_TOOLS` fails to compile here. */
type RequirePresentation<Tools> = [Exclude<keyof Tools & string, AppMcpToolId>] extends [never]
  ? unknown
  : { readonly missingAppMcpToolPresentation: Exclude<keyof Tools & string, AppMcpToolId> };

/** Registers one of T3's own toolkits. */
const servedToolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX> & RequirePresentation<Tools>,
) => toolkitRegistration(toolkit, handlers);

const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX> & RequirePresentation<Tools>,
) =>
  Layer.effectDiscard(withToolResultCapture(withToolSpans(register))).pipe(
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

const layerHtmlToolkit = Layer.mergeAll(
  servedToolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

const layerPreviewStandardToolkitRegistration = servedToolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
);

const layerThreadToolkit = servedToolkitRegistration(ThreadToolkit, ThreadHandlers.layer).pipe(
  Layer.provide(OrchestratorMcpService.layer),
);

const layerMessageToolkit = servedToolkitRegistration(MessageToolkit, MessageHandlers.layer).pipe(
  Layer.provide(OrchestratorMcpService.layer),
);

export const layerCadToolkit = servedToolkitRegistration(CadToolkit, CadHandlers.layer);

export const layerCadViewToolkit = imageToolRegistration(registerCadView(), CadView.layer);

export const cadRobotToolkitWith = (options: Parameters<typeof CadRobot.layerWith>[0]) =>
  Layer.merge(
    servedToolkitRegistration(CadRobot.CadRobotToolkit, CadRobot.layerWith(options)),
    imageToolRegistration(registerCadViewRobot(), CadRobot.layerView),
  );
const layerCadRobotToolkit = cadRobotToolkitWith({ canPlace: CAD_PLACING_ENABLED });

export const layerCadDriveToolkit = servedToolkitRegistration(
  CadDrive.CadDriveToolkit,
  CadDrive.layer,
);

export const layerCadMatesToolkit = servedToolkitRegistration(
  CadMates.CadMatesToolkit,
  CadMates.layer,
);

export const cadPlaceToolkitWith = (options: Parameters<typeof CadPlace.layerWith>[0]) =>
  servedToolkitRegistration(CadPlace.cadPlaceToolkit(options), CadPlace.layerWith(options));
const layerCadPlaceToolkit = cadPlaceToolkitWith({ canHold: CAD_HOLDS_ENABLED });

export const layerMcpTransport = <RA, RE, RR, R = never>(
  registrations: Layer.Layer<RA, RE, RR>,
  loadedTools: LoadedTools<R> = nothingLoaded as LoadedTools<R>,
) =>
  McpServer.layerHttp({
    name: "Cadsense Weaver",
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations,
  }).pipe(Layer.provide(layerMcpAuthMiddleware(loadedTools)));

/** Every tool the app's MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerThreadToolkit,
  layerHtmlToolkit,
  layerMessageToolkit,
  CAD_ENABLED
    ? Layer.mergeAll(
        layerCadToolkit,
        layerCadMatesToolkit,
        layerCadDriveToolkit,
        // One of them draws at a time, so both must share the service.
        Layer.merge(layerCadViewToolkit, layerCadRobotToolkit).pipe(
          Layer.provide(CadPictures.layer.pipe(Layer.provide(DesktopBrowserChannel.layer))),
        ),
        CAD_PLACING_ENABLED ? layerCadPlaceToolkit : Layer.empty,
      )
    : Layer.empty,
);

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

export const layer = CAD_ENABLED
  ? layerMcpTransport(layerTools, CadLoaded.loadedTools)
  : layerMcpTransport(layerTools);
