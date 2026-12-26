import type { OnshapeCall } from "@t3tools/contracts";

export type ApplyCall = Extract<OnshapeCall, { route: "apply" }>;

const ID = /^[0-9a-f]{24}$/;

/** What each placeholder below accepts. The apply route only ever works on a workspace. */
const PLACEHOLDERS: Readonly<Record<string, RegExp>> = {
  did: ID,
  wid: ID,
  eid: ID,
  wv: /^w$/,
  wvid: ID,
  wvm: /^w$/,
  wvmid: ID,
  vm: /^m$/,
  vmid: ID,
  /** The characters Onshape uses. A dot, a backslash or a `%` could make a server read another path. */
  fid: /^[A-Za-z0-9_+/-]+$/,
  /** A part, by its id. */
  iden: /^p$/,
  pid: /^[A-Za-z0-9_+/-]+$/,
};

/** The only call whose body is a list. */
const TABLE_WRITE = "/variables/d/{did}/w/{wid}/e/{eid}/variables";

/** Everything the apply route may send, as paths of Onshape's own API description. */
const ALLOWED: ReadonlyArray<readonly [method: ApplyCall["method"], template: string]> = [
  ["GET", "/documents/d/{did}/workspaces"],
  ["POST", "/documents/d/{did}/workspaces"],
  ["DELETE", "/documents/d/{did}/workspaces/{wid}"],
  ["GET", "/documents/d/{did}/{wv}/{wvid}/currentmicroversion"],
  ["GET", "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/features"],
  ["POST", "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/features"],
  ["POST", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/updates"],
  ["POST", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/featureid/{fid}"],
  ["DELETE", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/featureid/{fid}"],
  // Moves the rollback bar, which is how a feature is added before existing ones.
  ["POST", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/rollback"],
  // Replaces the rows of a Variable Studio.
  ["POST", TABLE_WRITE],
  // Puts copies of parts on an assembly.
  ["POST", "/assemblies/d/{did}/w/{wid}/e/{eid}/transformedinstances"],
  // Holds two parts of an assembly together.
  ["POST", "/assemblies/d/{did}/{wvm}/{wvmid}/e/{eid}/features"],
  // Names and colors a part.
  ["POST", "/metadata/d/{did}/{wvm}/{wvmid}/e/{eid}/{iden}/{pid}"],
  // Computes without changing the document.
  ["POST", "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/featurescript"],
  ["POST", "/documents/{did}/workspaces/{wid}/merge"],
  ["POST", "/documents/{did}/w/{wid}/restore/{vm}/{vmid}"],
];

export interface MatchedOperation {
  readonly template: string;
  readonly parameters: Readonly<Record<string, string>>;
}

const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

const matchTemplate = (template: string, path: string): MatchedOperation["parameters"] | null => {
  const expected = template.split("/");
  const actual = path.split("/");
  if (expected.length !== actual.length) return null;
  const parameters: Record<string, string> = {};
  for (const [index, part] of expected.entries()) {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    if (name === undefined) {
      if (part !== actual[index]) return null;
      continue;
    }
    const value = decodeSegment(actual[index] ?? "");
    if (value === null || !PLACEHOLDERS[name]?.test(value)) return null;
    // Only the id of a feature or a part needs encoding. Other spellings of a call could pass for another endpoint.
    if (name !== "fid" && name !== "pid" && value !== actual[index]) return null;
    parameters[name] = value;
  }
  return parameters;
};

/** The operation a call stands for, or null when the apply route has no business sending it. */
export const matchOperation = ({
  method,
  path,
  query,
  body,
}: ApplyCall): MatchedOperation | null => {
  if (query !== undefined && Object.keys(query).length > 0) return null;
  if (method === "POST" ? typeof body !== "object" || body === null : body !== undefined)
    return null;
  for (const [allowedMethod, template] of ALLOWED) {
    if (method !== allowedMethod) continue;
    const parameters = matchTemplate(template, path);
    if (parameters === null) continue;
    const takesList = template === TABLE_WRITE;
    return method === "POST" && Array.isArray(body) !== takesList ? null : { template, parameters };
  }
  return null;
};
