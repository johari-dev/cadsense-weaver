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

it("reads what a document is, and nothing else at that place", () => {
  const path = `/documents/${"d".repeat(24)}`;
  const read = { route: "read", method: "GET", path } as const;
  expect(isServerRead(read)).toBe(true);
  expect(isServerRead({ ...read, method: "POST", body: {} })).toBe(false);
  for (const other of [
    "/documents",
    "/documents/other",
    `${path}/`,
    `${path}/acl`,
    `${path}/w/${"a".repeat(24)}`,
    `${path}?x=1`,
    `${path}/../${"e".repeat(24)}`,
  ]) {
    expect(isServerRead({ ...read, path: other })).toBe(false);
  }
});

it("reads an assembly and its mates at a pinned microversion", () => {
  const id = "d".repeat(24);
  const path = `/assemblies/d/${id}/m/${id}/e/${id}`;
  const read = { route: "read", method: "GET", path } as const;
  expect(isServerRead(read)).toBe(true);
  expect(isServerRead({ ...read, path: `${path}/features` })).toBe(true);
  expect(isServerRead({ ...read, method: "POST", path: `${path}/features`, body: {} })).toBe(false);
  for (const other of [
    `${path.replace("/m/", "/w/")}/features`,
    `${path}/features/featureid/x`,
    `${path}/boundingboxes`,
  ]) {
    expect(isServerRead({ ...read, path: other })).toBe(false);
  }
});
