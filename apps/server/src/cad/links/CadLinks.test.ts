import { assert, it } from "@effect/vitest";
import {
  type OnshapeError,
  OnshapeBlockedError,
  OnshapeSignedOutError,
  OnshapeTooLargeError,
  OnshapeUnavailableError,
  OnshapeUserId,
  OnshapeVersionMismatchError,
  OnshapeWrongAccountError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadLinks from "./CadLinks.ts";

// The failures (L1 to L13) are in the lane's list for links. Nobody has seen the answer that describes a
// document yet. This one is as Onshape's own API description has it.

const id = (digit: string) => digit.repeat(24);
const [DOCUMENT, MAIN, BRANCH, ROBOT, PLATE, NOTES, VERSION, STATE] = [
  "d",
  "9",
  "8",
  "a",
  "4",
  "5",
  "7",
  "1",
].map(id) as [string, string, string, string, string, string, string, string];
const accountId = OnshapeUserId.make(id("c"));
const SITE = "https://cad.onshape.com/documents";
const linkTo = (tab: string, at = `w/${MAIN}`) => `${SITE}/${DOCUMENT}/${at}/e/${tab}`;

const TABS = [
  { id: ROBOT, name: "Whole robot", elementType: "ASSEMBLY" },
  { id: PLATE, name: "Side plate", elementType: "PARTSTUDIO" },
  { id: NOTES, name: "Notes", elementType: "BLOB" },
];
const ABOUT = {
  jsonType: "document",
  id: DOCUMENT,
  name: "Practice robot",
  defaultWorkspace: { id: MAIN, name: "Main" },
  permission: "FULL",
};

const makeWorld = () => {
  const onshape = {
    about: { status: 200, body: ABOUT } as { status: number; body: unknown } | OnshapeError,
    /** Of everything else in the document. */
    status: 200,
    tabs: TABS as ReadonlyArray<object>,
    session: { _tag: "signed-in", accountId, name: "Someone" } as object,
    /** Who is signed in once the first answer is here. */
    meanwhile: null as object | null,
    asked: [] as Array<string>,
    askedBy: [] as Array<string | undefined>,
  };
  const bridge = OnshapeBridge.OnshapeBridge.of({
    call: (call) =>
      Effect.suspend(() => {
        onshape.asked.push(call.path);
        onshape.askedBy.push(call.accountId);
        onshape.session = onshape.meanwhile ?? onshape.session;
        const about = call.path === `/documents/${DOCUMENT}` ? onshape.about : null;
        if (about !== null && "_tag" in about) return Effect.fail(about);
        const body = call.path.endsWith("/elements") ? onshape.tabs : { microversion: STATE };
        const { status, body: found } = about ?? { status: onshape.status, body };
        return Effect.succeed({ status, headers: {}, body: found });
      }),
    session: Stream.suspend(() => Stream.make(onshape.session as never)),
  });
  const layer = CadLinks.layer.pipe(
    Layer.provide(Layer.succeed(OnshapeBridge.OnshapeBridge)(bridge)),
  );
  const read = (url: string) =>
    CadLinks.CadLinks.pipe(
      Effect.flatMap((links) => links.read({ url })),
      Effect.provide(layer),
    );
  /** Why it is refused, by the name of the error or of the reason. */
  const refusal = (url: string) =>
    read(url).pipe(
      Effect.flip,
      Effect.map((error) => (error._tag === "CadRequestError" ? error.reason : error._tag)),
    );
  return { onshape, read, refusal };
};

const ROBOT_TAB = {
  _tag: "tab",
  url: linkTo(ROBOT),
  name: "Practice robot",
  isViewOnly: false,
  hasConfiguration: false,
} as const;

it.effect("knows the tab in every way a link can be copied, with one question", () =>
  Effect.gen(function* () {
    const { onshape, read } = makeWorld();
    for (const url of [
      linkTo(ROBOT),
      `${linkTo(ROBOT)}/`,
      `  ${linkTo(ROBOT)}\n`,
      linkTo(ROBOT).replace("https://", ""),
      linkTo(ROBOT).replace("https://", "http://"),
      linkTo(ROBOT).replace("https://", "https:/"),
      linkTo(ROBOT).replace("https://", "https://someone@"),
      `${linkTo(ROBOT)}?renderMode=0&uiState=${id("e")}#here`,
      `${linkTo(ROBOT)}?configuration=default`,
    ]) {
      onshape.asked.length = 0;
      assert.deepStrictEqual(yield* read(url), ROBOT_TAB, url);
      assert.deepStrictEqual(onshape.asked, [`/documents/${DOCUMENT}`]);
    }
    // L9: a branch stays a branch, and L11.
    const onBranch = linkTo(ROBOT, `w/${BRANCH}`);
    assert.deepStrictEqual(yield* read(`${onBranch}?configuration=List_a%3DLong`), {
      ...ROBOT_TAB,
      url: onBranch,
      hasConfiguration: true,
    });
  }),
);

it.effect("asks Onshape nothing about what is no document", () =>
  Effect.gen(function* () {
    const { onshape, refusal } = makeWorld();
    for (const url of [
      "my robot",
      "https://example.com/part",
      `https://example.com/documents/${DOCUMENT}`,
      `https://cad.onshape.com.example.com/documents/${DOCUMENT}`,
      "https://cad.onshape.com/signin",
      `${SITE}/short/w/${MAIN}/e/${ROBOT}`,
      `${linkTo(ROBOT)}/more`,
      `ftp://cad.onshape.com/documents/${DOCUMENT}`,
      `mailto:a@cad.onshape.com/documents/${DOCUMENT}`,
      `https://cad.onshape.com:8443/documents/${DOCUMENT}`,
    ])
      assert.strictEqual(yield* refusal(url), "not-a-document", url);
    for (const url of [
      `https://team.onshape.com/documents/${DOCUMENT}/w/${MAIN}/e/${ROBOT}`,
      `team.onshape.com/documents/${DOCUMENT}`,
    ])
      assert.strictEqual(yield* refusal(url), "company-address", url);
    assert.deepStrictEqual(onshape.asked, []);
  }),
);

it.effect("lets a link through that Onshape does not describe, and only then", () =>
  Effect.gen(function* () {
    const { onshape, read, refusal } = makeWorld();
    const unnamed = { ...ROBOT_TAB, name: null };
    for (const about of [
      { status: 400, body: {} },
      { status: 403, body: { message: "No." } },
      { status: 404, body: {} },
      { status: 200, body: "<html>" },
      { status: 200, body: { name: 5, defaultWorkspace: null, permission: "SOMETHING" } },
      new OnshapeUnavailableError({ maybeSent: true }),
      new OnshapeTooLargeError({ limitBytes: 1 }),
    ]) {
      onshape.about = about;
      assert.deepStrictEqual(yield* read(linkTo(ROBOT)), unnamed);
    }
    // L6: these are about the user, so the link waits for them.
    for (const error of [
      new OnshapeSignedOutError(),
      new OnshapeBlockedError({ reason: "limited" }),
      new OnshapeWrongAccountError({ expected: accountId, actual: OnshapeUserId.make(id("b")) }),
    ]) {
      onshape.about = error;
      assert.strictEqual(yield* refusal(linkTo(ROBOT)), error._tag);
    }
    onshape.session = { _tag: "signed-out" };
    onshape.asked.length = 0;
    assert.strictEqual(yield* refusal(linkTo(ROBOT)), "OnshapeSignedOutError");
    assert.deepStrictEqual(onshape.asked, []);
  }),
);

it.effect("says that this account has no access, once two answers say so", () =>
  Effect.gen(function* () {
    const { onshape, read, refusal } = makeWorld();
    onshape.about = { status: 404, body: {} };
    onshape.status = 403;
    for (const url of [linkTo(ROBOT), linkTo(ROBOT, `v/${VERSION}`), `${SITE}/${DOCUMENT}`])
      assert.strictEqual(yield* refusal(url), "no-access", url);
    assert.strictEqual(yield* refusal(`${SITE}/${DOCUMENT}/w/${MAIN}`), "no-access");
    // Anything else is no such answer, and opening the tab asks for nothing of this.
    for (const status of [400, 408, 500]) {
      onshape.status = status;
      assert.deepStrictEqual(yield* read(linkTo(ROBOT)), { ...ROBOT_TAB, name: null });
      assert.strictEqual(yield* refusal(`${SITE}/${DOCUMENT}`), "no-tab");
    }
  }),
);

it.effect("asks again as whoever is signed in by now, and not without anybody", () =>
  Effect.gen(function* () {
    const { onshape, read, refusal } = makeWorld();
    const before = onshape.session;
    // As the desktop app says it, which knows only that there is no answer for this account.
    for (const about of [
      new OnshapeUnavailableError({ maybeSent: true }),
      new OnshapeTooLargeError({ limitBytes: 1 }),
      new OnshapeVersionMismatchError({ expected: "v17", actual: "v18" }),
    ]) {
      onshape.about = about;
      onshape.session = before;
      onshape.meanwhile = { _tag: "signed-out" };
      assert.strictEqual(yield* refusal(linkTo(ROBOT)), "OnshapeSignedOutError");

      onshape.session = before;
      onshape.meanwhile = { ...before, accountId: id("b") };
      onshape.askedBy.length = 0;
      assert.deepStrictEqual(yield* read(linkTo(ROBOT)), { ...ROBOT_TAB, name: null });
      assert.deepStrictEqual(onshape.askedBy, [accountId, id("b")]);
    }
  }),
);

it.effect("leads from a saved version to the same tab in main", () =>
  Effect.gen(function* () {
    const { onshape, read, refusal } = makeWorld();
    const name = "Practice robot";
    for (const at of [`v/${VERSION}`, `m/${STATE}`])
      assert.deepStrictEqual(yield* read(linkTo(ROBOT, at)), {
        _tag: "version",
        mainUrl: linkTo(ROBOT),
        name,
      });
    const configured = yield* read(`${linkTo(ROBOT, `v/${VERSION}`)}?configuration=List_a%3DLong`);
    assert.strictEqual(configured._tag, "version");
    if (configured._tag === "version")
      assert.deepStrictEqual(yield* read(configured.mainUrl), {
        ...ROBOT_TAB,
        hasConfiguration: true,
      });
    assert.deepStrictEqual(yield* read(`${SITE}/${DOCUMENT}/v/${VERSION}`), {
      _tag: "version",
      mainUrl: `${SITE}/${DOCUMENT}/w/${MAIN}`,
      name,
    });
    // Without the main workspace nobody knows where "now" is.
    onshape.about = { status: 500, body: {} };
    assert.strictEqual(yield* refusal(linkTo(ROBOT, `v/${VERSION}`)), "saved-version");
  }),
);

it.effect("offers the assemblies and Part Studios of a document without a tab", () =>
  Effect.gen(function* () {
    const { onshape, read, refusal } = makeWorld();
    const tabs = [
      { url: linkTo(ROBOT), name: "Whole robot", kind: "assembly" as const },
      { url: linkTo(PLATE), name: "Side plate", kind: "part-studio" as const },
    ];
    const document = {
      _tag: "document" as const,
      name: "Practice robot",
      isViewOnly: false,
      tabs,
    };
    assert.deepStrictEqual(yield* read(`${SITE}/${DOCUMENT}`), document);
    assert.deepStrictEqual(yield* read(`${SITE}/${DOCUMENT}/w/${MAIN}`), document);

    onshape.tabs = [TABS[2]!, TABS[0]!];
    assert.deepStrictEqual(yield* read(`${SITE}/${DOCUMENT}`), ROBOT_TAB);
    onshape.tabs = [TABS[2]!];
    assert.strictEqual(yield* refusal(`${SITE}/${DOCUMENT}`), "no-cad");

    onshape.tabs = TABS;
    onshape.about = { status: 404, body: {} };
    assert.deepStrictEqual(yield* read(`${SITE}/${DOCUMENT}/w/${MAIN}`), {
      ...document,
      name: null,
    });
    assert.strictEqual(yield* refusal(`${SITE}/${DOCUMENT}`), "no-tab");
  }),
);

it.effect("gives a name that fits on one line, and who may only look", () =>
  Effect.gen(function* () {
    const { onshape, read } = makeWorld();
    const reads = (about: object) => {
      onshape.about = { status: 200, body: { ...ABOUT, ...about } };
      return Effect.map(read(linkTo(ROBOT)), (link) => link as typeof ROBOT_TAB);
    };
    assert.strictEqual(
      (yield* reads({ name: "  Practice\n\t robot \u0000 " })).name,
      "Practice robot",
    );
    assert.strictEqual((yield* reads({ name: " \n " })).name, null);
    const long = (yield* reads({ name: "🤖".repeat(5_000) })).name;
    assert.strictEqual(long, "🤖".repeat(100));
    for (const permission of ["ANONYMOUS_ACCESS", "READ", "READ_COPY_EXPORT", "COMMENT"])
      assert.isTrue((yield* reads({ permission })).isViewOnly, permission);
    for (const permission of ["WRITE", "RESHARE", "FULL", "OWNER", "NEW_KIND", undefined])
      assert.isFalse((yield* reads({ permission })).isViewOnly, permission);
  }),
);
