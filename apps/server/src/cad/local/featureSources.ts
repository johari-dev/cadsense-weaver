// oxlint-disable-next-line effecttsgo/node-builtin-import -- private, content-addressed cache names
import * as NodeCrypto from "node:crypto";
import { type CadPartStudioRef, OnshapeFeature, type OnshapeUserId } from "@t3tools/contracts";
import type { CustomFeatureSource } from "@t3tools/featurescript";
import { studioImports } from "@t3tools/featurescript/studioImports";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as OnshapeBridge from "../OnshapeBridge.ts";

interface Input {
  readonly accountId: OnshapeUserId;
  readonly source: CadPartStudioRef;
  readonly features: readonly OnshapeFeature[];
}

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const id = /^[0-9a-f]{24}$/;
const namespaceOf = /^(?:d([0-9a-f]{24})::v([0-9a-f]{24})::)?e([0-9a-f]{24})::m([0-9a-f]{24})$/;
const linked = /^([0-9a-f]{24})\/([0-9a-f]{24})\/([0-9a-f]{24})$/;
const url = (document: string, version: string, element: string) =>
  `/featurestudios/d/${document}/${version}/e/${element}`;

// Replay calls each active child before its parent, even when the parent
// is a standard feature. A suppressed parent skips the entire subtree.
const isFeature = Schema.is(OnshapeFeature);
export const studioRoots = (source: CadPartStudioRef, features: readonly OnshapeFeature[]) => {
  const roots = new Map<string, string>();
  const visit = ({ namespace, suppressed, subFeatures }: OnshapeFeature) => {
    if (suppressed) return;
    if (Array.isArray(subFeatures))
      for (const child of subFeatures) if (isFeature(child)) visit(child);
    if (typeof namespace !== "string" || roots.has(namespace)) return;
    const match = namespaceOf.exec(namespace);
    if (!match) return;
    const [, document, version, element] = match;
    roots.set(
      namespace,
      url(
        document ?? source.documentId,
        version ? "v/" + version : "m/" + source.microversionId,
        element!,
      ),
    );
  };
  for (const feature of features) visit(feature);
  return roots;
};

// A namespace names the last edit of the element. Onshape returns the
// microversion of the containing document at the requested immutable pin.
const contents = Schema.Struct({
  contents: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000_000)),
  sourceMicroversion: Schema.String.check(Schema.isPattern(id)),
  microversionSkew: Schema.optionalKey(Schema.Literal(false)),
});
const decode = Schema.decodeUnknownOption(contents);
const recordJson = Schema.fromJsonString(Schema.NullOr(contents));
const saved = Schema.decodeUnknownOption(recordJson);
const serialize = Schema.encodeSync(recordJson);

export const featureSources = Effect.fnUntraced(function* (
  folder: string,
  bridge: OnshapeBridge.OnshapeBridge["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const downloads = yield* Semaphore.make(1);
  // The initial desktop session may arrive after the first local edit. Only
  // background work may wait for it. Drop parsed sources on an account change.
  let sessionReady = false;
  const parsed = new Map<string, ReturnType<typeof studioImports>>();
  yield* bridge.session.pipe(
    Stream.map((session) => (session._tag === "signed-in" ? session.accountId : null)),
    Stream.changes,
    Stream.runForEach(() =>
      Effect.sync(() => {
        sessionReady = true;
        parsed.clear();
      }),
    ),
    Effect.ignore,
    Effect.forkScoped({ startImmediately: true }),
  );
  const importsOf = (text: string) => {
    const key = digest(text);
    const known = parsed.get(key);
    if (known) return known;
    const imports = studioImports(text);
    if (parsed.size >= 32) parsed.delete(parsed.keys().next().value!);
    parsed.set(key, imports);
    return imports;
  };
  const read = Effect.fnUntraced(function* (
    { accountId, source, features }: Input,
    prepare: boolean,
  ) {
    const roots = studioRoots(source, features);
    const result: CustomFeatureSource[] = [];
    if (!roots.size || (!prepare && !sessionReady)) return result;
    const current = OnshapeBridge.signedInAccount(bridge).pipe(
      Effect.map((who) => who === accountId),
    );
    if (!(yield* current)) return result;
    const directory = path.join(folder, digest(accountId));
    const loaded = new Map<string, string | null>();
    const get = Effect.fnUntraced(function* (address: string) {
      if (loaded.has(address)) return loaded.get(address);
      if (loaded.size >= 32) return null;
      const filePath = path.join(directory, digest(address));
      const existing = fs.readFileString(filePath).pipe(
        Effect.map((text) => Option.getOrUndefined(saved(text))),
        Effect.orElseSucceed(() => undefined),
      );
      let retry = false;
      const fetch = Effect.gen(function* () {
        const cached = yield* existing;
        if (cached !== undefined || bridge.canReadAhead?.() === false || !(yield* current))
          return cached;
        const response = yield* bridge
          .call({
            route: "read",
            method: "GET",
            path: address,
            accountId,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (!response || response.status >= 500) {
          retry = true;
          return;
        }
        if (!(yield* current)) return;
        const record =
          response.status === 403 || response.status === 404
            ? null
            : response.status === 200
              ? Option.getOrUndefined(decode(response.body))
              : undefined;
        if (record === undefined) return;
        const pin = address.split("/");
        if (record && pin[4] === "m" && pin[5] !== record.sourceMicroversion) return;
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        yield* writeFileStringAtomically({ filePath, contents: serialize(record) });
        return record;
      });
      let record = yield* prepare ? downloads.withPermit(fetch) : existing;
      if (retry && bridge.canReadAhead?.() !== false) {
        // Release the queue during the pause. Check disk, account and
        // allowance again before a single retry of a transient failure.
        yield* Effect.sleep("2 seconds");
        record = yield* downloads.withPermit(fetch);
      }
      const text = record?.contents ?? null;
      loaded.set(address, text);
      return text;
    });
    for (const [namespace, address] of roots) {
      const text = yield* get(address);
      if (!text) continue;
      const imports: NonNullable<CustomFeatureSource["imports"]>[number][] = [];
      const queue = [{ address, text }];
      // The compiler resolves literal imports. A linked path and a relative
      // path can refer to one download, but both bindings must be present.
      const seen = new Set<string>();
      for (const parent of queue) {
        for (const { path, version } of importsOf(parent.text)) {
          if (!id.test(version)) continue;
          const foreign = linked.exec(path);
          const child = foreign
            ? url(foreign[1]!, "v/" + foreign[2], foreign[3]!)
            : id.test(path)
              ? parent.address.slice(0, -24) + path
              : null;
          const binding = path + ":" + version;
          if (!child || child === address || seen.has(binding) || seen.size >= 32) continue;
          seen.add(binding);
          const dependency = yield* get(child);
          if (!dependency) continue;
          imports.push({ path, version, source: dependency });
          queue.push({ address: child, text: dependency });
        }
      }
      result.push({ namespace, source: text, ...(imports.length && { imports }) });
    }
    return (yield* current) ? result : [];
  });
  return (input: Input, prepare: boolean) =>
    read(input, prepare).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      // Source text and parser diagnostics must never reach the session log.
      Effect.catchCause(() => Effect.succeed<CustomFeatureSource[]>([])),
    );
});
