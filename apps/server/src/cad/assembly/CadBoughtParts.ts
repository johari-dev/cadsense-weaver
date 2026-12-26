import {
  type CadBoughtAnswer,
  CadBoughtPart,
  type CadError,
  type CadLocalError,
  CadRequestError,
  type CadShapeSource,
  type CadThreadInput,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  type OnshapeUserId,
  OnshapeVersionId,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadAssemblies from "./CadAssemblies.ts";

/** More would be a mistake, and agents read the list. */
const MAX_PARTS = 100;
const MAX_NAME = 200;

/**
 * Parts of other documents that the user has loaded from links, to be placed on an assembly. Each thread has
 * its own list. Only `load` contacts Onshape, and only a click of the user may call it.
 */
export class CadBoughtParts extends Context.Service<
  CadBoughtParts,
  {
    /**
     * Reads the part at the version that the link names, or at the newest one if it names none, with its shape,
     * and keeps it. Without `partId`, a link
     * to several parts changes nothing and names them. Loaded again, a part is in the list once.
     */
    readonly load: (
      input: CadThreadInput & { readonly url: string; readonly partId?: CadBoughtPart["partId"] },
    ) => Effect.Effect<CadBoughtAnswer, CadError>;
    /** Takes it off the list. Copies that are placed stay, and so does its shape. */
    readonly forget: (
      input: CadThreadInput & Pick<CadBoughtPart, "source" | "partId">,
    ) => Effect.Effect<void, CadLocalError>;
    /** The newest is last. */
    readonly read: (
      input: CadThreadInput,
    ) => Effect.Effect<ReadonlyArray<CadBoughtPart>, CadLocalError>;
    /** The current list first, then the newest one after changes. */
    readonly status: (
      input: CadThreadInput,
    ) => Stream.Stream<ReadonlyArray<CadBoughtPart>, CadLocalError>;
  }
>()("t3/cad/assembly/CadBoughtParts") {}

const Saved = Schema.fromJsonString(
  Schema.Struct({ formatVersion: Schema.Literal(1), parts: Schema.Array(CadBoughtPart) }),
);
const decodeSaved = Schema.decodeUnknownEffect(Saved);
const encodeSaved = Schema.encodeEffect(Saved);

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

const LINK_PATH =
  /^\/documents\/(?<documentId>[^/]+)\/(?<kind>[wvm])\/(?<at>[^/]+)\/e\/(?<elementId>[^/]+)\/?$/;
const LinkIds = Schema.Struct({
  documentId: OnshapeDocumentId,
  // Of a workspace or a microversion too, which only have to look like it here.
  at: OnshapeVersionId,
  elementId: OnshapeElementId,
});
const decodeLinkIds = Schema.decodeUnknownOption(LinkIds);

/** The tab that a browser address leads to, whatever its kind, and the version if it names one. */
const parsePartLink = Effect.fn("parsePartLink")(function* (url: string) {
  const address = URL.parse(url);
  const ids =
    address?.origin === "https://cad.onshape.com"
      ? LINK_PATH.exec(address.pathname)?.groups
      : undefined;
  const tab = Option.getOrNull(decodeLinkIds(ids));
  if (address === null || ids === undefined || tab === null)
    return yield* refuse("not-a-part-studio");
  // Its default size could be a wrong gear, and nobody would be told.
  const configuration = address.searchParams.get("configuration") ?? "";
  if (configuration !== "" && configuration !== "default")
    return yield* refuse("has-configurations");
  const { documentId, elementId, at } = tab;
  return { documentId, elementId, versionId: ids.kind === "v" ? at : null };
});

const Part = Schema.Struct({
  partId: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String,
  bodyType: Schema.String,
  isHidden: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});
const decodeParts = Schema.decodeUnknownEffect(Schema.Array(Part));
const decodeTabs = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, elementType: Schema.String }),
  ),
);
const Version = Schema.Struct({
  id: OnshapeVersionId,
  name: Schema.String,
  microversion: OnshapeMicroversionId,
  /** Has a fixed form, so later ones come later in the alphabet too. */
  createdAt: Schema.String,
  /** The version before it. Onshape makes the first one by itself, with an empty document. */
  parent: Schema.NullOr(Schema.String),
});
const decodeVersions = Schema.decodeUnknownEffect(Schema.Array(Version));

/** Whether all versions led to this one, each with the one before it as its parent. */
const isInOneLine = (versions: ReadonlyArray<typeof Version.Type>, last: typeof Version.Type) => {
  const left = new Map(versions.map((one) => [String(one.id), one]));
  for (let one: typeof last | undefined = last; one !== undefined;) {
    left.delete(one.id);
    one = one.parent === null ? undefined : left.get(one.parent);
  }
  return left.size === 0;
};

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const assemblies = yield* CadAssemblies.CadAssemblies;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const lock = yield* KeyedLock.make<ThreadId>();
  const changes = yield* PubSub.unbounded<ThreadId>();

  const storageFailed = (cause: unknown) =>
    Effect.logError("Could not keep the bought parts of a thread.", { cause }).pipe(
      Effect.andThen(Effect.fail(refuse("storage-failed"))),
    );
  const fileOf = (threadId: ThreadId) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(Effect.map((hash) => path.join(stateDir, "cad-assemblies", "bought", `${hash}.json`)));
  const loadList = Effect.fnUntraced(function* (threadId: ThreadId) {
    const file = yield* fileOf(threadId);
    const parts = (yield* fs.exists(file))
      ? (yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSaved))).parts
      : [];
    return { file, parts };
  }, Effect.catch(storageFailed));
  const change = Effect.fnUntraced(
    function* (
      threadId: ThreadId,
      next: (
        parts: ReadonlyArray<CadBoughtPart>,
      ) => Effect.Effect<ReadonlyArray<CadBoughtPart>, CadRequestError>,
    ) {
      const { file, parts } = yield* loadList(threadId);
      const contents = encodeSaved({ formatVersion: 1, parts: yield* next(parts) });
      yield* contents.pipe(
        Effect.flatMap((text) => writeFileStringAtomically({ filePath: file, contents: text })),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catch(storageFailed),
      );
      yield* PubSub.publish(changes, threadId);
    },
    Effect.uninterruptible,
    (effect, threadId) => lock.withLock(threadId, effect),
  );
  const isPart =
    ({ source, partId }: Pick<CadBoughtPart, "source" | "partId">) =>
    (one: CadBoughtPart) =>
      one.partId === partId &&
      one.source.documentId === source.documentId &&
      one.source.versionId === source.versionId &&
      one.source.elementId === source.elementId &&
      one.source.configuration === source.configuration;

  const get = Effect.fnUntraced(function* (accountId: OnshapeUserId, path: string) {
    const { status, body } = yield* bridge.call({ route: "read", method: "GET", path, accountId });
    if (status === 200) return body;
    // Missing, private and of another kind all mean that the link does not lead to parts.
    if (status >= 400 && status < 500) return yield* refuse("not-a-part-studio");
    return yield* new OnshapeUnavailableError({ maybeSent: true, answer: "failed" });
  });

  const notUnderstood = (cause: Schema.SchemaError) =>
    Effect.logError("Onshape described a document in a way we do not understand.", { cause }).pipe(
      Effect.andThen(
        Effect.fail(new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" })),
      ),
    );

  const load: CadBoughtParts["Service"]["load"] = Effect.fn("CadBoughtParts.load")(function* ({
    threadId,
    url,
    partId,
  }) {
    const link = yield* parsePartLink(url);
    const { documentId, elementId } = link;
    const robot = yield* assemblies.read({ threadId }).pipe(
      Effect.map(({ assembly }) => assembly.ref.documentId),
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-assembly",
        () => Effect.succeed(null),
      ),
    );
    if (robot === documentId) return yield* refuse("of-this-document");
    const document = `/documents/d/${documentId}`;
    const accountId = yield* OnshapeBridge.signedInAccount(bridge);
    const versions = yield* get(accountId, `${document}/versions`).pipe(
      Effect.flatMap(decodeVersions),
      Effect.catchTags({ SchemaError: notUnderstood }),
    );
    const version =
      link.versionId === null
        ? versions
            .filter(({ parent }) => parent !== null && parent !== "")
            .reduce<(typeof versions)[number] | undefined>(
              (newest, one) =>
                newest === undefined || one.createdAt > newest.createdAt ? one : newest,
              undefined,
            )
        : versions.find(({ id }) => id === link.versionId);
    if (version === undefined)
      return yield* refuse(link.versionId === null ? "no-version" : "not-a-part-studio");
    // The newest one can be of a branch that the user has never seen. A branch without a version of its own is
    // not noticed, because nothing recorded says which version a workspace is from.
    if (link.versionId === null && !isInOneLine(versions, version))
      return yield* refuse("versions-on-branches");
    const tabs = yield* get(accountId, `${document}/v/${version.id}/elements`).pipe(
      Effect.flatMap(decodeTabs),
      Effect.catchTags({ SchemaError: notUnderstood }),
    );
    const tab = tabs.find(({ id }) => id === elementId);
    if (tab === undefined) return yield* refuse("tab-not-in-version");
    if (tab.elementType !== "PARTSTUDIO") return yield* refuse("not-a-part-studio");
    const listed = yield* get(
      accountId,
      `/parts/d/${documentId}/v/${version.id}/e/${elementId}`,
    ).pipe(Effect.flatMap(decodeParts), Effect.catchTags({ SchemaError: notUnderstood }));
    const parts = listed
      .filter(({ bodyType, isHidden }) => bodyType === "solid" && !isHidden)
      .map((one) => ({
        partId: one.partId,
        name: one.name.trim().slice(0, MAX_NAME).trim() || "Part",
      }));
    const chosen = partId === undefined ? parts : parts.filter((one) => one.partId === partId);
    const [wanted] = chosen;
    if (wanted === undefined) return yield* refuse("no-such-part");
    if (chosen.length > 1) {
      const pinned = `https://cad.onshape.com/documents/${documentId}/v/${version.id}/e/${elementId}`;
      return { _tag: "choose", url: pinned, tab: tab.name, version: version.name, parts };
    }

    const source: CadShapeSource = {
      documentId,
      elementId,
      microversionId: version.microversion,
      versionId: version.id,
      configuration: "default",
    };
    if (!(yield* assemblies.loadShape({ threadId, accountId, source, partId: wanted.partId })))
      return yield* refuse("no-shape");
    const part: CadBoughtPart = { source, ...wanted, tab: tab.name, version: version.name };
    yield* change(threadId, (before) => {
      const others = before.filter((one) => !isPart(part)(one));
      return others.length >= MAX_PARTS
        ? Effect.fail(refuse("too-many-parts"))
        : Effect.succeed([...others, part]);
    });
    return { _tag: "loaded", part };
  });

  const read: CadBoughtParts["Service"]["read"] = ({ threadId }) =>
    loadList(threadId).pipe(
      Effect.map(({ parts }) => parts),
      (effect) => lock.withLock(threadId, effect),
    );

  const forget: CadBoughtParts["Service"]["forget"] = Effect.fn("CadBoughtParts.forget")(
    function* ({ threadId, ...part }) {
      const isIt = isPart(part);
      yield* change(threadId, (before) => Effect.succeed(before.filter((one) => !isIt(one))));
    },
  );

  return CadBoughtParts.of({
    load,
    forget,
    read,
    status: ({ threadId }) =>
      Stream.unwrap(
        Effect.map(PubSub.subscribe(changes), (announced) =>
          Stream.fromSubscription(announced).pipe(
            Stream.filter((changed) => changed === threadId),
            Stream.merge(Stream.make(threadId)),
            Stream.mapEffect(() => read({ threadId })),
          ),
        ),
      ),
  });
});

export const layer = Layer.effect(CadBoughtParts, make);
