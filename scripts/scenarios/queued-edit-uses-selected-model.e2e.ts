import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test } from "./app.ts";

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const threadRuntimeSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = (yield* Path.Path).join(T3_HOME, "userdata/settings.json");
  const original = yield* fs.readFileString(settingsPath);
  const settings = yield* decodeSettings(original);
  return {
    supervise: fs.writeFileString(
      settingsPath,
      yield* encodeSettings({ ...settings, defaultRuntimeMode: "approval-required" }),
    ),
    restore: fs.writeFileString(settingsPath, original),
  };
});

test("A queued message runs with the model chosen while editing it", async ({
  t3,
  app,
  screen,
  browser,
}) => {
  const settings = await runPromise(threadRuntimeSettings);
  try {
    await runPromise(settings.supervise);
    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Queued model",
      messages: ["Change the file"],
      model: "approval",
    });
    await t3.send(thread, "Queued message");
    await t3.open(thread);
    await screen.getByRole("button", "Edit queued message").tap();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await browser.keyboard.type("Showcase");
    await browser.keyboard.press("Enter");
    await browser.keyboard.press("Escape");
    await screen.getByRole("button", "Update queued message", { exact: false }).tap();
    await screen.getByRole("button", "Approve", { exact: true }).tap();
    await expect
      .poll(async () => {
        const { messages, runs } = await t3.read(thread);
        const sent = messages.find((message) => message.text === "Queued message");
        const run = runs.find((candidate) => candidate.id === sent?.runId);
        return run?.status === "queued" ? null : run?.modelSelection.model;
      })
      .toBe("showcase");
    await app.screenshot("queued-model");
  } finally {
    await runPromise(settings.restore);
  }
});
