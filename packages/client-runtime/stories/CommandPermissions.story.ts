import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthPreviewOperateScope,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as EnvironmentSessions from "../src/state/environmentSessions.ts";
import { reconnectHost } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Commands } = Story;

describe("Spec: Command Permissions and Scope Enforcement", () => {
  it.effect("enforces memoization and static single- and multi-scope grants", () => {
    const target = Commands.host("target", { label: "Target Host" });
    const staticCases = [
      { method: WS_METHODS.serverRefreshProviders, scope: AuthOrchestrationReadScope },
      { method: WS_METHODS.serverReclaimDatabaseSpace, scope: AuthEnvironmentMaintainScope },
      { method: WS_METHODS.mcpGatewayRemoveServer, scope: AuthProvidersManageScope },
      { method: WS_METHODS.previewClose, scope: AuthPreviewOperateScope },
    ] as const;
    const secretScopes = [AuthSettingsWriteScope, AuthProvidersManageScope] as const;

    return Story.make({
      name: "permissions-static-and-multi-scope",
      hosts: [target],
    })(
      Commands.connect(target),
      Commands.grant(target, [AuthOrchestrationOperateScope]),

      // Referential memoization of permissionAtom.
      Commands.expectAllowed(target, WS_METHODS.projectsCreateFromThread, { memoized: true }),

      // Representative static single-scope commands.
      ...staticCases.flatMap(({ method, scope }) => [
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectDenied(target, method, { requiredPermission: scope }),
        Commands.grant(target, [scope]),
        Commands.expectAllowed(target, method),
        Commands.grant(target, []),
        Commands.expectDenied(target, method),
      ]),

      // Multi-scope command requires every listed grant.
      Commands.grant(target, [AuthOrchestrationOperateScope]),
      Commands.expectDenied(target, WS_METHODS.serverCheckSecretSource),
      ...secretScopes.flatMap((missing) => [
        Commands.grant(
          target,
          secretScopes.filter((scope) => scope !== missing),
        ),
        Commands.expectDenied(target, WS_METHODS.serverCheckSecretSource),
      ]),
      Commands.grant(target, secretScopes),
      Commands.expectAllowed(target, WS_METHODS.serverCheckSecretSource),
    );
  });

  it.effect(
    "reads scopes when a session names no permissions, and exact empty permissions as none",
    () => {
      const target = Commands.host("target", { label: "Target Host" });
      const denied = {
        requiredPermission: AuthPreviewOperateScope,
        requiredScope: AuthOrchestrationOperateScope,
      } as const;

      return Story.make({ name: "permissions-legacy-grants", hosts: [target] })(
        Commands.connect(target),
        Commands.setSession(target, {
          authenticated: true,
          scopes: [AuthPreviewOperateScope],
          permissions: [],
        }),
        Commands.expectDenied(target, WS_METHODS.previewClose, denied),

        Commands.setSession(target, {
          authenticated: true,
          scopes: [AuthPreviewOperateScope],
        }),
        Commands.expectAllowed(target, WS_METHODS.previewClose),

        Commands.setSession(target, null, { defaultScopes: [AuthPreviewOperateScope] }),
        Commands.expectAllowed(target, WS_METHODS.previewClose),
      );
    },
  );

  it.effect("suspends authorize while initial /api/auth/session is still in flight", () => {
    const target = Commands.host("target", { label: "Target Host" });

    return Story.make({ name: "permissions-gated-initial-session", hosts: [target] })(
      Commands.connect(target),
      Commands.gateSession(target, [AuthOrchestrationOperateScope]),
      Commands.authorize(target, WS_METHODS.projectsCreateFromThread, "start"),
      Commands.releaseSessionGate(target),
      Commands.authorize(target, WS_METHODS.projectsCreateFromThread, "await"),
    );
  });

  it.effect(
    "denies on session HTTP failure or unauthenticated state and preserves grants while refreshing",
    () => {
      const target = Commands.host("target", { label: "Target Host" });

      return Story.make({ name: "permissions-session-lifecycle-states", hosts: [target] })(
        Commands.connect(target),

        Commands.setSession(target, { httpStatus: 500 }, { expectTag: "Failure" }),
        Commands.expectDenied(target, WS_METHODS.projectsCreateFromThread),

        Commands.setSession(
          target,
          {
            authenticated: false,
            scopes: [AuthOrchestrationOperateScope],
            permissions: [AuthOrchestrationOperateScope],
          },
          { expectTag: "Success" },
        ),
        Commands.expectDenied(target, WS_METHODS.projectsCreateFromThread),

        Commands.grant(target, [AuthOrchestrationOperateScope], { expectTag: "Success" }),
        Commands.expectAllowed(target, WS_METHODS.projectsCreateFromThread),

        Commands.gateSession(target, [AuthOrchestrationOperateScope], { refresh: true }),
        Commands.expectAllowed(target, WS_METHODS.projectsCreateFromThread),
        Commands.releaseSessionGate(target, { awaitSettled: true }),
      );
    },
  );

  it.effect("rejects requestGuarded calls outside RpcPermissionGuard before the socket", () => {
    const target = Commands.host("target", { label: "Target Host" });

    return Story.make({ name: "permissions-unguarded-rpc-rejection", hosts: [target] })(
      Commands.connect(target),
      Commands.expectUnguardedRejected(target, WS_METHODS.previewClose, {
        threadId: ThreadId.make("thread"),
      }),
    );
  });

  it.effect(
    "single-flights concurrent EnvironmentSessions.authorize calls and invalidates cache on credential rotation",
    () => {
      const target = Commands.host("target-auth-service", { label: "Auth Service Host" });

      return Story.make({
        name: "permissions-sessions-single-flight-and-rotation",
        hosts: [target],
      })(
        Commands.connect(target, { bearerToken: "token-v1" }),
        Story.do(
          "coalesce concurrent authorize requests and invalidate cached grants on token replacement",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(target);
              const sessions = Context.get(
                state.runtimeContext(),
                EnvironmentSessions.EnvironmentSessions,
              );
              const started = yield* Deferred.make<void>();
              const release = yield* Deferred.make<void>();
              let sessionFetches = 0;

              host.setHttpHandler("/api/auth/session", ({ headers }) =>
                Effect.gen(function* () {
                  sessionFetches += 1;
                  const auth = headers.get("authorization");
                  if (sessionFetches === 1) {
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                  }
                  const scopes = auth === "Bearer token-v2" ? [AuthOrchestrationOperateScope] : [];
                  return Response.json({
                    authenticated: true,
                    auth: host.serverConfig.auth,
                    sessionMethod: "bearer-access-token",
                    role: "owner",
                    scopes,
                  });
                }),
              );

              // Three concurrent authorize calls must coalesce into one /api/auth/session request.
              const pending = yield* Effect.all(
                [
                  Effect.exit(
                    sessions.authorize(target.environmentId, WS_METHODS.projectsCreateFromThread),
                  ),
                  Effect.exit(
                    sessions.authorize(target.environmentId, WS_METHODS.projectsCreateFromThread),
                  ),
                  Effect.exit(
                    sessions.authorize(target.environmentId, WS_METHODS.projectsCreateFromThread),
                  ),
                ],
                { concurrency: "unbounded" },
              ).pipe(Effect.forkChild);
              yield* Deferred.await(started);
              yield* Deferred.succeed(release, undefined);
              const results = yield* Fiber.join(pending);
              expect(results.every(Exit.isFailure)).toBe(true);
              expect(sessionFetches).toBe(1);

              // A connection prepared with another credential must bust the 30s cache.
              state.platform.setPrimaryBearerToken("token-v2");
              yield* reconnectHost(state, target);
              yield* sessions
                .preparedConnection(target.environmentId)
                .pipe(
                  Stream.filter(
                    Option.exists((conn) => conn.httpAuthorization?.token === "token-v2"),
                  ),
                  Stream.runHead,
                );
              yield* sessions.authorize(target.environmentId, WS_METHODS.projectsCreateFromThread);
              expect(sessionFetches).toBe(2);
            }),
        ),
      );
    },
  );
});
