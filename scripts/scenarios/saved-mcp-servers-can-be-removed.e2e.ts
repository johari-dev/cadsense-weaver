import { CommandId, McpServerName, ProjectId, type ServerSettingsPatch } from "@t3tools/contracts";
import { expect } from "e2e";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test } from "./app.ts";

const command = (secret: string) => ({
  enabled: true,
  transport: {
    type: "stdio" as const,
    command: "parts-server",
    args: [],
    env: [{ name: "PARTS_KEY", value: secret, sensitive: true }],
  },
});

/** The stored secrets of MCP servers, by file name. */
const secretFiles = () =>
  runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const files = yield* fs.readDirectory(path.join(T3_HOME, "userdata/secrets"));
      return files.filter((file) => file.startsWith("mcp-"));
    }),
  );

test("MCP servers saved in an earlier version can be seen and removed with their secrets", async ({
  t3,
  app,
  screen,
}) => {
  const origin = app.baseUrl ?? "";
  const folder = await t3.project("base", {});
  const projectId = ProjectId.make("saved-mcp-servers");
  const update = (patch: ServerSettingsPatch) =>
    runPromise(
      rpcClient(origin).pipe(
        Effect.flatMap((client) => client["server.updateSettings"]({ patch })),
        Effect.scoped,
      ),
    );
  await runPromise(
    rpcClient(origin).pipe(
      Effect.flatMap((client) =>
        client["projects.mutate"]({
          type: "project.create",
          commandId: CommandId.make("saved-mcp-servers"),
          projectId,
          title: "robot",
          workspaceRoot: `${folder}/robot`,
          createWorkspaceRootIfMissing: true,
        }),
      ),
      Effect.scoped,
    ),
  );
  t3.trackProject(projectId);
  const catalog = McpServerName.make("catalog");
  const notes = McpServerName.make("notes");
  await update({
    mcpServers: { [catalog]: command("one") },
    projectSettingsOverrides: {
      [projectId]: { mcpServers: { [catalog]: { enabled: false }, [notes]: command("two") } },
    },
    disabledAgentMcpServers: ["tickets"],
  });
  const left = async () => {
    const { mcpServers, projectSettingsOverrides, disabledAgentMcpServers } = await runPromise(
      rpcClient(origin).pipe(
        Effect.flatMap((client) => client["server.getSettings"]({})),
        Effect.scoped,
      ),
    );
    return {
      everywhere: Object.keys(mcpServers),
      robot: Object.keys(projectSettingsOverrides[projectId]?.mcpServers ?? {}),
      turnedOff: disabledAgentMcpServers,
      secrets: (await secretFiles()).length,
    };
  };
  expect(await left()).toEqual({
    everywhere: ["catalog"],
    robot: ["catalog", "notes"],
    turnedOff: ["tickets"],
    secrets: 2,
  });

  await t3.open("/settings/providers");
  const button = (name: string) => screen.getByRole("button", name, { exact: true });
  const removals = button("Remove catalog from Cadsense Weaver");
  await expect(screen.getByText("Saved MCP servers")).toBeVisible({ timeout: 30_000 });
  await expect(removals).toHaveCount(2);
  await expect(screen.getByText("Keeps a secret: PARTS_KEY")).toHaveCount(2);
  await screen.getByText("Saved MCP servers").scrollIntoView();
  await app.screenshot("saved-servers");

  // The one every project gets goes, and with it the project's switch for it.
  await removals.first().tap();
  await app.screenshot("confirm");
  await button("Remove").tap();
  // The page behind the question is hidden until the server is gone.
  await expect(screen.getByText("Remove catalog?")).toBeHidden();
  await expect(removals).toHaveCount(0);
  expect(await left()).toEqual({
    everywhere: [],
    robot: ["notes"],
    turnedOff: ["tickets"],
    secrets: 1,
  });

  await button("Remove notes from Cadsense Weaver").tap();
  await button("Remove").tap();
  await expect(screen.getByText("Remove notes?")).toBeHidden();
  await expect(button("Remove notes from Cadsense Weaver")).toBeHidden();

  // Nothing is left to show, so the section goes too.
  await button("Turn tickets back on for agents in Cadsense Weaver").tap();
  await expect(screen.getByText("Saved MCP servers")).toBeHidden();
  expect(await left()).toEqual({ everywhere: [], robot: [], turnedOff: [], secrets: 0 });
  await expect(button("Tools")).toBeHidden();
  await app.screenshot("nothing-left");
});

test("Deleting a project deletes the sign-in of its own MCP server", async ({ t3, app }) => {
  const origin = app.baseUrl ?? "";
  const folder = await t3.project("base", {});
  const projectId = ProjectId.make("signed-in-mcp-server");
  const name = McpServerName.make("wiki");
  const url = "https://wiki.example/mcp";
  const request = <A, E>(
    use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E>,
  ) => runPromise(rpcClient(origin).pipe(Effect.flatMap(use), Effect.scoped));
  await request((client) =>
    client["projects.mutate"]({
      type: "project.create",
      commandId: CommandId.make("signed-in-mcp-server"),
      projectId,
      title: "arm",
      workspaceRoot: `${folder}/arm`,
      createWorkspaceRootIfMissing: true,
    }),
  );
  const transport = { type: "http" as const, url, headers: [] };
  await request((client) =>
    client["server.updateSettings"]({
      patch: {
        projectSettingsOverrides: {
          [projectId]: { mcpServers: { [name]: { enabled: true, transport } } },
        },
      },
    }),
  );
  // The file an earlier version wrote for a sign-in, named after the server and its address.
  await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const key = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${name}\u0000${url}`),
      );
      yield* fs.writeFileString(
        path.join(T3_HOME, "userdata/secrets", `mcp-client-oauth-${key.slice(0, 32)}.bin`),
        `{"url":"${url}","accessToken":"a","refreshToken":"r"}`,
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  expect((await secretFiles()).length).toBe(1);

  await request((client) =>
    client["projects.mutate"]({
      type: "project.delete",
      commandId: CommandId.make("signed-in-mcp-server-delete"),
      projectId,
      force: true,
    }),
  );
  expect(await secretFiles()).toEqual([]);
});
