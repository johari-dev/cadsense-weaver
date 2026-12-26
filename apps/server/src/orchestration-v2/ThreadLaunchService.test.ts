import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ChatAttachmentId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

const layerLaunchFixture = (workspaceRoot: string) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: workspaceRoot,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
  });
  const overrides = Layer.mergeAll(
    DocumentText.layer,
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
        }),
      ),
    ),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeed("/scratch"),
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides)));
};

const withFolder = <A, E>(
  prefix: string,
  run: (folder: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* run(yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withFolder("launch-concurrent-", (folder) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const request = launchInput({ command: "command:launch:concurrent", message: "Race me" });
      const results = yield* Effect.all(
        [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
        { concurrency: "unbounded" },
      );
      const winner = results.find(Exit.isSuccess);
      assert.isDefined(winner);
      const threadId = winner!.value.threadId;
      for (const result of results) {
        if (Exit.isSuccess(result)) {
          assert.equal(result.value.threadId, threadId);
          continue;
        }
        const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
        assert.equal(error._tag, "ThreadLaunchError");
        const retried = yield* launches.launch(request);
        assert.equal(retried.threadId, threadId);
      }

      const replayed = yield* launches.launch(request);
      assert.equal(replayed.threadId, threadId);

      const listed = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      assert.equal(listed.length, 1);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.messages.length, 1);
      assert.equal(projection.runs.length, 1);
    }).pipe(Effect.provide(layerLaunchFixture(folder))),
  ),
);

const pendingLaunch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const image = {
    type: "image" as const,
    id: ChatAttachmentId.make(createPendingAttachmentId()),
    name: "screen.png",
    mimeType: "image/png",
    sizeBytes: 3,
  };
  const pendingPath = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
  yield* fs.writeFileString(pendingPath, "png");
  const request = {
    ...launchInput({ command: "command:launch:upload" }),
    threadId: ThreadId.make("thread-upload"),
    initialMessage: { text: "See image", attachments: [image] },
  };
  return { request, attachmentsDir, pendingPath };
});

const launchWithVerificationFailure = Effect.fn(function* (
  request: ThreadLaunch.ThreadLaunchInput,
  failure: "shell read failure" | "project mismatch",
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const error = yield* ThreadMessageIntake.launchThread(request).pipe(
    Effect.provide(Layer.fresh(ThreadLaunch.layer)),
    Effect.provideService(ThreadManagement.ThreadManagementService, {
      ...threads,
      getThreadShell: (threadId) =>
        failure === "shell read failure"
          ? Effect.fail(new OrchestratorProjectionError({ threadId }))
          : threads
              .getThreadShell(threadId)
              .pipe(
                Effect.map((shell) => shell && { ...shell, projectId: ProjectId.make("other") }),
              ),
    }),
    Effect.flip,
  );
  assert.instanceOf(error, ThreadLaunch.ThreadLaunchError);
  if (failure === "shell read failure") {
    assert.instanceOf(error.cause, OrchestratorProjectionError);
  } else {
    assert.equal(error.cause, "Project identity changed.");
  }
});

it.live.each(["shell read failure", "project mismatch"] as const)(
  "keeps the committed upload and releases the replay copy on %s",
  (failure) =>
    withFolder("launch-upload-", (folder) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { request, attachmentsDir, pendingPath } = yield* pendingLaunch;
        yield* launchWithVerificationFailure(request, failure);
        const { messages } = yield* threads.getThreadProjection(request.threadId);
        const attachment = messages[0]!.attachments[0]!;
        const committedPath = resolveAttachmentPath({ attachmentsDir, attachment })!;
        assert.notEqual(committedPath, pendingPath);
        assert.equal(yield* fs.readFileString(committedPath), "png");

        yield* launchWithVerificationFailure(request, failure);
        assert.sameMembers(yield* fs.readDirectory(attachmentsDir), [
          path.basename(pendingPath),
          path.basename(committedPath),
        ]);
      }).pipe(Effect.provide(layerLaunchFixture(folder))),
    ),
);

it.live("releases unused copies on a missing project and before a reused thread's message", () =>
  withFolder("launch-unused-", (folder) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { request, attachmentsDir } = yield* pendingLaunch;
      const original = yield* fs.readDirectory(attachmentsDir);
      const missing = yield* ThreadMessageIntake.launchThread({
        ...request,
        projectId: ProjectId.make("missing"),
      }).pipe(Effect.flip);
      assert.instanceOf(missing, ThreadLaunch.ThreadLaunchError);
      assert.equal(missing.cause, "Project not found.");
      assert.deepEqual(yield* fs.readDirectory(attachmentsDir), original);

      yield* launches.launch(launchInput({ command: "command:empty", thread: request.threadId }));
      yield* launchWithVerificationFailure(
        { ...request, reuseExistingThread: true },
        "shell read failure",
      );
      assert.deepEqual(yield* fs.readDirectory(attachmentsDir), original);
    }).pipe(Effect.provide(layerLaunchFixture(folder))),
  ),
);
