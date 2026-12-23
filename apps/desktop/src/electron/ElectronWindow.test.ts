import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";
import { beforeEach, vi } from "vite-plus/test";

const { browserWindowMock, getAllWindowsMock } = vi.hoisted(() => ({
  browserWindowMock: vi.fn(function BrowserWindowMock() {}),
  getAllWindowsMock: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: Object.assign(browserWindowMock, { getAllWindows: getAllWindowsMock }),
}));

import * as ElectronWindow from "./ElectronWindow.ts";

const layerTest = ElectronWindow.layer.pipe(
  Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
);

describe("ElectronWindow", () => {
  beforeEach(() => {
    browserWindowMock.mockReset();
    getAllWindowsMock.mockReset();
  });

  it.effect("never falls back to an auxiliary window as the main window", () =>
    Effect.gen(function* () {
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const auxiliary = yield* electronWindow.create({}, { auxiliary: true });
      const ordinary = { isDestroyed: () => false } as unknown as Electron.BrowserWindow;
      Object.assign(auxiliary, { isDestroyed: () => false });

      getAllWindowsMock.mockReturnValue([auxiliary]);
      assert.isTrue((yield* electronWindow.currentMainOrFirst)._tag === "None");

      getAllWindowsMock.mockReturnValue([auxiliary, ordinary]);
      const current = yield* electronWindow.currentMainOrFirst;
      assert.isTrue(current._tag === "Some" && current.value === ordinary);
    }).pipe(Effect.provide(layerTest)),
  );
});
