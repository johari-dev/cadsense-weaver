import {
  type CadError,
  type CadLink,
  type CadReadLinkInput,
  CadRequestError,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  OnshapeWrongAccountError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as OnshapeBridge from "../OnshapeBridge.ts";

/** What a pasted link leads to, before anything is opened. Only a paste or click of the user may ask. */
export class CadLinks extends Context.Service<
  CadLinks,
  {
    /**
     * One question to Onshape for a link to a tab. If Onshape does not describe the document in a way we know,
     * the link counts all the same, without a name, because opening it asks for nothing of that.
     */
    readonly read: (input: CadReadLinkInput) => Effect.Effect<CadLink, CadError>;
  }
>()("t3/cad/links/CadLinks") {}

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

const ONSHAPE = "cad.onshape.com";
const LINK_PATH =
  /^\/documents\/(?<documentId>[^/]+)(?:\/(?:w\/(?<workspaceId>[^/]+)|v\/(?<versionId>[^/]+)|m\/(?<microversionId>[^/]+)))?(?:\/e\/(?<elementId>[^/]+))?\/?$/;
const decodeLinkIds = Schema.decodeUnknownOption(
  Schema.Struct({
    documentId: OnshapeDocumentId,
    workspaceId: Schema.optional(OnshapeWorkspaceId),
    versionId: Schema.optional(OnshapeVersionId),
    microversionId: Schema.optional(OnshapeMicroversionId),
    elementId: Schema.optional(OnshapeElementId),
  }),
);

/** Where an address leads, also without its `https://`. */
export const parseLink = Effect.fn("parseLink")(function* (url: string) {
  const text = url.trim();
  // As some browsers copy it.
  const isBare = /^[\w.-]+\.onshape\.com(?:\/|$)/i.test(text);
  const address = URL.parse(isBare ? `https://${text}` : text);
  const isWeb = address?.protocol === "https:" || address?.protocol === "http:";
  if (!isWeb) return yield* refuse("not-a-document");
  const ids = Option.getOrNull(decodeLinkIds(LINK_PATH.exec(address.pathname)?.groups));
  if (ids === null) return yield* refuse("not-a-document");
  if (address.host !== ONSHAPE)
    return yield* refuse(
      address.host.endsWith(".onshape.com") ? "company-address" : "not-a-document",
    );
  const configuration = address.searchParams.get("configuration") ?? "";
  const isOther = configuration !== "" && configuration !== "default";
  return { ...ids, configuration: isOther ? configuration : null };
});

export const linkOf = (
  documentId: OnshapeDocumentId,
  workspaceId: OnshapeWorkspaceId,
  elementId: string | undefined,
) =>
  `https://${ONSHAPE}/documents/${documentId}/w/${workspaceId}${elementId === undefined ? "" : `/e/${elementId}`}`;

/** So that no name is too long for a project, in the units in which that is counted. */
const MAX_NAME = 100;
/** On one line. Null when nothing can be read in it. */
export const nameOf = (name: string) =>
  [...name.replace(/[\s\p{Cc}]+/gu, " ").trim()].slice(0, MAX_NAME).join("").trim() || null;

/** Each field for itself, because nobody has seen this answer yet, and any of them can do without the others. */
const About = Schema.Struct({
  name: Schema.optionalKey(Schema.Unknown),
  defaultWorkspace: Schema.optionalKey(Schema.Unknown),
  permission: Schema.optionalKey(Schema.Unknown),
});
const decodeAbout = Schema.decodeUnknownOption(About);
const decodeWorkspace = Schema.decodeUnknownOption(Schema.Struct({ id: OnshapeWorkspaceId }));
const VIEW_ONLY: ReadonlySet<unknown> = new Set([
  "ANONYMOUS_ACCESS",
  "READ",
  "READ_COPY_EXPORT",
  "COMMENT",
]);
interface Described {
  readonly name: string | null;
  readonly main: OnshapeWorkspaceId | undefined;
  readonly isViewOnly: boolean;
}
const UNKNOWN: Described = { name: null, main: undefined, isViewOnly: false };
const describe = (body: unknown): Described => {
  const about = Option.getOrNull(decodeAbout(body));
  return about === null
    ? UNKNOWN
    : {
        name: typeof about.name === "string" ? nameOf(about.name) : null,
        main: Option.getOrUndefined(decodeWorkspace(about.defaultWorkspace))?.id,
        isViewOnly: VIEW_ONLY.has(about.permission),
      };
};

const decodeMicroversion = Schema.decodeUnknownEffect(
  Schema.Struct({ microversion: OnshapeMicroversionId }),
);
const decodeTabs = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ id: OnshapeElementId, name: Schema.String, elementType: Schema.String }),
  ),
);
const KINDS = { ASSEMBLY: "assembly", PARTSTUDIO: "part-studio" } as const;
const kindOf = (elementType: string) =>
  elementType === "ASSEMBLY" || elementType === "PARTSTUDIO" ? KINDS[elementType] : null;

const make = Effect.gen(function* () {
  const bridge = yield* OnshapeBridge.OnshapeBridge;

  const ask = (accountId: OnshapeUserId, path: string) =>
    bridge.call({ route: "read", method: "GET", path, accountId });
  /** Of a document or workspace that is private, or gone. Onshape does not say which. */
  const isDenied = (status: number) => status === 403 || status === 404;
  const get = Effect.fnUntraced(function* (accountId: OnshapeUserId, path: string) {
    const { status, body } = yield* ask(accountId, path);
    if (status === 200) return body;
    if (isDenied(status)) return yield* refuse("no-access");
    return yield* OnshapeBridge.unusableAnswer(status);
  });
  const notUnderstood = (cause: Schema.SchemaError) =>
    Effect.logError("Onshape described a document in a way we do not understand.", { cause }).pipe(
      Effect.andThen(
        Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
      ),
    );
  /**
   * For what the link can do without: no answer is one too. What is about the user or a limit still fails, as
   * it would stop what comes next, and so does an answer that is missing because somebody else signed in.
   */
  const askAside = Effect.fnUntraced(function* (accountId: OnshapeUserId, path: string) {
    const nothing = Effect.fnUntraced(function* () {
      const actual = yield* OnshapeBridge.signedInAccount(bridge);
      if (actual !== accountId)
        return yield* new OnshapeWrongAccountError({ expected: accountId, actual });
      return { status: 0, body: undefined };
    });
    return yield* ask(accountId, path).pipe(
      Effect.catchTags({
        OnshapeUnavailableError: nothing,
        OnshapeTooLargeError: nothing,
        OnshapeVersionMismatchError: nothing,
      }),
    );
  });

  const readOnce = Effect.fnUntraced(function* (
    link: Effect.Success<ReturnType<typeof parseLink>>,
  ): Effect.fn.Return<CadLink, CadError> {
    const { documentId, workspaceId, versionId, microversionId, elementId } = link;
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    const about = yield* askAside(accountId, `/documents/${documentId}`);
    const { name, main, isViewOnly } = about.status === 200 ? describe(about.body) : UNKNOWN;
    const document = `/documents/d/${documentId}`;
    /** What else tells whether this account can open it. Null where that is read anyway. */
    const second =
      versionId !== undefined
        ? `v/${versionId}/elements`
        : microversionId !== undefined
          ? `m/${microversionId}/elements`
          : workspaceId === undefined
            ? "versions"
            : elementId === undefined
              ? null
              : `w/${workspaceId}/currentmicroversion`;
    // One refusal is not enough, because nobody has seen yet to whom Onshape describes a document.
    if (isDenied(about.status) && second !== null) {
      const { status } = yield* askAside(accountId, `${document}/${second}`);
      if (isDenied(status)) return yield* refuse("no-access");
    }

    if (versionId !== undefined || microversionId !== undefined) {
      if (main === undefined) return yield* refuse("saved-version");
      const mainUrl = new URL(linkOf(documentId, main, elementId));
      // Or nobody would be told any more that another one opens.
      if (link.configuration !== null)
        mainUrl.searchParams.set("configuration", link.configuration);
      return { _tag: "version", mainUrl: mainUrl.href, name };
    }
    const workspace = workspaceId ?? main;
    if (workspace === undefined) return yield* refuse("no-tab");
    const tabAt = (tab: string): CadLink => ({
      _tag: "tab",
      url: linkOf(documentId, workspace, tab),
      name,
      isViewOnly,
      hasConfiguration: link.configuration !== null,
    });
    if (elementId !== undefined) return tabAt(elementId);

    const { microversion } = yield* get(
      accountId,
      `${document}/w/${workspace}/currentmicroversion`,
    ).pipe(Effect.flatMap(decodeMicroversion), Effect.catchTags({ SchemaError: notUnderstood }));
    const listed = yield* get(accountId, `${document}/m/${microversion}/elements`).pipe(
      Effect.flatMap(decodeTabs),
      Effect.catchTags({ SchemaError: notUnderstood }),
    );
    const tabs = listed.flatMap((tab) => {
      const kind = kindOf(tab.elementType);
      return kind === null
        ? []
        : [
            {
              url: linkOf(documentId, workspace, tab.id),
              name: nameOf(tab.name) ?? (kind === "assembly" ? "Assembly" : "Part Studio"),
              kind,
              id: tab.id,
            },
          ];
    });
    const [only, ...others] = tabs;
    if (only === undefined) return yield* refuse("no-cad");
    if (others.length === 0) return tabAt(only.id);
    return {
      _tag: "document",
      name,
      isViewOnly,
      tabs: tabs.map(({ id: _, ...tab }) => tab),
    };
  });

  const read: CadLinks["Service"]["read"] = Effect.fn("CadLinks.read")(function* ({ url }) {
    const link = yield* parseLink(url);
    // Nothing is open yet, so whoever is signed in by now may ask as well.
    return yield* readOnce(link).pipe(
      Effect.retry({ times: 1, while: ({ _tag }) => _tag === "OnshapeWrongAccountError" }),
    );
  });

  return CadLinks.of({ read });
});

export const layer = Layer.effect(CadLinks, make);
