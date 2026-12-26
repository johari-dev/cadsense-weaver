import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CadError,
  CadRequestError,
  CommandId,
  OnshapeBlockedError,
  OnshapeSignedOutError,
  OnshapeUnavailableError,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import * as CadPartAndRobot from "../assembly/CadPartAndRobot.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadLinkProjects from "./CadLinkProjects.ts";

// The failures (P1 to P10) are in the lane's list for projects. Projects and their folders are real. What
// opens an assembly or a part has its own tests, and here only says whether it could.

const id = (digit: string) => digit.repeat(24);
const linkTo = (documentId: string, tab = id("a")) =>
  `https://cad.onshape.com/documents/${documentId}/w/${id("9")}/e/${tab}`;
const [ROBOT, OTHER] = [linkTo(id("d")), linkTo(id("e"))];
const PART = linkTo(id("d"), id("4"));
const thread = (name: string) => ThreadId.make(name);
const name = "Practice robot";

const layerProjects = ManagedProjectFolders.layer.pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: () => Effect.succeed(null),
        }),
      ),
    ),
  ),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSettings.layerTest()),
);

const makeWorld = Effect.gen(function* () {
  const cad = {
    refusal: null as CadError | null,
    /** Ends before the link is open. */
    wait: Effect.void as Effect.Effect<void>,
    tabName: "Whole robot",
    session: { _tag: "signed-in", accountId: id("c"), name: "Someone" } as object,
    opened: [] as Array<string>,
  };
  const open = (kind: string, threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* cad.wait;
      if (cad.refusal !== null) return yield* cad.refusal;
      cad.opened.push(`${kind} in ${threadId}`);
    });
  const layerCad = Layer.mergeAll(
    Layer.succeed(CadPartAndRobot.CadPartAndRobot, {
      openRobot: ({ threadId, url }: { threadId: ThreadId; url: string }) =>
        url === PART
          ? Effect.fail(new CadRequestError({ reason: "not-an-assembly" }))
          : open("robot", threadId),
      openPart: ({ threadId }: { threadId: ThreadId }) => open("part", threadId),
    } as never),
    Layer.succeed(CadAssemblies.CadAssemblies, {
      read: () => Effect.sync(() => ({ assembly: { name: cad.tabName } })),
    } as never),
    Layer.succeed(OnshapeBridge.OnshapeBridge, {
      call: () => Effect.never,
      session: Stream.suspend(() => Stream.make(cad.session as never)),
    }),
    Layer.succeed(CadMirror.CadMirror, {
      readDraft: () => Effect.sync(() => ({ manifest: { name: cad.tabName } })),
    } as never),
  );
  const context = yield* Layer.build(layerProjects.pipe(Layer.provideMerge(layerCad)));
  /** Each is as after a restart of the server. */
  const start = Layer.build(Layer.fresh(CadLinkProjects.layer)).pipe(
    Effect.map(Context.get(CadLinkProjects.CadLinkProjects)),
    Effect.provide(context),
  );
  const projects = Context.get(context, ProjectService.ProjectService);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { namedProjectsRoot } = Context.get(context, ManagedProjectFolders.ManagedProjectFolders);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const notes = path.join(stateDir, "cad-projects");
  const namesIn = (folder: string) =>
    fs.readDirectory(folder).pipe(
      Effect.map((names) => names.toSorted()),
      Effect.orElseSucceed((): Array<string> => []),
    );
  return {
    cad,
    start,
    links: yield* start,
    projects,
    notes,
    namedProjectsRoot,
    /** All that a link can leave behind. */
    left: Effect.all({
      titles: projects.snapshot.pipe(Effect.map((now) => now.projects.map(({ title }) => title))),
      folders: namesIn(namedProjectsRoot),
      notes: namesIn(notes),
    }),
    project: (projectId: ProjectId) =>
      projects.getById(projectId).pipe(Effect.map(Option.getOrThrow)),
  };
});
const NOTHING = { titles: [], folders: [], notes: [] };
const scenario = <E>(
  title: string,
  run: (
    world: Effect.Success<typeof makeWorld>,
  ) => Effect.Effect<
    void,
    E,
    | Scope.Scope
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ServerConfig.ServerConfig
  >,
) =>
  it.effect(title, () =>
    Effect.flatMap(makeWorld, run).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "cad-link-projects-test-" }).pipe(
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

scenario("P1 leaves nothing behind when the link does not open", ({ cad, links, left }) =>
  Effect.gen(function* () {
    for (const refusal of [
      new CadRequestError({ reason: "not-a-part-studio" }),
      new OnshapeSignedOutError(),
      new OnshapeUnavailableError({ maybeSent: true }),
      new OnshapeBlockedError({ reason: "limited" }),
    ]) {
      cad.refusal = refusal;
      const error = yield* links
        .open({ threadId: thread("one"), url: ROBOT, name })
        .pipe(Effect.flip);
      assert.deepStrictEqual(error, refusal);
      assert.deepStrictEqual(yield* left, NOTHING);
    }
    cad.refusal = null;
    // The same try again, once the user has done something about it.
    yield* links.open({ threadId: thread("one"), url: ROBOT, name });
    assert.deepStrictEqual(yield* left, {
      titles: [name],
      folders: ["practice-robot"],
      notes: [`${id("d")}.json`],
    });
  }),
);

scenario("P1 opens only a link to a tab as it is now", ({ cad, links, left }) =>
  Effect.gen(function* () {
    const document = `https://cad.onshape.com/documents/${id("d")}`;
    for (const [url, reason] of [
      [document, "no-tab"],
      [`${document}/v/${id("7")}/e/${id("a")}`, "saved-version"],
      ["my robot", "not-a-document"],
    ] as const)
      assert.deepStrictEqual(
        yield* links.open({ threadId: thread("one"), url, name }).pipe(Effect.flip),
        new CadRequestError({ reason }),
      );
    assert.deepStrictEqual(cad.opened, []);
    assert.deepStrictEqual(yield* left, NOTHING);
  }),
);

scenario("P2 makes nothing for a user who left meanwhile", ({ cad, links, left }) =>
  Effect.gen(function* () {
    const [asked, answered] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    cad.wait = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answered)));
    const opening = yield* links
      .open({ threadId: thread("one"), url: ROBOT, name })
      .pipe(Effect.forkChild);
    yield* Deferred.await(asked);
    yield* Fiber.interrupt(opening);
    yield* Deferred.succeed(answered, undefined);
    assert.deepStrictEqual(yield* left, NOTHING);
  }),
);

scenario(
  "P2 waits for the next sign-in when the user signs out meanwhile",
  ({ cad, links, left }) =>
    Effect.gen(function* () {
      const before = cad.session;
      cad.wait = Effect.sync(() => void (cad.session = { _tag: "signed-out" }));
      const open = links.open({ threadId: thread("one"), url: ROBOT, name });
      assert.deepStrictEqual(yield* Effect.flip(open), new OnshapeSignedOutError());
      assert.deepStrictEqual(yield* left, NOTHING);
      cad.session = before;
      cad.wait = Effect.void;
      yield* open;
      assert.deepStrictEqual((yield* left).titles, [name]);
    }),
);

scenario("P2 opens it again for whoever has signed in meanwhile", ({ cad, links, left }) =>
  Effect.gen(function* () {
    cad.wait = Effect.sync(() => void (cad.session = { ...cad.session, accountId: id("b") }));
    yield* links.open({ threadId: thread("one"), url: ROBOT, name });
    assert.deepStrictEqual(cad.opened, ["robot in one", "robot in one"]);
    assert.deepStrictEqual((yield* left).titles, [name]);
  }),
);

scenario("P3 P9 has one project for a document, whatever links lead to it", (world) =>
  Effect.gen(function* () {
    const { cad, links, start, projects, project, left } = world;
    const both = yield* Effect.forEach(
      [ROBOT, PART, ROBOT],
      (url, at) => links.open({ threadId: thread(`${at}`), url, name: at === 0 ? name : null }),
      { concurrency: "unbounded" },
    );
    const [{ projectId }] = both as [(typeof both)[number]];
    assert.strictEqual(new Set(both.map((one) => one.projectId)).size, 1);
    assert.deepStrictEqual(cad.opened.toSorted(), ["part in 1", "robot in 0", "robot in 2"]);
    yield* projects.update({ commandId: CommandId.make("rename"), projectId, title: "Ours" });
    const later = yield* (yield* start).open({
      threadId: thread("later"),
      url: PART,
      name: "Renamed in Onshape",
    });
    assert.deepStrictEqual(later, { projectId });
    assert.strictEqual((yield* project(projectId)).title, "Ours");
    assert.strictEqual((yield* left).folders.length, 1);
  }),
);

scenario(
  "P4 makes a new project when the old one is deleted, and brings back one that was put away",
  (world) =>
    Effect.gen(function* () {
      const { links, projects, project } = world;
      const fs = yield* FileSystem.FileSystem;
      const open = links.open({ threadId: thread("one"), url: ROBOT, name });
      const first = yield* open;
      yield* projects.delete({ commandId: CommandId.make("delete"), ...first });
      const second = yield* open;
      assert.notStrictEqual(second.projectId, first.projectId);
      const { workspaceRoot } = yield* project(second.projectId);
      yield* fs.remove(workspaceRoot, { recursive: true });
      assert.deepStrictEqual(yield* open, second);
      assert.isTrue(yield* fs.exists(workspaceRoot));
      // Both are gone, and the name of the folder is free again.
      yield* projects.delete({ commandId: CommandId.make("delete too"), ...second });
      yield* fs.remove(workspaceRoot, { recursive: true });
      const third = yield* open;
      assert.notStrictEqual(third.projectId, second.projectId);
      yield* projects.update({ commandId: CommandId.make("put away"), ...third, archived: true });
      assert.isNotNull((yield* project(third.projectId)).archivedAt);
      assert.deepStrictEqual(yield* open, third);
      assert.isNull((yield* project(third.projectId)).archivedAt);
      yield* projects.update({ commandId: CommandId.make("again"), ...third, archived: true });
      const { workspaceRoot: inTheWay } = yield* project(third.projectId);
      yield* fs.remove(inTheWay, { recursive: true });
      yield* fs.writeFileString(inTheWay, "");
      yield* Effect.flip(open);
      assert.isNotNull((yield* project(third.projectId)).archivedAt);
    }),
);

scenario("P5 lives with a note that nobody can read", ({ links, notes }) =>
  Effect.gen(function* () {
    const [fs, path] = [yield* FileSystem.FileSystem, yield* Path.Path];
    const other = yield* links.open({ threadId: thread("other"), url: OTHER, name: "Other" });
    yield* links.open({ threadId: thread("one"), url: ROBOT, name });
    yield* fs.writeFileString(path.join(notes, `${id("d")}.json`), "{ half");
    const next = yield* links.open({ threadId: thread("two"), url: ROBOT, name });
    assert.deepStrictEqual(
      yield* links.open({ threadId: thread("three"), url: ROBOT, name }),
      next,
    );
    assert.deepStrictEqual(
      yield* links.open({ threadId: thread("four"), url: OTHER, name }),
      other,
    );
  }),
);

scenario("P6 says that the project could not be made, and makes it at the next try", (world) =>
  Effect.gen(function* () {
    const { links, left, namedProjectsRoot: inTheWay } = world;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(inTheWay, "");
    const open = links.open({ threadId: thread("one"), url: ROBOT, name });
    assert.deepStrictEqual(
      yield* Effect.flip(open),
      new CadRequestError({ reason: "project-failed" }),
    );
    assert.deepStrictEqual((yield* left).titles, []);
    yield* fs.remove(inTheWay);
    yield* open;
    assert.deepStrictEqual((yield* left).titles, [name]);
  }),
);

scenario("P7 makes no project that no later link would find", ({ links, left, notes }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // As with a full disk: the note cannot be written.
    yield* fs.writeFileString(notes, "");
    const open = links.open({ threadId: thread("one"), url: ROBOT, name });
    assert.deepStrictEqual(
      yield* Effect.flip(open),
      new CadRequestError({ reason: "project-failed" }),
    );
    assert.deepStrictEqual(yield* left, NOTHING);
    yield* fs.remove(notes);
    yield* open;
    assert.deepStrictEqual((yield* left).titles, [name]);
  }),
);

scenario(
  "P8 P10 names each project, and gives each its own folder",
  ({ cad, links, left, project }) =>
    Effect.gen(function* () {
      const titleOf = (threadId: string, url: string, given: string | null) =>
        links.open({ threadId: thread(threadId), url, name: given }).pipe(
          Effect.flatMap(({ projectId }) => project(projectId)),
          Effect.map(({ title }) => title),
        );
      assert.strictEqual(yield* titleOf("1", linkTo(id("1")), name), name);
      assert.strictEqual(yield* titleOf("2", linkTo(id("2")), ` ${name}\n`), name);
      cad.tabName = " Side\nplate ";
      assert.strictEqual(yield* titleOf("3", linkTo(id("3"), id("4")), null), "Side plate");
      assert.strictEqual(yield* titleOf("4", linkTo(id("5")), " "), "Side plate");
      cad.tabName = "";
      assert.strictEqual(yield* titleOf("5", linkTo(id("6")), null), "Onshape project");
      assert.deepStrictEqual((yield* left).folders, [
        "onshape-project",
        "practice-robot",
        "practice-robot-2",
        "side-plate",
        "side-plate-2",
      ]);
    }),
);
