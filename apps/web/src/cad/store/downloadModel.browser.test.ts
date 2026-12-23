import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { CadServerLostError, downloadModel } from "./downloadModel";

// Failures these guard against: a dropped connection counts as a broken model, so the panel gives up
// although the server comes back; or a broken download counts as a dropped one and is asked forever.

const { signal } = new AbortController();
const isLost = Schema.is(CadServerLostError);
const reasonFor = (url: string, byteLength: number) =>
  downloadModel(url, byteLength, signal).then(
    () => "arrived",
    (error: unknown) => (isLost(error) ? "lost" : "broken"),
  );

it("tells a lost server from a broken download", async () => {
  const url = URL.createObjectURL(new Blob([new Uint8Array(100)]));
  expect(await reasonFor(url, 100)).toBe("arrived");
  expect(await reasonFor(url, 99)).toBe("broken");
  expect(await reasonFor(url, 101)).toBe("broken");
  expect(await reasonFor(new URL("/no-such-file.cadm", location.href).href, 100)).toBe("broken");
  URL.revokeObjectURL(url);
  // Never worked, because a worker can still fetch a URL for a moment after it is revoked.
  expect(await reasonFor(`blob:${location.origin}/00000000-0000-0000-0000-000000000000`, 100)).toBe(
    "lost",
  );
});
