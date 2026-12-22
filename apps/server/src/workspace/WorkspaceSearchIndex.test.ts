import { FileFinder, type GrepResult } from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it.live("keeps leading file filters in case-insensitive regex searches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-regex-filters-" });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.makeDirectory(path.join(cwd, "other"));
    yield* fileSystem.writeFileString(path.join(cwd, "src/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "src/api.ts"), "fetch('/API/Users')\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.js"), "HELLO\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string) =>
      searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
    const paths = (query: string) =>
      search(query).pipe(
        Effect.map((result) => result.matches.map((match) => match.path).toSorted()),
      );

    expect(yield* paths("src/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("!other/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("*.js hel+o")).toEqual(["other/app.js"]);
    expect(yield* paths("Api/uSERS")).toEqual(["src/api.ts"]);
    expect(yield* paths("src/ api/users")).toEqual(["src/api.ts"]);
    expect(yield* paths("/api/")).toEqual(["src/api.ts"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// fff reads HOME on Linux and macOS but the user profile on Windows, so a temp HOME cannot stand in there.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to index a workspace rooted at the home directory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-home-" }),
        );
        yield* fs.makeDirectory(path.join(home, "OneDrive", "Remix"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "OneDrive", "Remix", "part.stl"), "solid part\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("HOME", home)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        const result = yield* WorkspaceSearchIndex.make(home).pipe(
          Effect.flatMap((searchIndex) => searchIndex.search("stl", 50, undefined, false)),
          Effect.map(({ entries }) => entries),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: (error) => Effect.succeed(error._tag),
          }),
        );

        expect(result).toBe("WorkspaceSearchIndexCreateFailed");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

// Real fff: the native whole-word pattern must return what the plain search and the JS word check did.
it.live.each([
  { query: "needle", caseSensitive: true, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
  { query: "NEEDLE", caseSensitive: false, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
])("matches whole words in a real workspace for $query", ({ query, caseSensitive, expected }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-whole-word-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.ts"),
      "needleSuffix\nneedle, needle.\n\u00e9needle\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "notes.md"), "needle *.ts\n");
    yield* fileSystem.writeFileString(path.join(cwd, "fold.txt"), "\u017f\ns\n\u212a\nk\n");
    yield* fileSystem.writeFile(
      path.join(cwd, "unicode.txt"),
      Buffer.concat([
        Buffer.from(`${"wörldé\n".repeat(150)}wörld\nWöRLD “wörld”\nWÖRLD\nwörld²\n²`),
        Buffer.of(0xff, 0x0a, 0xff),
        Buffer.from("wörld"),
        Buffer.of(0xe2, 0x82, 0x0a),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query,
      limit: 500,
      caseSensitive,
      wholeWord: true,
      useRegex: false,
    });

    expect(
      result.matches
        .map(
          (match) =>
            `${match.path}:${match.lineNumber}:${match.matchRanges.map((range) => `${range.start}-${range.end}`).join(",")}`,
        )
        .toSorted(),
    ).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("skips .git segments but keeps .gitignore and .github searchable", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-git-segment-" });
    // Dotfiles are only indexed inside a repository.
    yield* (yield* ProcessRunner.ProcessRunner).run({ command: "git", args: ["init", cwd] });
    yield* fileSystem.makeDirectory(path.join(cwd, ".github"));
    yield* fileSystem.makeDirectory(path.join(cwd, "linked"));
    yield* fileSystem.writeFileString(path.join(cwd, ".github/ci.yml"), "needle\n");
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "# needle\n");
    yield* fileSystem.writeFileString(path.join(cwd, "linked/.git"), "gitdir: needle\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query: "needle",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });

    expect(result.matches.map((match) => match.path).toSorted()).toEqual([
      ".github/ci.yml",
      ".gitignore",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("finds indexed whole-word hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-long-line-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      [
        `${" ".repeat(600)}needle`,
        `${" ".repeat(600)}needleSuffix`,
        // The preview is cut right after these hits, and inside the é.
        `${" ".repeat(505)}needle\u00e9`,
        `${" ".repeat(506)}needle ${"x".repeat(100)}`,
        // Rust's `\b` takes `²` for a boundary; the JS word check does not.
        `${" ".repeat(600)}needle²`,
        "needleé x",
      ].join("\n"),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { query?: string; wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual([1, 2, 3, 4, 5, 6]);
    expect(yield* search({ wholeWord: true, useRegex: false })).toEqual([1, 4]);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // An empty alternative matches beside any space, which must not confirm a long line.
    expect(yield* search({ query: "needle|^", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    expect(yield* search({ query: "ne+dle", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // The shorter alternative must not hide the whole word that starts with it.
    const alternatives = yield* searchIndex.searchContents({
      query: "needle|needleé",
      limit: 10,
      caseSensitive: true,
      wholeWord: true,
      useRegex: true,
    });
    expect(alternatives.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
      [1, []],
      [3, []],
      [4, [{ start: 506, end: 512 }]],
      [6, [{ start: 0, end: 7 }]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("finds plain whole-word phrase hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-long-phrase-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      `${" ".repeat(600)}user.id\n${" ".repeat(600)}user.idle\n${" ".repeat(600)}User.Id here\n`,
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; caseSensitive: boolean }) =>
      searchIndex
        .searchContents({ query: "user.id", limit: 10, useRegex: false, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, caseSensitive: true })).toEqual([1, 2]);
    expect(yield* search({ wholeWord: true, caseSensitive: true })).toEqual([1]);
    expect(yield* search({ wholeWord: true, caseSensitive: false })).toEqual([1, 3]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("finds non-ASCII capitals as typed with match case off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-capitals-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.md"),
      "Über alles\nÜBER?\nCafé au lait\nη οδος εδω\nÉCOLE/X\nécole/x\nStraße\nSTRAẞE\n",
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.md"),
      `${"Überall\n".repeat(150)}Über\n`,
    );

    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(path.join(cwd, "src", "notes.rs"), "café");
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string, wholeWord = false, caseSensitive = false) =>
      searchIndex
        .searchContents({ query, limit: 10, caseSensitive, wholeWord, useRegex: false })
        .pipe(
          Effect.map((result) =>
            result.matches
              .filter((match) => wholeWord || match.path === "notes.md")
              .map(({ path, lineNumber, matchRanges }) => [path, lineNumber, matchRanges]),
          ),
        );

    const ueber = [
      ["notes.md", 1, [{ start: 0, end: 4 }]],
      ["notes.md", 2, [{ start: 0, end: 4 }]],
    ];
    expect(yield* search("Über")).toEqual(ueber);
    expect(yield* search("ÜBER")).toEqual(ueber);
    expect(yield* search("über")).toEqual(ueber);
    expect(yield* search("ÜBER?")).toEqual([["notes.md", 2, [{ start: 0, end: 5 }]]]);
    expect(yield* search("café")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("uber")).toEqual([]);
    expect(yield* search("über", false, true)).toEqual([]);
    // A lowered capital still finds the lowercase letter, final sigma included, as before.
    expect(yield* search("CAFÉ")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("ΟΔΟΣ")).toEqual([["notes.md", 4, [{ start: 2, end: 6 }]]]);
    // ß uppercases to SS in JavaScript, so ß and ẞ are paired by hand.
    const strasse = [
      ["notes.md", 7, [{ start: 0, end: 6 }]],
      ["notes.md", 8, [{ start: 0, end: 6 }]],
    ];
    expect(yield* search("straße")).toEqual(strasse);
    expect(yield* search("STRAẞE")).toEqual(strasse);
    // A whole word is still found past 100 lines that hold it inside longer words.
    expect(yield* search("Über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    expect(yield* search("über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    // A slash inside one word is text, not a path filter.
    const school = [
      ["notes.md", 5, [{ start: 0, end: 7 }]],
      ["notes.md", 6, [{ start: 0, end: 7 }]],
    ];
    expect(yield* search("ÉCOLE/X")).toEqual(school);
    expect(yield* search("école/x")).toEqual(school);
    for (const query of ["src/ café", "café src/", "*.rs café"]) {
      const result = yield* searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(result.matches.map(({ path, lineNumber }) => [path, lineNumber])).toEqual([
        ["src/notes.rs", 1],
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "whole-word regex search finds a word past 100 lines that hold it inside longer words",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-regex-cap-" });
      yield* fileSystem.writeFileString(
        path.join(cwd, "words.ts"),
        `${"getUserName\n".repeat(110)}getUser\n`,
      );

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const result = yield* searchIndex.searchContents({
        query: "get[U]ser",
        limit: 10,
        caseSensitive: true,
        wholeWord: true,
        useRegex: true,
      });
      expect(result.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
        [111, [{ start: 0, end: 7 }]],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("maps fff content match ranges on non-UTF-8 lines", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-non-utf8-" });
    yield* fileSystem.writeFile(
      path.join(cwd, "latin1.ts"),
      Buffer.concat([
        Buffer.from("caf"),
        Buffer.of(0xe9),
        Buffer.from(" needle\r\ncaf"),
        Buffer.of(0xe9, 0xe9),
        Buffer.from(" needle needle\r\n"),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(
          Effect.map((result) =>
            result.matches.map((match) => [match.lineNumber, match.matchRanges]),
          ),
        );
    const expected = [
      [1, [{ start: 5, end: 11 }]],
      [
        2,
        [
          { start: 6, end: 12 },
          { start: 13, end: 19 },
        ],
      ],
    ];
    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual(expected);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("fills missing shared ancestors even when a listed parent follows its children", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-ancestors-" });
    const items = ["a/b/c/two", "a/b/c/one", "a/b/c/", "a/b/c/two", "a/b/d/one"].map(
      (relativePath) => ({
        type: relativePath.endsWith("/") ? "directory" : "file",
        item: { relativePath },
      }),
    );
    const finder = {
      destroy: () => undefined,
      waitForIndexReady: async () => ({ ok: true, value: true }),
      getScanProgressAsync: async () => ({ ok: true, value: { isScanning: false } }),
      watchAsync: async () => ({ ok: true, value: () => undefined }),
      directorySearchAsync: async () => ({ ok: true, value: { items: [] } }),
      mixedSearchAsync: async () => ({ ok: true, value: { items, totalMatched: items.length } }),
    } as unknown as FileFinder;
    const index = yield* WorkspaceSearchIndex.make(cwd).pipe(
      Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
        ok: true,
        value: finder,
      })),
    );
    expect(yield* index.list()).toEqual({
      entries: [
        { path: "a", kind: "directory" },
        { path: "a/b", kind: "directory" },
        { path: "a/b/c", kind: "directory" },
        { path: "a/b/c/one", kind: "file" },
        { path: "a/b/c/two", kind: "file" },
        { path: "a/b/d", kind: "directory" },
        { path: "a/b/d/one", kind: "file" },
      ],
      truncated: false,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

type WatchAttempt = PromiseWithResolvers<
  { ok: true; value: () => void } | { ok: false; error: string }
>;

const makeIndexWithPendingWatches = Effect.fn(function* (scope: Scope.Scope) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-" });
  // Only an attempt the test asked for stays pending; any extra one fails at once, so a
  // duplicate registration shows up in the call count instead of hanging the test.
  let awaited: PromiseWithResolvers<WatchAttempt> | undefined;
  const watchAsync = vi.fn(() => {
    if (!awaited) return Promise.resolve({ ok: false as const, error: "unexpected" });
    const attempt: WatchAttempt = Promise.withResolvers();
    awaited.resolve(attempt);
    awaited = undefined;
    return attempt.promise;
  });
  const finder = {
    destroy: () => undefined,
    waitForIndexReady: async () => ({ ok: true, value: true }),
    getScanProgressAsync: async () => ({
      ok: true,
      value: { isScanning: false, isWarmupComplete: true },
    }),
    watchAsync,
    grepAsync: async () => ({
      ok: true,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
      } satisfies GrepResult,
    }),
  } as unknown as FileFinder;
  const index = yield* WorkspaceSearchIndex.make(cwd, "content").pipe(
    Scope.provide(scope),
    Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
      ok: true,
      value: finder,
    })),
  );
  const search = () =>
    index.searchContents({
      query: "x",
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
      limit: 10,
    });
  const nextAttempt = () => {
    const next = Promise.withResolvers<WatchAttempt>();
    awaited = next;
    return Effect.promise(() => next.promise);
  };
  return { watchAsync, search, nextAttempt };
});

it.live("keeps one watcher subscription across concurrent and interrupted reads", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { watchAsync, search, nextAttempt } = yield* makeIndexWithPendingWatches(scope);

    const failing = nextAttempt();
    const concurrent = yield* Effect.forkChild(
      Effect.all([search(), search()], { concurrency: "unbounded" }),
    );
    (yield* failing).resolve({ ok: false, error: "watcher not ready" });
    yield* Fiber.join(concurrent);
    expect(watchAsync).toHaveBeenCalledTimes(1);

    const unwatch = vi.fn();
    const succeeding = nextAttempt();
    const interrupted = yield* Effect.forkChild(search());
    const attempt = yield* succeeding;
    yield* Fiber.interrupt(interrupted);
    attempt.resolve({ ok: true, value: unwatch });
    yield* search();
    expect(watchAsync).toHaveBeenCalledTimes(2);
    expect(unwatch).not.toHaveBeenCalled();

    yield* Scope.close(scope, Exit.void);
    expect(unwatch).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("releases a watcher subscription that arrives after the index closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { search, nextAttempt } = yield* makeIndexWithPendingWatches(scope);
    const started = nextAttempt();
    const pending = yield* Effect.forkChild(search());
    const attempt = yield* started;
    yield* Scope.close(scope, Exit.void);
    yield* Fiber.interrupt(pending);

    const unwatch = vi.fn();
    attempt.resolve({ ok: true, value: unwatch });
    yield* Effect.promise(() => attempt.promise.then(() => undefined));
    expect(unwatch).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
