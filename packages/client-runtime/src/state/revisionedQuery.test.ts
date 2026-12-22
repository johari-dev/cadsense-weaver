import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { revisionedQuery } from "./revisionedQuery.ts";

it("rereads a cached query when one reader's detail changes, and not when it repeats", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const read = (detail: string) => registry.mount(revisionedQuery(query, null, { detail }));

  const first = read("a");
  await Promise.resolve();
  expect(reads).toBe(1);
  read("a");
  await Promise.resolve();
  expect(reads).toBe(1);

  read("b");
  await Promise.resolve();
  expect(reads).toBe(2);
  first();
});
