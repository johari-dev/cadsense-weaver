import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { StorageCleanupSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "./config.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as Settings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";

const settings: StorageCleanupSettings = { browserArtifactsAfterDays: 1, logsAfterDays: 1 };

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  Effect.map(fs.stat(file), (stat) => Number(Option.getOrThrow(stat.blocks)) * 512);

/** Runs the cleanup once over a fresh data folder that `prepare` fills. */
const layerData = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-storage-cleanup-" }),
  Settings.layerTest({ storageCleanup: settings }),
  Sqlite.layerMemory,
).pipe(Layer.provideMerge(NodeServices.layer));

const runNow = Effect.flatMap(StorageCleanup.StorageCleanup, (service) => service.runNow).pipe(
  Effect.provide(StorageCleanup.layer),
);

describe("storage cleanup", () => {
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
      yield* fs.makeDirectory(config.logsDir, { recursive: true });
      const screenshot = `${config.browserArtifactsDir}/one.png`;
      const video = `${config.browserArtifactsDir}/two.webm`;
      const currentLog = `${config.logsDir}/server.log`;
      const rotatedLog = `${currentLog}.1`;
      yield* fs.writeFileString(screenshot, "capture");
      yield* fs.writeFileString(video, "start");
      yield* fs.truncate(video, 1024 * 1024);
      yield* fs.writeFileString(currentLog, "current");
      yield* fs.writeFileString(rotatedLog, "log");
      yield* fs.link(currentLog, `${currentLog}.2`);
      for (const file of [screenshot, video, currentLog, rotatedLog]) {
        yield* fs.utimes(file, 1, 1);
      }
      const artifactBytes =
        (yield* allocatedBytes(fs, screenshot)) + (yield* allocatedBytes(fs, video));
      const logBytes = yield* allocatedBytes(fs, rotatedLog);
      const report = yield* runNow;
      expect(report.entries).toMatchObject([
        {
          kind: "browser-artifacts",
          outcome: "removed",
          reason: "Removed 2 browser artifacts",
          bytes: artifactBytes,
          files: 2,
        },
        {
          kind: "logs",
          outcome: "removed",
          reason: "Removed 2 rotated logs",
          bytes: logBytes,
          files: 2,
        },
      ]);
      expect(report.bytesFreed).toBe(artifactBytes + logBytes);
      expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
      expect(yield* fs.readFileString(currentLog)).toBe("current");
      expect(yield* fs.exists(rotatedLog)).toBe(false);
      expect(yield* fs.exists(`${currentLog}.2`)).toBe(false);
    }).pipe(Effect.provide(layerData)),
  );

  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated log" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
        if (linked === "home") {
          yield* fs.symlink(`${disk}/real`, `${disk}/home`);
        } else {
          yield* fs.makeDirectory(`${disk}/home`);
          yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
        }
        yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
        yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
        const report = yield* runNow.pipe(
          Effect.provideService(ServerConfig.ServerConfig, {
            ...config,
            logsDir: `${disk}/home/logs`,
          }),
        );
        expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
          { outcome, reason },
        ]);
        expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
      }).pipe(Effect.provide(layerData)),
  );
});
