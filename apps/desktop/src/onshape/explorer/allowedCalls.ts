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
};

/**
 * What a limit from Onshape holds back. Two kinds of call have small allowances of their own, and
 * running out of one must not stop the user from discarding a batch.
 */
export type Allowance = "every call" | "feature list" | "feature script";

/** Everything the apply route may send, as paths of Onshape's own API description. */
const ALLOWED: ReadonlyArray<
  readonly [method: ApplyCall["method"], template: string, allowance?: Allowance]
> = [
  ["GET", "/documents/d/{did}/workspaces"],
  ["POST", "/documents/d/{did}/workspaces"],
  ["DELETE", "/documents/d/{did}/workspaces/{wid}"],
  ["GET", "/documents/d/{did}/{wv}/{wvid}/currentmicroversion"],
  ["GET", "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/features", "feature list"],
  ["POST", "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/features"],
  ["POST", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/updates"],
  ["DELETE", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/featureid/{fid}"],
  // Moves the rollback bar, which is how a feature is added before existing ones.
  ["POST", "/partstudios/d/{did}/w/{wid}/e/{eid}/features/rollback"],
  // Computes without changing the document.
  ["POST", "/partstudios/d/{did}/{wvm}/{wvmid}/e/{eid}/featurescript", "feature script"],
  ["POST", "/documents/{did}/workspaces/{wid}/merge"],
  ["POST", "/documents/{did}/w/{wid}/restore/{vm}/{vmid}"],
];

export interface MatchedOperation {
  readonly template: string;
  readonly parameters: Readonly<Record<string, string>>;
  readonly allowance: Allowance;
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
  const hasObjectBody = typeof body === "object" && body !== null && !Array.isArray(body);
  if (method === "POST" ? !hasObjectBody : body !== undefined) return null;
  for (const [allowedMethod, template, allowance = "every call"] of ALLOWED) {
    if (method !== allowedMethod) continue;
    const parameters = matchTemplate(template, path);
    if (parameters !== null) return { template, parameters, allowance };
  }
  return null;
};
