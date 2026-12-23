import type { RuntimeMode } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { rpcClient, runPromise, test } from "./app.ts";

test("/compact sent while the agent works waits for the turn", async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  // The showcase recording streams for several seconds, long enough to send into its turn.
  const thread = await t3.thread({
    project,
    title: "Long work",
    messages: ["Show me around"],
    model: "showcase",
  });
  await t3.open(thread);

  const composer = screen.getByRole("textbox");
  await composer.tap();
  await composer.pressSequentially("Show me again");
  await composer.press("Enter");
  await expect(screen.getByRole("button", "Stop generation")).toBeVisible();

  // The trailing space closes the slash menu so Enter sends instead of picking a command.
  await composer.pressSequentially("/compact ");
  await composer.press("Enter");
  await app.screenshot("compact-sent");
  await expect(screen.getByRole("button", "Edit queued message")).toBeVisible();

  // Returns the previous mode so the shared scenario server can be put back afterwards.
  const setRuntimeMode = (mode: RuntimeMode) =>
    runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(app.baseUrl ?? "");
        const previous = (yield* client["server.getSettings"]({})).defaultRuntimeMode;
        yield* client["server.updateSettings"]({ patch: { defaultRuntimeMode: mode } });
        return previous;
      }).pipe(Effect.scoped),
    );
  // An approval holds this turn open, so the queued command stays put while Send now is hovered.
  const previousMode = await setRuntimeMode("approval-required");
  try {
    const waiting = await t3.thread({
      project,
      title: "Waiting work",
      messages: ["Change the file"],
      model: "approval",
    });
    await t3.send(waiting, "/compact");
    await t3.open(waiting);
    await screen.getByRole("button", "Send now").hover();
    await expect(
      screen.getByText("Move this command to the front of the queue", { exact: false }),
    ).toBeVisible();
    await app.screenshot("send-now-tooltip");
  } finally {
    await setRuntimeMode(previousMode);
  }
});
