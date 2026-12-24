import { assert, it } from "@effect/vitest";
import {
  OnshapeBlockedError,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeUserId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { checkAssemblies } from "./assemblies.ts";
import { isAssemblyRead, makeFakeOnshape } from "./FakeOnshape.testkit.ts";

const [plate, spacer] = Schema.decodeSync(Schema.Array(OnshapeFeature))(
  ["Plate", "Spacer"].map((name) => ({ featureId: name, featureType: "extrude", name })),
) as [OnshapeFeature, OnshapeFeature];

/** Starts the check of a branch without the spacer, and says when it has an answer. */
const check = Effect.fnUntraced(function* (onshape: ReturnType<typeof makeFakeOnshape>) {
  const branch = onshape.addWorkspace("branch");
  onshape.edit(branch.id, "deletes the spacer", () => [plate]);
  const main = onshape.main();
  return yield* checkAssemblies({
    bridge: {
      call: onshape.call,
      session: Stream.fail(new OnshapeBlockedError({ reason: "blocked" })).pipe(Stream.orDie),
    },
    source: {
      documentId: OnshapeDocumentId.make("d".repeat(24)),
      elementId: OnshapeElementId.make("e".repeat(24)),
      workspaceId: main.id,
      microversionId: main.microversion,
    },
    accountId: OnshapeUserId.make("c".repeat(24)),
    branchId: branch.id,
    microversionId: onshape.workspace(branch.id)!.microversion,
    checkedAgainst: main.microversion,
  });
});
const copies = [{ name: "Spacer <1>", madeBy: spacer.featureId }];

// Its other failures are in the tests of a whole send, beside this file. These need the clock.
it.effect("L1 L5 keeps what it found when one of the other assemblies never answers", () =>
  Effect.gen(function* () {
    const onshape = makeFakeOnshape([plate, spacer]);
    onshape.addAssembly({ name: "Silent", copies });
    onshape.addAssembly({ name: "Gearbox", copies });
    onshape.interfere({ on: isAssemblyRead, before: Effect.never });
    const checking = yield* Effect.forkChild(check(onshape));
    yield* TestClock.adjust("12 seconds");
    assert.deepEqual(yield* Fiber.join(checking), {
      lostParts: [{ assembly: "Gearbox", part: "Spacer", copies: 1 }],
      isComplete: false,
    });
  }),
);

it.effect("L5 is over after 15 seconds, however slow each answer is", () =>
  Effect.gen(function* () {
    const onshape = makeFakeOnshape([plate, spacer]);
    for (const name of ["A", "B", "C", "D", "E"]) onshape.addAssembly({ name, copies });
    for (let call = 0; call < 20; call += 1)
      onshape.interfere({ on: () => true, before: Effect.sleep("5 seconds") });
    const checking = yield* Effect.forkChild(check(onshape));
    yield* TestClock.adjust("15 seconds");
    assert.isDefined(checking.pollUnsafe());
    assert.isFalse((yield* Fiber.join(checking)).isComplete);
  }),
);
