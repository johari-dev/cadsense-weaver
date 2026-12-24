import { assert, it } from "@effect/vitest";
import { OnshapeBlockedError, OnshapeFeature, OnshapeUserId } from "@t3tools/contracts";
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

// Its other failures are in the tests of a whole send, beside this file. This one needs the clock.
it.effect("L1 L5 keeps what it found when one of the other assemblies never answers", () =>
  Effect.gen(function* () {
    const onshape = makeFakeOnshape([plate, spacer]);
    const copies = [{ name: "Spacer <1>", madeBy: spacer.featureId }];
    onshape.addAssembly({ name: "Silent", copies });
    onshape.addAssembly({ name: "Gearbox", copies });
    const branch = onshape.addWorkspace("branch");
    onshape.edit(branch.id, "deletes the spacer", () => [plate]);
    onshape.interfere({ on: isAssemblyRead, before: Effect.never });
    const main = onshape.main();
    const checking = yield* checkAssemblies({
      bridge: {
        call: onshape.call,
        session: Stream.fail(new OnshapeBlockedError({ reason: "blocked" })).pipe(Stream.orDie),
      },
      source: {
        documentId: "d".repeat(24),
        elementId: "e".repeat(24),
        workspaceId: main.id,
        microversionId: main.microversion,
      } as Parameters<typeof checkAssemblies>[0]["source"],
      accountId: OnshapeUserId.make("c".repeat(24)),
      branchId: branch.id,
      microversionId: onshape.workspace(branch.id)!.microversion,
      checkedAgainst: main.microversion,
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* Fiber.join(checking), {
      lostParts: [{ assembly: "Gearbox", part: "Spacer", copies: 1 }],
      isComplete: false,
    });
  }),
);
