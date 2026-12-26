import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { ConnectionPersistenceError } from "../src/platform/persistence.ts";
import * as Story from "../testkit/story/Story.ts";

const { Shell, Thread } = Story;
const box = Shell.box("env-deletion", {
  serverConfig: { threadResumeCompletionMarker: true, threadSnapshotPagination: true },
});
const id = Thread.THREAD_ID;
const key = `${box.environmentId}::${id}`;
const original = Thread.projection({ title: "Original" });
const restored = Thread.projection({ title: "Restored" });
const deleted = (sequence: number) => ({
  kind: "thread.removed" as const,
  location: "active" as const,
  sequence,
  threadId: id,
  deleted: true as const,
});
const start = (options?: Parameters<typeof Thread.open>[1]) => [
  Thread.open(box, options),
  Shell.open(box),
  Shell.acceptSub(box),
  Shell.push(box, Shell.snapshot(7), Shell.synced()),
  Shell.expectLive(box, { sequence: 7 }),
];
const open = () => [
  Thread.mount(box, id),
  Thread.acceptSub(box, { without: ["afterSequence"] }),
  Thread.push(box, Thread.snapshot(7, original), Thread.synced()),
  Thread.await(box, id, { status: "live", title: "Original" }),
];
const close = () => [Thread.unmount(box, id), Thread.awaitSubClosed(box), Story.settle()];
const saved = (sequence?: number) =>
  Story.do(`check saved sequence ${sequence}`, ({ storage }) => {
    expect(storage.threadCache.get(key)?.snapshotSequence).toBe(sequence);
  });

describe("Deleted thread cache", () => {
  for (const outcome of ["interrupted", "failed"] as const) {
    it.effect(`keeps the disk cursor replayable when a delete is ${outcome}`, () =>
      Story.make({ name: `delete-${outcome}`, hosts: [box] })(
        ...start(),
        ...open(),
        ...close(),
        Story.advance("500 millis"),
        Story.do("block the deletion read", ({ storage }) => {
          storage.beforeLoadThread = () =>
            outcome === "interrupted"
              ? Effect.never
              : Effect.fail(
                  new ConnectionPersistenceError({
                    operation: "load-thread",
                    message: "read failed",
                  }),
                );
        }),
        Shell.push(box, deleted(8), Shell.threadUpdated(9, { id: ThreadId.make("other") })),
        Story.settle(),
        Shell.expectLive(box, { sequence: 9 }),
        Shell.close(box),
        Story.settle(),
        saved(7),
        Story.do("keep the cursor before the delete", ({ storage }) => {
          expect(storage.shellCache.get(box.environmentId)?.snapshotSequence).toBe(7);
        }),
      ),
    );
  }

  it.effect("publishes unrelated changes and disconnects before a slow delete finishes", () =>
    Story.make({ name: "slow-delete", hosts: [box] })(
      ...start({ gateStorageLoad: { threadId: id, gate: "slow", skipFirst: 1 } }),
      ...open(),
      ...close(),
      Story.advance("500 millis"),
      saved(7),
      Shell.push(box, deleted(8)),
      Thread.awaitGate(box, "slow"),
      Shell.push(box, Shell.threadUpdated(9, { id: ThreadId.make("other"), title: "Other" })),
      Story.advance("12 seconds"),
      Shell.expectSnapshot(box, { status: "live", sequence: 9, threadTitle: "Other" }),
      Shell.dropSocket(box, { awaitPhase: "cached" }),
      Shell.expectCached(box, { sequence: 9 }),
      Story.settle(),
      Story.do("keep the disk cursor before the delete", ({ storage }) => {
        expect(storage.shellCache.get(box.environmentId)?.snapshotSequence).toBe(7);
      }),
      Thread.releaseGate(box, "slow"),
      Story.settle(),
      saved(),
      Shell.close(box),
      Story.do("flush the cursor after removal", ({ storage }) => {
        expect(storage.shellCache.get(box.environmentId)?.snapshotSequence).toBe(9);
      }),
    ),
  );

  it.effect("keeps the original deletion through a later unmarked removal", () =>
    Story.make({ name: "delete-cancellation", hosts: [box] })(
      ...start(),
      ...open(),
      ...close(),
      saved(7),
      Shell.push(box, deleted(8), Shell.threadRemoved(9, id)),
      Shell.expectLive(box, { sequence: 9 }),
      Story.settle(),
      saved(),
    ),
  );

  it.effect("allows a mounted reader to cache a rewound restore, but not a late snapshot", () =>
    Story.make({ name: "rewind-open", hosts: [box] })(
      ...start(),
      ...open(),
      Story.advance("500 millis"),
      saved(7),
      Shell.push(box, deleted(8)),
      Shell.expectLive(box, { sequence: 8 }),
      Story.settle(),
      saved(),
      Thread.push(box, Thread.snapshot(6, Thread.projection({ title: "Late" }))),
      Thread.await(box, id, { title: "Late" }),
      Story.advance("2 minutes"),
      saved(),
      Shell.push(box, Shell.snapshot(2)),
      Shell.expectLive(box, { sequence: 2 }),
      Thread.push(box, Thread.snapshot(2, restored)),
      Thread.await(box, id, { title: "Restored" }),
      Story.advance("2 minutes"),
      saved(2),
      ...close(),
      saved(2),
      Thread.mount(box, id),
      Thread.acceptSub(box, { match: { afterSequence: 2 } }),
      Thread.expect(box, id, { title: "Restored" }),
      ...close(),
    ),
  );

  it.effect("retains the transcript across archive, Undo and a lost connection", () =>
    Story.make({ name: "archive-undo", hosts: [box] })(
      ...start(),
      ...open(),
      ...close(),
      Shell.push(box, Shell.threadRemoved(8, id)),
      Shell.expectLive(box, { sequence: 8 }),
      saved(7),
      Shell.push(box, Shell.threadUpdated(9, { id, archivedAt: null })),
      Shell.expectLive(box, { sequence: 9 }),
      Thread.mount(box, id),
      Thread.acceptSub(box, { match: { afterSequence: 7 } }),
      Thread.expect(box, id, { title: "Original" }),
      ...close(),
      Shell.dropSocket(box, { awaitPhase: "cached" }),
      saved(7),
    ),
  );

  it.effect("forgets a closed thread on disk and in memory, then accepts a rewound restore", () =>
    Story.make({ name: "closed-delete-restore", hosts: [box] })(
      ...start(),
      ...open(),
      ...close(),
      saved(7),
      Shell.push(box, deleted(8)),
      Shell.expectLive(box, { sequence: 8 }),
      Story.settle(),
      saved(),
      Shell.push(box, Shell.snapshot(2)),
      Shell.expectLive(box, { sequence: 2 }),
      Thread.mount(box, id),
      Thread.acceptSub(box, { without: ["afterSequence"] }),
      Thread.push(box, Thread.snapshot(2, restored), Thread.synced()),
      Thread.await(box, id, { title: "Restored", status: "live" }),
      ...close(),
      saved(2),
    ),
  );

  it.effect(
    "orders a delete after an in-flight save and blocks queued and finalizer writes",
    () => {
      const started = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      return Story.make({
        name: "open-delete-late-save",
        hosts: [box],
        seedStorage: (storage) => {
          storage.beforeSaveThread = () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)));
        },
      })(
        ...start(),
        ...open(),
        Story.advance("500 millis"),
        Story.do("wait for the first write", () => Deferred.await(started)),
        Thread.push(box, Thread.titleEvent(original, 8, "Queued")),
        Thread.await(box, id, { title: "Queued" }),
        Shell.push(box, deleted(10)),
        Story.settle(),
        Story.do("complete the old write", () =>
          Deferred.succeed(release, undefined).pipe(Effect.asVoid),
        ),
        Shell.expectLive(box, { sequence: 10 }),
        Thread.push(box, Thread.titleEvent(original, 9, "Late")),
        Thread.await(box, id, { title: "Late" }),
        Story.advance("2 minutes"),
        saved(),
        ...close(),
        saved(),
        Thread.mount(box, id),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        ...close(),
      );
    },
  );

  it.effect("saves a restored thread while removal of its old copy is still pending", () =>
    Story.make({ name: "restore-open", hosts: [box] })(
      ...start({ gateStorageLoad: { threadId: id, gate: "checking-delete", skipFirst: 1 } }),
      ...open(),
      Story.advance("500 millis"),
      saved(7),
      Shell.push(box, deleted(8)),
      Thread.awaitGate(box, "checking-delete"),
      Thread.push(box, Thread.snapshot(9, restored)),
      Thread.await(box, id, { title: "Restored" }),
      Story.advance("2 minutes"),
      saved(7),
      Thread.releaseGate(box, "checking-delete"),
      Shell.expectLive(box, { sequence: 8 }),
      Story.settle(),
      saved(9),
      ...close(),
      saved(9),
    ),
  );

  it.effect("keeps newer disk and warm copies when a delete arrives after ID reuse", () =>
    Story.make({ name: "late-delete", hosts: [box] })(
      ...start(),
      ...open(),
      Thread.push(box, Thread.snapshot(10, restored)),
      Thread.await(box, id, { title: "Restored" }),
      ...close(),
      saved(10),
      Shell.push(box, deleted(8), Shell.threadRemoved(11, id)),
      Shell.expectLive(box, { sequence: 11 }),
      Story.settle(),
      saved(10),
      Thread.mount(box, id),
      Thread.acceptSub(box, { match: { afterSequence: 10 } }),
      Thread.expect(box, id, { title: "Restored" }),
      ...close(),
    ),
  );

  it.effect(
    "preserves unconfirmed copies and scopes a confirmed deletion to its environment",
    () => {
      const other = ThreadId.make("unrelated");
      const unrelatedKey = `${box.environmentId}::${other}`;
      const remoteKey = `other-environment::${id}`;
      return Story.make({
        name: "delete-proof",
        hosts: [box],
        seedStorage: (storage) => {
          for (const name of [key, remoteKey])
            storage.threadCache.set(name, { snapshotSequence: 6, projection: original });
          storage.threadCache.set(unrelatedKey, {
            snapshotSequence: 6,
            projection: Thread.projection({ threadId: other }),
          });
        },
      })(
        ...start(),
        Shell.push(
          box,
          Shell.threadUpdated(8, { settledOverride: "settled" }),
          Shell.threadUpdated(9, { settledOverride: "active" }),
          Shell.threadRemoved(10, id),
          Shell.snapshot(11, { threads: [] }),
          Shell.cursor(13),
          deleted(12),
        ),
        Shell.expectLive(box, { sequence: 13 }),
        Story.settle(),
        saved(6),
        Shell.push(box, deleted(14), Shell.threadUpdated(15, { id })),
        Shell.expectLive(box, { sequence: 15 }),
        Story.settle(),
        saved(6),
        Shell.push(box, deleted(16), Shell.snapshot(17)),
        Shell.expectLive(box, { sequence: 17 }),
        saved(6),
        Shell.push(box, deleted(18)),
        Shell.expectLive(box, { sequence: 18 }),
        Story.settle(),
        saved(),
        Story.do("other copies survived", ({ storage }) => {
          expect([...storage.threadCache.keys()]).toEqual([remoteKey, unrelatedKey]);
        }),
      );
    },
  );
});
