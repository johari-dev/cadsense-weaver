#!/usr/bin/env node

// Rebuilds a CAD part with the server built in apps/server/dist, as release builds do with the finished
// package. So a check that no longer fits the worker fails on a pull request, and not on a release.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";

import { verifyCadRebuild } from "./lib/packaged-cad-rebuild.ts";

const command = Command.make(
  "verify-built-cad-rebuild",
  { executable: Flag.String("executable").pipe(Flag.withDescription("Electron, or the app.")) },
  Effect.fn(function* ({ executable }) {
    const path = yield* Path.Path;
    const dist = path.resolve(import.meta.dirname, "../apps/server/dist");
    yield* verifyCadRebuild({ executable, dist });
  }),
).pipe(Command.withDescription("Rebuild a CAD part with the built server."));

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
