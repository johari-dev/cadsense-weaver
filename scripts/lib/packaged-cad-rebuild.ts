import { extractFile } from "@electron/asar";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import bracket from "../../apps/server/src/mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };

const TIMEOUT = Duration.minutes(2);
const DIST = ["apps", "server", "dist"];

export class PackagedCadRebuildError extends Schema.TaggedError<PackagedCadRebuildError>()(
  "PackagedCadRebuildError",
  { asarPath: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `The packaged app cannot rebuild or draw CAD parts from ${this.asarPath}: ${this.detail}`;
  }
}

const Answer = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    stop: Schema.optionalKey(Schema.Unknown),
    modelId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeAnswer = Schema.decodeUnknownEffect(Answer);
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** What a built script loads: other scripts beside it, and workers by their address. */
const LOADED = /(?:\/assets\/|(?:from|import)\s*\(?\s*["'`]\.\/)([\w.-]+\.js)/g;

/** Throws when the page, or any script that it or its scripts load, is not in the archive. */
const checkPicturePage = (asarPath: string, path: Path.Path) => {
  // Archive entries are named with the host's separators.
  const read = (...name: ReadonlyArray<string>) =>
    extractFile(asarPath, path.join(...DIST, "client", ...name)).toString("utf8");
  const scripts = new Set<string>();
  const follow = (text: string) => {
    for (const [, script = ""] of text.matchAll(LOADED)) {
      if (scripts.has(script)) continue;
      scripts.add(script);
      follow(read("assets", script));
    }
  };
  follow(read("cad-picture.html"));
  if (![...scripts].some((script) => script.includes("worker")))
    throw new Error("It does not load the worker that draws.");
};

/**
 * Rebuilds a recorded part with the finished app, started as its server starts it: the app's own executable,
 * with the worker, the standard library and the geometry kernel inside its archive. Packaging can drop or
 * misplace any of them, and nothing else would show it before a user's first edit. Also checks that the page
 * that draws pictures for agents is there. The executable has to run on this machine.
 */
export const verifyPackagedCadRebuild = Effect.fn("verifyPackagedCadRebuild")(
  function* (input: { readonly executable: string; readonly asarPath: string }) {
    const { asarPath } = input;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fail = (detail: string) => new PackagedCadRebuildError({ asarPath, detail });

    yield* Effect.try({
      try: () => checkPicturePage(asarPath, path),
      catch: (cause) => fail(`its picture page is incomplete. ${String(cause)}`),
    });

    // A virus scanner can hold a file in there, which says nothing about the package.
    const folder = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ prefix: "cadsense-weaver-cad-rebuild-" }),
      (created) => Effect.ignore(fs.remove(created, { recursive: true })),
    );
    const request = {
      id: 1,
      draft: "check",
      features: bracket.features,
      sketchText: null,
      mayFail: [],
      onshape: null,
      modelPath: path.join(folder, "model.cadm"),
    };
    const { ELECTRON_NO_ASAR: _asar, NODE_OPTIONS: _options, ...env } = process.env;
    const dist = path.join(asarPath, ...DIST);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        input.executable,
        [
          "--no-global-search-paths",
          // As in LocalBuilder.ts.
          "--max-old-space-size=2048",
          path.join(dist, "cad-local-worker.mjs"),
          path.join(dist, "featurescript-std"),
        ],
        {
          cwd: folder,
          stdin: Stream.make(`${encodeRequest(request)}\n`).pipe(Stream.encodeText),
          env: { ...env, ELECTRON_RUN_AS_NODE: "1", NODE_PATH: "" },
        },
      ),
    );
    const text = (stream: typeof child.stdout) => Stream.mkString(Stream.decodeText(stream));
    // Until it is gone, Windows does not let its folder be removed.
    const [output, errors] = yield* Effect.all(
      [text(child.stdout), text(child.stderr), Effect.ignore(child.exitCode)],
      { concurrency: "unbounded" },
    );
    const last = output.trim().split("\n").at(-1) ?? "";
    const answer = yield* decodeAnswer(last).pipe(Effect.orElseSucceed(() => null));
    if (answer?.type !== "built")
      return yield* fail(`its worker ended early. ${errors.slice(-2_000)}`);
    if (answer.stop !== null || !answer.modelId)
      return yield* fail(`its worker did not build the whole part. ${last.slice(-2_000)}`);
    yield* Effect.log(
      `[desktop-artifact] Rebuilt a part of ${bracket.features.length} features from the package.`,
    );
  },
  (effect, { asarPath }) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () =>
          Effect.fail(
            new PackagedCadRebuildError({ asarPath, detail: "its worker did not finish in time." }),
          ),
      }),
    ),
);
