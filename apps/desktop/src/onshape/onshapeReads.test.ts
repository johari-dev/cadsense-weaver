import { expect, it } from "vite-plus/test";

import { isServerRead } from "./onshapeReads.ts";

it("only reads a Part Studio configuration at a pinned microversion", () => {
  const id = "d".repeat(24);
  const path = `/elements/d/${id}/m/${id}/e/${id}/configuration`;
  const read = { route: "read", method: "GET", path } as const;
  expect(isServerRead(read)).toBe(true);
  expect(isServerRead({ ...read, method: "POST", body: {} })).toBe(false);
  for (const other of [
    path.replace("/m/", "/w/"),
    path.replace("/m/", "/v/"),
    path.replace(id, "other"),
    `${path}/extra`,
  ]) {
    expect(isServerRead({ ...read, path: other })).toBe(false);
  }
});
