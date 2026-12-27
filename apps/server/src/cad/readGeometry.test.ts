import { expect, it } from "@effect/vitest";
import {
  OnshapeBlockedError,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeUserId,
  OnshapeUnavailableError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { OnshapeBridge } from "./OnshapeBridge.ts";
import { readGeometry } from "./readGeometry.ts";

const source = {
  documentId: OnshapeDocumentId.make("d".repeat(24)),
  elementId: OnshapeElementId.make("e".repeat(24)),
  microversionId: OnshapeMicroversionId.make("a".repeat(24)),
  configuration: "width=20",
  versionId: null,
};
const accountId = OnshapeUserId.make("c".repeat(24));

// A missing level must not win, a hung download must not block its replacement,
// and both downloads must address the same version and configuration.
const preview = (
  original: Effect.Effect<void, OnshapeUnavailableError>,
  medium: Effect.Effect<void, OnshapeBlockedError | OnshapeUnavailableError>,
) => {
  const asked: string[] = [];
  const active = new Set<string>();
  const bridge = OnshapeBridge.of({
    session: Stream.empty,
    call: Effect.fn(function* (call) {
      expect(call.path).toContain(`/m/${source.microversionId}/e/${source.elementId}`);
      expect(call.query?.["configuration"]).toBe(source.configuration);
      if (call.path.startsWith("/parts/")) {
        asked.push("parts");
        return { status: 200, headers: {}, body: [] };
      }
      expect(call.path.endsWith("/gltf")).toBe(true);
      const level = call.query?.["precomputedLevelOfDetail"] ?? "tolerance";
      asked.push(level);
      if (level === "FINE") {
        yield* Effect.sleep(207);
        return { status: 404, headers: {}, body: { message: "No such level of detail" } };
      }
      active.add(level);
      yield* (level === "tolerance" ? original : medium).pipe(
        Effect.ensuring(Effect.sync(() => active.delete(level))),
      );
      return { status: 200, headers: {}, bytes: new TextEncoder().encode(level) };
    }),
  });
  return { asked, active, read: readGeometry({ source, accountId, bridge, preview: true }) };
};

it.effect.each([
  ["does not start a fallback for a fast response", Effect.sleep(47_610), 48_000, "tolerance"],
  ["uses the original while the fallback downloads", Effect.sleep(71_692), 72_000, "tolerance"],
  [
    "keeps the fallback after a late failure",
    Effect.sleep(71_692).pipe(
      Effect.andThen(Effect.fail(new OnshapeUnavailableError({ maybeSent: true }))),
    ),
    79_000,
    "MEDIUM",
  ],
  ["uses the fallback when the original hangs", Effect.never, 79_000, "MEDIUM"],
] as const)("preview geometry %s", ([, original, until, winner]) =>
  Effect.gen(function* () {
    const { read, asked, active } = preview(original, Effect.sleep(18_633));
    const drawing = yield* Effect.forkChild(read);
    yield* TestClock.adjust(Math.min(until, 59_999));
    if (until > 59_999) {
      expect(asked).toEqual(["tolerance"]);
      yield* TestClock.adjust(until - 59_999);
    }
    expect(drawing.pollUnsafe()).toBeDefined();
    const { shape } = yield* Fiber.join(drawing);
    expect(new TextDecoder().decode(shape?.facesGlb)).toBe(winner);
    expect(asked).toEqual(
      until < 60_000 ? ["tolerance", "parts"] : ["tolerance", "FINE", "MEDIUM", "parts"],
    );
    expect(active.size).toBe(0);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("a limit during fallback stops both downloads", () =>
  Effect.gen(function* () {
    const limit = new OnshapeBlockedError({ reason: "limited" });
    const { read, asked, active } = preview(Effect.never, Effect.fail(limit));
    const drawing = yield* Effect.forkChild(Effect.flip(read));
    yield* TestClock.adjust("61 seconds");
    expect(yield* Fiber.join(drawing)).toEqual(limit);
    expect(asked).toEqual(["tolerance", "FINE", "MEDIUM"]);
    expect(active.size).toBe(0);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("cancelling the preview releases both downloads", () =>
  Effect.gen(function* () {
    const { read, asked, active } = preview(Effect.never, Effect.never);
    const drawing = yield* Effect.forkChild(read);
    yield* TestClock.adjust("61 seconds");
    expect([...active]).toEqual(["tolerance", "MEDIUM"]);
    yield* Fiber.interrupt(drawing);
    expect(active.size).toBe(0);
    expect(asked).toEqual(["tolerance", "FINE", "MEDIUM"]);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("keeps waiting for the original if the fallback cannot be downloaded", () =>
  Effect.gen(function* () {
    const unavailable = new OnshapeUnavailableError({ maybeSent: true });
    const { read, asked } = preview(Effect.sleep(71_692), Effect.fail(unavailable));
    const drawing = yield* Effect.forkChild(read);
    yield* TestClock.adjust("72 seconds");
    const { shape } = yield* Fiber.join(drawing);
    expect(new TextDecoder().decode(shape?.facesGlb)).toBe("tolerance");
    expect(asked).toEqual(["tolerance", "FINE", "MEDIUM", "parts"]);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("stops waiting for a hung original if the fallback also fails", () =>
  Effect.gen(function* () {
    const unavailable = new OnshapeUnavailableError({ maybeSent: true });
    const { read, active } = preview(Effect.never, Effect.fail(unavailable));
    const drawing = yield* Effect.forkChild(Effect.flip(read));
    yield* TestClock.adjust("121 seconds");
    expect(drawing.pollUnsafe()).toBeDefined();
    expect(yield* Fiber.join(drawing)).toEqual(unavailable);
    expect(active.size).toBe(0);
  }).pipe(Effect.provide(TestClock.layer())),
);
