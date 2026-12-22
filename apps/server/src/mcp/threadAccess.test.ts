import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { threadNotFound } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "thread-access",
  thread: {
    threadId: ThreadId.make("thread:caller"),
    providerSessionId: "session:thread-access",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  capabilities: new Set(),
  issuedAt: 1,
};

const makeThreadsLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-access" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
  );
};

const lookUp = (existing: ReadonlyArray<ThreadId>, threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [index, id] of existing.entries()) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${index}:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:thread-access"),
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
    }
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* threadNotFound(threads, scope, threadId).pipe(Effect.flip);
  }).pipe(Effect.provide(makeThreadsLayer()));

it.effect("points an attached thread's thread_ context id at the thread it names", () =>
  Effect.gen(function* () {
    const pasted = ThreadId.make(`thread_${bareId}`);
    const error = yield* lookUp([bareId], pasted);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(`\`${pasted}\` is not a thread id. Pass \`${bareId}\` instead.`);
  }),
);

it.effect("names no other thread when the id matches none", () =>
  Effect.gen(function* () {
    const error = yield* lookUp([bareId], ThreadId.make("thread_unknown"));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe("Thread thread_unknown was not found.");
  }),
);
