// oxlint-disable effecttsgo/global-console -- a CLI that prints its report.
// oxlint-disable effecttsgo/node-builtin-import -- reads recordings directly.
/**
 * Replays recorded Part Studios feature by feature and compares each result with what Onshape
 * recorded:
 *
 *   node packages/featurescript/scripts/replay.ts <recordings dir> [part]... [--picks] [--json out]
 *
 * For each part the directory holds `<part>-features.json` (Onshape's feature list),
 * `<part>-featurescriptrepresentation.json`, and `states/<part>-<K>.json`: `measure.fs` evaluated in
 * Onshape with the rollback bar after feature K. The same `measure.fs` measures the local result.
 *
 * A feature counts only when it ran, its status is Onshape's, every solid matches (volume, area,
 * bounding box, and each face's area and middle) and the sketch curves, regions or planes it added match. A feature
 * that ran to a different result is WRONG, which is worse than one that stops; features after either
 * are only reported as `after`, since they start from a different shape.
 *
 * `--picks` also resolves every saved pick locally and checks it names the geometry Onshape's did.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import {
  featureListModule,
  functionName,
  sketchReferences,
  type FeatureListJson,
  type ParameterJson,
} from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { FsFault, FsThrow } from "../src/runtime/Errors.ts";
import { formatValue, FsMap, untag, type FsValue } from "../src/runtime/Value.ts";

const { values: flags, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: { picks: { type: "boolean", default: false }, json: { type: "string" } },
});
const [directory, ...wanted] = positionals;
if (!directory) {
  console.error("Usage: replay.ts <recordings dir> [part]... [--picks] [--json out]");
  process.exit(2);
}

// ------------------------------------------------------------------ measurements

/** An entity's id, then its size and position: what `measure.fs` lists for each kind. */
type Row = readonly (string | number)[];
interface Body {
  readonly id: string;
  readonly type: string;
  readonly sketch: boolean;
  readonly construction: boolean;
  readonly volume?: number;
  readonly box?: readonly number[];
  readonly faces: readonly Row[];
  readonly edges: readonly Row[];
  readonly vertices: readonly Row[];
}

type Plain =
  | string
  | number
  | boolean
  | null
  | readonly Plain[]
  | { readonly [key: string]: Plain };
/** The value inside Onshape's serialized FeatureScript value. */
function recorded(json: unknown): Plain {
  const { btType, value } = json as { readonly btType: string; readonly value: unknown };
  if (btType.endsWith("BTFSValueMap"))
    return Object.fromEntries(
      (value as readonly { readonly key: unknown; readonly value: unknown }[]).map((entry) => [
        String(recorded(entry.key)),
        recorded(entry.value),
      ]),
    );
  if (Array.isArray(value)) return value.map(recorded);
  return (value ?? null) as Plain;
}
function local(value: FsValue): Plain {
  const plain = untag(value);
  if (plain instanceof FsMap)
    return Object.fromEntries(plain.entries().map(([key, item]) => [String(key), local(item)]));
  if (Array.isArray(plain)) return plain.map(local);
  return typeof plain === "string" || typeof plain === "number" || typeof plain === "boolean"
    ? plain
    : null;
}

const read = (path: string): unknown => {
  const packed = `${path}.gz`;
  const bytes = NodeFS.existsSync(path)
    ? NodeFS.readFileSync(path)
    : NodeFS.existsSync(packed)
      ? NodeZlib.gunzipSync(NodeFS.readFileSync(packed))
      : null;
  return bytes && JSON.parse(bytes.toString("utf8"));
};

/** How far apart lengths (meters) and sizes (relative) may be and still be the same shape. */
const LENGTH = 1e-6;
const RELATIVE = 1e-5;
/**
 * How far a solid's bounding box may be off, in meters. OpenCascade approximates the curves where
 * two cylinders cross, and they stray up to 2 micrometers past the faces they end on.
 */
const BOX = 5e-6;
const sameSize = (a: number, b: number) =>
  Math.abs(a - b) <= RELATIVE * Math.max(Math.abs(a), Math.abs(b)) + 1e-15;
const samePlace = (a: readonly number[], b: readonly number[], within = LENGTH) =>
  a.length === b.length && a.every((x, i) => Math.abs(x - b[i]!) <= within);

/**
 * How far off a solid's walls may be on average, in meters: OpenCascade's own working tolerance,
 * which the curves it approximates where walls cross are good to. Volumes may differ by this much
 * times the solid's area.
 */
const WALL = 1e-7;

/**
 * How far off one face's area may be, relatively. Onshape measures small faces less exactly than
 * their sum: it gives a cone's middle beside its axis, and 0.016% less area than the cone has.
 */
const FACE_AREA = 2e-4;
/**
 * The same for a face Onshape has as a spline: one it fits through a few exact points. Recorded
 * chamfers stray up to 4.3 um between those, which took 0.07% off a face measured apart from the
 * parts replayed here.
 */
const SPLINE_AREA = 1e-3;

const areaOf = (body: Body) => body.faces.reduce((sum, face) => sum + Number(face[1]), 0);
/** What differs between two solids, or null. */
function solidDifference(ours: Body, theirs: Body): string | null {
  const [volume, area] = [
    [ours.volume ?? 0, theirs.volume ?? 0],
    [areaOf(ours), areaOf(theirs)],
  ] as const;
  const change = ([a, b]: readonly [number, number]) => `${(((a - b) / b) * 100).toPrecision(3)}%`;
  const parts = [
    ...(sameSize(...volume) || Math.abs(volume[0] - volume[1]) <= WALL * area[1]
      ? []
      : [`volume off by ${change(volume)}`]),
    ...(sameSize(...area) ? [] : [`area off by ${change(area)}`]),
    ...(samePlace(ours.box ?? [], theirs.box ?? [], BOX) ? [] : ["bounding box differs"]),
    ...(ours.faces.length === theirs.faces.length
      ? []
      : [`${ours.faces.length} faces, not ${theirs.faces.length}`]),
  ];
  if (parts.length) return parts.join(", ");
  // The same sizes can still be another shape: a hole of the right size in the wrong place.
  const { missing } = unmatched(ours.faces, theirs.faces, ([, a, ...p], [, b, ...q]) => {
    const [at, there] = [p, q].map((row) => row.filter((x) => typeof x === "number"));
    return (
      Math.abs(Number(a) - Number(b)) <=
        (q[0] === "SPLINE" ? SPLINE_AREA : FACE_AREA) * Number(b) &&
      samePlace(at!, there!, 5 * LENGTH)
    );
  });
  return missing.length ? `${missing.length} faces of another size or in another place` : null;
}
/** Pairs each of `theirs` with one of `ours` that is the same; the ones left over on each side. */
function unmatched<T>(ours: readonly T[], theirs: readonly T[], same: (a: T, b: T) => boolean) {
  const left = [...ours];
  const missing = theirs.filter((wantedItem) => {
    const at = left.findIndex((item) => same(item, wantedItem));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  return { extra: left, missing };
}
const sameRow = (a: Row, b: Row) => {
  const [p, q] = [a, b].map((row) => row.slice(1).filter((x) => typeof x === "number")) as [
    number[],
    number[],
  ];
  if (p.length === 3) return samePlace(p, q);
  return sameSize(p[0] ?? 0, q[0] ?? 0) && samePlace(p.slice(1), q.slice(1), 5 * LENGTH);
};

const solids = (bodies: readonly Body[]) => bodies.filter((body) => body.type === "SOLID");
/** Whether a body measures the same after a feature as before it. */
const unchanged = (a: Body, b: Body) =>
  samePlace(a.box ?? [], b.box ?? []) &&
  (["faces", "edges", "vertices"] as const).every(
    (kind) =>
      a[kind].length === b[kind].length &&
      unmatched(a[kind], b[kind], sameRow).missing.length === 0,
  );
/** What's different between the model after a feature here and in Onshape, or null. */
function difference(
  ours: { readonly before: readonly Body[]; readonly after: readonly Body[] },
  theirs: { readonly before: readonly Body[]; readonly after: readonly Body[] },
): string | null {
  const [mine, its] = [solids(ours.after), solids(theirs.after)];
  if (mine.length !== its.length) return `${mine.length} solids, not ${its.length}`;
  const { extra, missing } = unmatched(mine, its, (a, b) => solidDifference(a, b) === null);
  if (missing.length)
    return extra.length === 1 ? solidDifference(extra[0]!, missing[0]!) : "several solids differ";
  // What the feature added, removed or changed besides solids: sketch curves, points, regions and
  // planes. A changed one counts as removed and added.
  const beyond = (bodies: readonly Body[], known: readonly Body[]) => {
    const others = new Map(known.map((body) => [body.id, body]));
    return bodies.filter((body) => {
      const other = others.get(body.id);
      return body.type !== "SOLID" && !(other && unchanged(body, other));
    });
  };
  // A curve is told by its length and its own body's box: where a circle starts doesn't matter.
  const rows = (bodies: readonly Body[], sheet: boolean, kind: "faces" | "edges" | "vertices") =>
    bodies
      .filter((body) => (body.type === "SHEET") === sheet)
      .flatMap((body) =>
        kind === "edges"
          ? body.edges.map(([id, length]): Row => [id!, length!, ...(body.box ?? [])])
          : body[kind],
      );
  // Regions' and planes' corners say how they're tilted. Each place once: touching regions share
  // theirs in one sheet or another.
  const corners = (bodies: readonly Body[]) =>
    bodies
      .flatMap((body) => (body.type === "SHEET" ? body.vertices.map(([, ...at]) => at) : []))
      .map((at) => at.map(Number));
  for (const [done, new1, new2] of [
    ["added", beyond(ours.after, ours.before), beyond(theirs.after, theirs.before)],
    ["removed", beyond(ours.before, ours.after), beyond(theirs.before, theirs.after)],
  ] as const) {
    for (const [what, sheet, kind] of [
      ["sketch curves", false, "edges"],
      ["sketch points", false, "vertices"],
      ["regions or planes", true, "faces"],
    ] as const) {
      const [a, b] = [rows(new1, sheet, kind), rows(new2, sheet, kind)];
      const left = unmatched(a, b, sameRow);
      if (left.missing.length || left.extra.length)
        return `${what} ${done}: ${left.missing.length} of ${b.length} missing, ${left.extra.length} extra`;
    }
    const [here, there] = [corners(new1), corners(new2)];
    const apart = (some: typeof here, all: typeof here) =>
      some.filter((at) => !all.some((other) => samePlace(at, other))).length;
    if (apart(here, there) || apart(there, here))
      return `regions or planes ${done}: ${apart(there, here)} corners missing, ${apart(here, there)} extra`;
  }
  return null;
}

// ------------------------------------------------------------------ replay

// Locally leave out what isn't compared: surface types (this runtime can't define every surface) and
// a solid's edges and vertices (some curves it can't measure accurately enough).
const measureSource = NodeFS.readFileSync(new URL("measure.fs", import.meta.url), "utf8")
  .replace(/^.*evSurfaceDefinition.*\n/m, "")
  .replaceAll(
    /evaluateQuery\(context, qOwnedByBody\(b, EntityType\.(?:EDGE|VERTEX)\)\)/g,
    (query) => `(r["type"] == "SOLID" ? [] : ${query})`,
  );
const TOOLS = `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export const measure = ${measureSource};
export const onEdge = function(context is Context, query is Query, index is number, point is array)
{
    return evDistance(context, { "side0" : index < 0 ? query : evaluateQuery(context, query)[index], "side1" : vector(point) * meter }).distance / meter;
};
export const describe = function(context is Context, query is Query)
{
    const at = function(p) { return [p[0] / meter, p[1] / meter, p[2] / meter]; };
    var found = [];
    for (var e in evaluateQuery(context, query))
    {
        if (evaluateQuery(context, qEntityFilter(e, EntityType.FACE)) != [])
            found = append(found, concatenateArrays([["FACE", evArea(context, { "entities" : e }) / meter ^ 2], at(evApproximateCentroid(context, { "entities" : e }))]));
        else if (evaluateQuery(context, qEntityFilter(e, EntityType.EDGE)) != [])
            found = append(found, concatenateArrays([["EDGE", evLength(context, { "entities" : e }) / meter], at(evEdgeTangentLine(context, { "edge" : e, "parameter" : 0.5 }).origin)]));
        else if (evaluateQuery(context, qEntityFilter(e, EntityType.VERTEX)) != [])
            found = append(found, concatenateArrays([["VERTEX"], at(evVertexPoint(context, { "vertex" : e }))]));
        else
        {
            const bounds = evBox3d(context, { "topology" : e, "tight" : true });
            found = append(found, concatenateArrays([["BODY"], at(bounds.minCorner), at(bounds.maxCorner)]));
        }
    }
    return found;
};
`;

/** Every saved pick in a feature's inputs, with the transient ids Onshape found for it. */
function* picksOf(
  parameters: readonly ParameterJson[],
): Generator<{ readonly input: string; readonly query: string; readonly ids: readonly string[] }> {
  for (const parameter of parameters) {
    for (const query of parameter.queries ?? []) {
      const text = query.queryString?.replace(/^\s*query\s*=\s*|\s*;\s*$/g, "");
      if (text && query.deterministicIds?.length)
        yield { input: parameter.parameterId, query: text, ids: query.deterministicIds };
    }
    for (const item of parameter.items ?? []) yield* picksOf(item.parameters);
  }
}

/** Pieces of the one edge Onshape has (see `isOneEdge` in PickQuery.ts), as that edge. */
const whole = (found: readonly Row[], count: number): readonly Row[] =>
  count === 1 && found.length > 1 && found.every((row) => row[0] === "EDGE")
    ? [["EDGE", found.reduce((sum, row) => sum + Number(row[1]), 0), ...found[0]!.slice(2)]]
    : found;

type Outcome = "match" | "WRONG" | "stop" | "after" | "no recording";
interface Result {
  readonly part: string;
  readonly index: number;
  readonly name: string;
  readonly type: string;
  readonly outcome: Outcome;
  readonly detail: string;
}

const parts = wanted.length
  ? wanted
  : NodeFS.readdirSync(directory)
      .flatMap((file) => /^(.*)-features\.json(?:\.gz)?$/.exec(file)?.[1] ?? [])
      .filter((part) => NodeFS.existsSync(NodePath.join(directory, "states", `${part}-1.json`)));
const runtime = await FeatureScriptRuntime.withGeometry();
const tools = runtime.load("replay/tools.fs", TOOLS);
const call = (name: string, args: readonly FsValue[]) =>
  runtime.interpreter.callFunction(runtime.interpreter.topLevelValue(tools, name), args);
const results: Result[] = [];
/** Where a pick found other geometry than Onshape's. */
const wrongPicks: string[] = [];
let pickCount = 0;

for (const part of parts) {
  const at = (name: string) => NodePath.join(directory, name);
  const list = read(at(`${part}-features.json`)) as FeatureListJson & {
    readonly featureStates: Readonly<Record<string, { readonly featureStatus: string }>>;
  };
  const representation = read(at(`${part}-featurescriptrepresentation.json`));
  const replay = featureListModule(
    list,
    (name) => runtime.loader.lookup(tools, name).some((found) => found.kind === "enum"),
    representation ? sketchReferences(representation) : undefined,
  );
  const module = runtime.load(`replay/${part}.fs`, replay.source);
  const json = new Map(list.features.map((feature) => [feature.featureId, feature]));
  /** Each feature's place in the whole list, from 1: the rollback bar counts suppressed ones too. */
  const places = new Map(list.features.map(({ featureId }, i) => [featureId, i + 1]));
  const stateOf = (index: number): readonly Body[] | null => {
    const state = read(at(`states/${part}-${index}.json`)) as { readonly result: unknown } | null;
    return state?.result ? (recorded(state.result) as unknown as readonly Body[]) : null;
  };

  const measured: (readonly Body[])[] = [];
  /** What `--picks` found, by the feature's place. */
  const pickNotes = new Map<number, string[]>();
  const checkPicks = (context: FsValue, index: number) => {
    const feature = replay.features[index];
    if (!flags.picks || !feature) return;
    const place = places.get(feature.featureId)!;
    const truth = place > 1 ? stateOf(place - 1) : null;
    if (!truth) return;
    const rows = new Map<string, Row>();
    for (const body of truth) {
      rows.set(body.id, ["BODY", ...(body.box ?? [])]);
      for (const face of body.faces) rows.set(String(face[0]), ["FACE", ...face.slice(1)]);
      for (const edge of body.edges) rows.set(String(edge[0]), ["EDGE", ...edge.slice(1)]);
      for (const vertex of body.vertices)
        rows.set(String(vertex[0]), ["VERTEX", ...vertex.slice(1)]);
    }
    for (const pick of picksOf(json.get(feature.featureId)!.parameters)) {
      let note: string;
      try {
        const root = runtime.callStd("context.fs", "newId");
        const pickModule = runtime.load(
          `replay/pick-${pickCount++}.fs`,
          `FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\nexport const pick = function(id is Id) { return ${pick.query}; };\n`,
        );
        const value = runtime.interpreter.callFunction(
          runtime.interpreter.topLevelValue(pickModule, "pick"),
          [root],
        );
        const found = whole(
          local(call("describe", [context, value])) as unknown as readonly Row[],
          pick.ids.length,
        );
        const expected = pick.ids.map((id) => rows.get(id));
        if (expected.some((row) => !row)) note = "unknown id";
        else {
          const { extra, missing } = unmatched(
            found,
            expected as readonly Row[],
            // Where a circle's middle is depends on where it starts, so see if it's on the edge.
            (a, b) =>
              a[0] === b[0] &&
              (sameRow(a, b) ||
                (a[0] === "EDGE" &&
                  sameSize(Number(a[1]), Number(b[1])) &&
                  Number(call("onEdge", [context, value, found.indexOf(a), b.slice(2)])) <
                    5 * LENGTH)),
          );
          note =
            missing.length || extra.length
              ? `WRONG: ${JSON.stringify(found)} is not ${JSON.stringify(expected)}`
              : "right";
        }
      } catch (error) {
        if (error instanceof FsFault) note = `stop: ${error.message}`;
        else if (error instanceof FsThrow) note = `throws: ${formatValue(error.value)}`;
        else throw error;
      }
      pickNotes.set(place, [
        ...(pickNotes.get(place) ?? []),
        `${pick.input} ${pick.ids.join("+")} ${note}`,
      ]);
    }
  };

  const steps = replay.features.map(({ featureId }) => ({
    module,
    feature: functionName(featureId),
    id: featureId,
  }));
  const run = runtime.runFeatures(steps, {
    skipFaults: true,
    after: (context, index) => {
      measured[index] = local(
        call("measure", [context, FsMap.empty]),
      ) as unknown as readonly Body[];
      checkPicks(context, index + 1);
    },
  });

  /** The solids still match Onshape's, so the next feature starts from the right shape. */
  let onTrack = true;
  /** An earlier feature didn't match, so a later one may be missing something it needs. */
  let broken = false;
  replay.features.forEach((feature, index) => {
    const done = run.features[index]!;
    const place = places.get(feature.featureId)!;
    const expected = list.featureStates[feature.featureId]?.featureStatus ?? "OK";
    const [truth, truthBefore] = [stateOf(place), place > 1 ? stateOf(place - 1) : []];
    const stopped = feature.unreplayable ?? done.fault?.message;
    const judge = (): readonly [Outcome, string] => {
      if (stopped) return [onTrack ? "stop" : "after", stopped];
      const status =
        done.status === expected
          ? null
          : `${done.status} (${done.message ?? done.statusEnum ?? "no reason"}), not ${expected}`;
      if (!truth || !truthBefore) return ["no recording", status ?? ""];
      const what =
        status ??
        difference(
          { before: index ? measured[index - 1]! : [], after: measured[index]! },
          { before: truthBefore, after: truth },
        );
      if (what === null) return ["match", ""];
      return [onTrack && (status === null || !broken) ? "WRONG" : "after", what];
    };
    const [outcome, detail] = judge();
    broken ||= outcome !== "match";
    if (truth && truthBefore) {
      const { missing, extra } = unmatched(
        solids(measured[index]!),
        solids(truth),
        (a, b) => solidDifference(a, b) === null,
      );
      onTrack = missing.length === 0 && extra.length === 0;
    } else onTrack &&= !stopped;
    results.push({
      part,
      index: place,
      name: feature.name,
      type: feature.featureType,
      outcome,
      detail,
    });
  });

  const mine = results.filter((result) => result.part === part);
  console.log(
    `\n## ${part}: ${mine.filter((r) => r.outcome === "match").length} of ${mine.length} match`,
  );
  for (const result of mine) {
    console.log(
      `${String(result.index).padStart(3)} ${result.outcome.padEnd(6)} ${result.name}${result.detail ? `: ${result.detail.slice(0, 300)}` : ""}`,
    );
    // Picks after a break are resolved against a different shape, so they say nothing.
    if (result.outcome !== "after")
      for (const note of pickNotes.get(result.index) ?? []) {
        if (note.includes(" WRONG: ")) wrongPicks.push(`${part} ${result.index}`);
        console.log(`        ${note}`);
      }
  }
}

const count = (outcome: Outcome) => results.filter((result) => result.outcome === outcome).length;
console.log(
  `\n${count("match")} of ${results.length} features replay and match. Wrong: ${count("WRONG")}. Stops: ${count("stop")}. After a stop or a wrong one: ${count("after")}. Not recorded: ${count("no recording")}.`,
);
if (wrongPicks.length)
  console.log(`Picks that found other geometry than Onshape's, at: ${wrongPicks.join(", ")}.`);
for (const part of parts) {
  const first = results.find((r) => r.part === part && r.outcome !== "match");
  console.log(
    first
      ? `First break in ${part}: ${first.index} ${first.name} (${first.outcome}): ${first.detail}`
      : `${part} replays completely.`,
  );
}
if (flags.json) NodeFS.writeFileSync(flags.json, `${JSON.stringify(results, null, 1)}\n`);
