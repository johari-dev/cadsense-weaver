import { assert, it } from "@effect/vitest";
import {
  type McpServerConfig,
  McpServerName,
  ProjectId,
  type ProjectSettingsOverrides,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { storeSignIn } from "./McpClientOAuth.testkit.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpSavedServers from "./McpSavedServers.ts";

const name = McpServerName.make("shared");
const project = ProjectId.make("project-a");
const other = ProjectId.make("project-b");
const url = "https://shared.example/mcp";
const at = (address: string): McpServerConfig => ({
  enabled: true,
  transport: { type: "http", url: address, headers: [] },
});

/** Saved servers, and a sign-in for `url` in a real secret store. */
const withSaved = <A, E>(
  saved: {
    readonly environment?: McpServerConfig;
    readonly projects?: Readonly<Record<ProjectId, ProjectSettingsOverrides>>;
    readonly signOutFails?: boolean;
  },
  body: (input: {
    readonly remove: McpSavedServers.McpSavedServers["Service"]["remove"];
    /** What is left: the environment's server, each project's entry, and the sign-in. */
    readonly left: Effect.Effect<{
      readonly environment: McpServerConfig | undefined;
      readonly projects: Readonly<Record<string, unknown>>;
      readonly signIn: boolean;
    }>;
  }) => Effect.Effect<A, E>,
) => {
  // The one failure a removal must survive: the store can't delete.
  const layerStore = Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.map(ServerSecretStore.ServerSecretStore, (store) =>
      saved.signOutFails ? { ...store, remove: () => store.remove("not a name/") } : store,
    ),
  ).pipe(Layer.provide(ServerSecretStore.layer));
  const layer = McpSavedServers.layer.pipe(
    Layer.provide(McpGateway.layer),
    Layer.provideMerge(McpClientOAuth.layer),
    Layer.provideMerge(layerStore),
    Layer.provideMerge(
      ServerSettings.ServerSettingsService.layerTest({
        mcpServers: saved.environment === undefined ? {} : { [name]: saved.environment },
        projectSettingsOverrides: saved.projects ?? {},
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-saved-servers-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
  );
  return Effect.gen(function* () {
    const service = yield* McpSavedServers.McpSavedServers;
    const settings = yield* ServerSettings.ServerSettingsService;
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const signedIn: ResolvedMcpServer = { name, transport: { type: "http", url, headers: [] } };
    yield* storeSignIn(signedIn, "https://shared.example");
    return yield* body({
      remove: service.remove,
      left: Effect.gen(function* () {
        const current = yield* settings.getSettings;
        return {
          environment: current.mcpServers[name],
          projects: Object.fromEntries(
            Object.entries(current.projectSettingsOverrides).flatMap(([id, overrides]) =>
              Object.values(overrides.mcpServers ?? {}).map((entry) => [id, entry] as const),
            ),
          ),
          signIn: yield* oauth.holdsToken(signedIn),
        };
      }).pipe(Effect.orDie),
    });
  }).pipe(Effect.provide(layer));
};

it.effect("removes a server with its sign-in and the projects' switches for it", () =>
  withSaved(
    {
      environment: at(url),
      projects: { [project]: { mcpServers: { [name]: { enabled: false } } } },
    },
    ({ remove, left }) =>
      Effect.gen(function* () {
        yield* remove({ server: name, projectId: null });
        const nothing = { environment: undefined, projects: {}, signIn: false };
        assert.deepStrictEqual(yield* left, nothing);
        // Another window may ask again.
        yield* remove({ server: name, projectId: null });
        assert.deepStrictEqual(yield* left, nothing);
      }),
  ),
);

it.effect(
  "keeps the sign-in until the last server of that name goes, even when both go at once",
  () =>
    Effect.gen(function* () {
      const theirs = at("https://other.example/mcp");
      const saved = {
        environment: at(url),
        projects: {
          [project]: { mcpServers: { [name]: theirs } },
          [other]: { mcpServers: { [name]: { enabled: false } } },
        },
      };
      yield* withSaved(saved, ({ remove, left }) =>
        Effect.gen(function* () {
          // A project's switch is no server, and its own server of that name is another one.
          yield* remove({ server: name, projectId: other });
          yield* remove({ server: name, projectId: null });
          assert.deepStrictEqual(yield* left, {
            environment: undefined,
            projects: { [project]: theirs },
            signIn: true,
          });
        }),
      );
      yield* withSaved(saved, ({ remove, left }) =>
        Effect.gen(function* () {
          yield* Effect.all(
            [
              remove({ server: name, projectId: null }),
              remove({ server: name, projectId: project }),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(yield* left, {
            environment: undefined,
            projects: {},
            signIn: false,
          });
        }),
      );
    }),
);

it.effect("changes nothing when the sign-in can't be deleted", () =>
  withSaved(
    {
      environment: at(url),
      projects: { [project]: { mcpServers: { [name]: { enabled: false } } } },
      signOutFails: true,
    },
    ({ remove, left }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(remove({ server: name, projectId: null }));
        assert.include(error.detail, "Couldn't sign out");
        assert.deepStrictEqual(yield* left, {
          environment: at(url),
          projects: { [project]: { enabled: false } },
          signIn: true,
        });
      }),
  ),
);
