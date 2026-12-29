import * as NodeZlib from "node:zlib";

import type { CadDraft, CadDrawingCoverage, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import { changeableStudioOf } from "@t3tools/shared/cadVariables";

import { BUILT_IN } from "../../../cad/mirror/featureList.ts";
import { parseExpression } from "./expression.ts";
import { allInputs, inputsOf, isObject, type JsonObject } from "./feature.ts";
import {
  custom,
  incompleteInputs,
  type InputProblem,
  newProblems,
  rulesFor,
} from "./requiredInputs.ts";
import { backwardsDimensions } from "./sketchDimensions.ts";

type Features = ReadonlyArray<OnshapeFeature>;

export interface CadProblem extends InputProblem {
  readonly featureId: string;
  readonly feature: string;
}

const MAX_PICK_BYTES = 1_000_000;
const ONSHAPE_LENGTH = 17;

/**
 * Picks made in Onshape are saved as text packed like `qCompressed(1.0,"&1bc$<base64 of zlib>",id)`,
 * or not packed when short. One query can combine several. Null when any of them cannot be read.
 */
export const unpackPicks = (query: string): string | null => {
  let text = "";
  for (const [, pick = ""] of query.matchAll(/qCompressed\([^"]*"((?:[^"\\]|\\.)*)"/g)) {
    const packed = /^&[0-9a-f]+\$([\w+/=]+)$/.exec(pick)?.[1];
    const room = MAX_PICK_BYTES - text.length;
    if (packed === undefined ? !pick.startsWith("%") : packed.length > room) return null;
    if (pick.length > room) return null;
    try {
      text +=
        packed === undefined
          ? pick
          : NodeZlib.inflateSync(Buffer.from(packed, "base64"), { maxOutputLength: room }).toString(
              "latin1",
            );
    } catch {
      return null;
    }
  }
  return text === "" ? null : text;
};

/** The ids Onshape gives features. Inside a pick, the next word follows an id without a break. */
const ONSHAPE_ID = /F[\w+/]{14}_\d+/g;

interface References {
  readonly ids: ReadonlySet<string>;
  /** Some pick has only geometry ids, names an unknown feature or cannot be read. */
  readonly untraceable: boolean;
}

const referencesOf = (parameter: JsonObject, known: ReadonlySet<string>): References => {
  const ids = new Set<string>();
  let untraceable = false;
  for (const id of Array.isArray(parameter.featureIds) ? parameter.featureIds : [])
    if (typeof id === "string") ids.add(id);
  for (const query of Array.isArray(parameter.queries) ? parameter.queries : []) {
    if (!isObject(query)) continue;
    if (typeof query.featureId === "string" && query.featureId !== "") ids.add(query.featureId);
    const text = typeof query.queryString === "string" ? query.queryString : "";
    for (const [, made, joined] of text.matchAll(/makeId\(\s*"([^"]+)"|\bid\s*\+\s*"([^"]+)"/g))
      ids.add(made ?? joined ?? "");
    if (text.includes("qCompressed(")) {
      const pick = unpackPicks(text);
      untraceable ||= pick === null;
      for (const [found] of pick?.matchAll(ONSHAPE_ID) ?? []) {
        // A digit may start the word that follows, so look for the known id the match starts with.
        const id = [...known].find((one) => one.length >= ONSHAPE_LENGTH && found.startsWith(one));
        if (id !== undefined) ids.add(id);
        // Onshape builds picks whose history names a feature deleted long ago, so this proves nothing.
        else untraceable = true;
      }
    } else if (text.trim() === "" && !query.featureId) {
      // Even without geometry ids: Onshape sometimes leaves them out of a list.
      untraceable = true;
    }
  }
  return { ids, untraceable };
};

function customPick(text: string, earlier: ReadonlyMap<string, OnshapeFeature>) {
  // Holes use a point-body filter to exclude the corners of the supporting face.
  const raw = text.replace(/^\s*query\s*=\s*/, "").trim();
  const query = /^qBodyType\((qCreatedBy\(.+\)),\s*BodyType\.POINT\);?$/.exec(raw)?.[1] ?? raw;
  const creator = /^q(?:CreatedBy|CapEntity)\(\s*makeId\("([^"]+)"\),/.exec(query)?.[1];
  const source = creator && earlier.get(creator);
  if (source && custom(source)) return `picks geometry from custom feature "${shownName(source)}"`;

  const [, id, point] =
    /^sketchEntityQuery\(\s*makeId\("([^"]+)"\),\s*EntityType\.VERTEX,\s*"([^"]+)"\s*\);?$/.exec(
      query,
    ) ??
    /^qCreatedBy\(\s*makeId\("([^"]+)"\),\s*EntityType\.VERTEX\);?$/.exec(query) ??
    [];
  const sketch = id && earlier.get(id);
  if (!sketch || sketch.featureType !== "newSketch") return;
  const plane = inputsOf(sketch.parameters).get("sketchPlane");
  if (!plane) return;
  for (const ref of referencesOf(plane, new Set(earlier.keys())).ids) {
    const support = earlier.get(ref);
    if (support && custom(support))
      return `uses ${point ?? "points"} in "${shownName(sketch)}", a sketch on a face of custom feature "${shownName(support)}"`;
  }
}

// The full rebuild can stop at a different custom feature far earlier in
// the list. Explain only a direct pick in an added, undrawn feature.
export function undrawnReferences(draft: CadDraft, coverage: CadDrawingCoverage) {
  const absent = new Set(coverage.features.filter((f) => !f.drawn).map((f) => f.featureId));
  const added = new Set(
    draft.operations.flatMap((op) =>
      op._tag === "add-feature" && absent.has(op.feature.featureId) ? [op.feature.featureId] : [],
    ),
  );
  if (!added.size) return [];
  const earlier = new Map<string, OnshapeFeature>();
  const lines = new Set<string>();
  const hint = "Built-in planes and points in ordinary sketches draw immediately.";
  for (const feature of draft.workingFeatures) {
    if (feature.suppressed) continue;
    if (added.has(feature.featureId)) {
      for (const { parameter } of allInputs(feature)) {
        if (!Array.isArray(parameter.queries)) continue;
        for (const pick of parameter.queries) {
          if (!isObject(pick) || typeof pick.queryString !== "string") continue;
          const dependency = customPick(pick.queryString, earlier);
          if (dependency) lines.add(`"${shownName(feature)}" ${dependency}.`);
        }
      }
    }
    earlier.set(feature.featureId, feature);
  }
  return lines.size ? [...lines, hint] : [];
}

/** Names of the variables a feature defines. */
const definedBy = (feature: OnshapeFeature): ReadonlyArray<string> => {
  if (feature.featureType !== "assignVariable") return [];
  const name = inputsOf(feature.parameters).get("name")?.value;
  return typeof name === "string" ? [name] : [];
};

export type EditedSize = { name: string; featureId: string } | { name: string; elementId: string };

/** Each local assignment shadows the size above it, starting at the next feature. */
export function sizeUsers(
  { baseFeatures: features, variableTables }: CadDraft,
  sizes: readonly EditedSize[],
) {
  const active = new Set<string>();
  const local = new Set<string>();
  for (const size of sizes) {
    if ("featureId" in size) {
      local.add(size.featureId);
      continue;
    }
    const sources = variableTables.filter(
      (t) => t.variableStudioReference && t.variables.some((v) => v.name === size.name),
    );
    if (sources.length === 1 && changeableStudioOf(sources[0]!) === size.elementId)
      active.add(size.name);
  }
  const used = new Map(sizes.map(({ name }) => [name, new Array<string>()]));
  for (const feature of features) {
    if (feature.suppressed) continue;
    const names = new Set(
      allInputs(feature).flatMap(({ parameter }) =>
        typeof parameter.expression === "string"
          ? parseExpression(parameter.expression).variables
          : [],
      ),
    );
    for (const name of names)
      if (active.has(name)) used.get(name)?.push(shownName(feature) || feature.featureId);
    for (const name of definedBy(feature)) {
      if (local.has(feature.featureId)) active.add(name);
      else active.delete(name);
    }
  }
  return [...used].flatMap(([name, users]) =>
    users.length
      ? [
          `#${name} is used by ${users.slice(0, 3).join(", ")}${users.length > 3 ? ` and ${users.length - 3} more` : ""}.`,
        ]
      : [],
  );
}

/** Later features that use this one, by a reference that can be traced. */
export const usersOf = (features: Features, target: OnshapeFeature): Features => {
  const known = new Set<string>(features.map(({ featureId }) => featureId));
  const variables = new Set(definedBy(target));
  return features.slice(features.indexOf(target) + 1).filter((feature) => {
    const uses = allInputs(feature).some(
      ({ parameter }) =>
        referencesOf(parameter, known).ids.has(target.featureId) ||
        (typeof parameter.expression === "string" &&
          parseExpression(parameter.expression).variables.some((name) => variables.has(name))),
    );
    // From here on the variable is this feature's.
    if (feature.suppressed !== true) for (const name of definedBy(feature)) variables.delete(name);
    return uses;
  });
};

/** What is wrong with the draft's new values in Variable Studios. A row can use only the ones above it. */
function checkValues(
  { variableStudios, variableChanges }: CadDraft,
  edited: readonly EditedSize[],
) {
  const warnings: string[] = [];
  const problems = variableChanges.flatMap(({ elementId, name, expression }) => {
    const studio = variableStudios.find((one) => one.elementId === elementId);
    if (studio === undefined) return [];
    const names = studio.variables.map((one) => one.name);
    const index = names.indexOf(name);
    const above = new Set(names.slice(0, index));
    const { problem, variables } = parseExpression(expression);
    const references = [...new Set(variables)].filter((used) => !above.has(used));
    // The studio's own rows establish order. A part may import only a subset.
    if (
      index >= 0 &&
      edited.some((row) => "elementId" in row && row.elementId === elementId && row.name === name)
    ) {
      const later = references
        .filter((used) => names.indexOf(used) > index)
        .map((used) => "#" + used);
      if (later.length) {
        const list = new Intl.ListFormat("en").format(later);
        warnings.push(
          `#${name} uses ${list}, which ${later.length === 1 ? "is" : "are"} defined further down. Use only variables above #${name}.`,
        );
      }
    }
    const about = {
      featureId: elementId,
      feature: `Variable Studio "${studio.name}"`,
      input: `#${name}`,
    };
    return [
      ...(problem === null
        ? []
        : [
            {
              ...about,
              problem: `The expression "${expression}" is not valid: ${problem}.`,
              fix: "Write a number and unit, or a formula such as #width / 2 + 3 mm.",
            },
          ]),
      ...references.map((used) => ({
        ...about,
        problem: `Variable #${used} is not above #${name} in this Variable Studio.`,
        fix: "Use a plain size, or a variable that is listed before it.",
      })),
    ];
  });
  return { problems, warnings };
}

/** Variables that come from somewhere other than a variable feature of this Part Studio. */
const outsideVariables = (draft: CadDraft): ReadonlySet<string> => {
  const own = new Set(draft.baseFeatures.flatMap(definedBy));
  return new Set(
    draft.variableTables.flatMap((table) =>
      table.variables.flatMap(({ name }) =>
        isObject(table.variableStudioReference) || !own.has(name) ? [name] : [],
      ),
    ),
  );
};

const problemsIn = (features: Features, draft: CadDraft): ReadonlyArray<CadProblem> => {
  const position = new Map(features.map((feature, index) => [feature.featureId as string, index]));
  const known = new Map<string, OnshapeFeature>(
    [...draft.baseFeatures, ...draft.workingFeatures].map((feature) => [
      feature.featureId,
      feature,
    ]),
  );
  const knownIds = new Set(known.keys());
  const variableMakers = new Map<string, OnshapeFeature>(
    [...known.values()].flatMap((feature) => definedBy(feature).map((name) => [name, feature])),
  );
  const variables = new Set(outsideVariables(draft));

  return features.flatMap((feature, index): ReadonlyArray<CadProblem> => {
    // A suppressed feature is not built, so nothing it lacks matters.
    if (feature.suppressed === true) return [];
    const found = [...incompleteInputs(feature)];
    for (const { name: input, parameter } of allInputs(feature)) {
      if (typeof parameter.expression === "string") {
        const { problem, variables: used } = parseExpression(parameter.expression);
        if (problem !== null)
          found.push({
            input,
            problem: `The expression "${parameter.expression}" is not valid: ${problem}.`,
            fix: "Write a number and unit, or a formula such as #width / 2 + 3 mm.",
          });
        for (const name of new Set(used)) {
          if (variables.has(name)) continue;
          const maker = variableMakers.get(name);
          found.push({
            input,
            problem:
              maker === undefined
                ? `Variable #${name} does not exist.`
                : position.has(maker.featureId)
                  ? `Variable #${name} is not set before this feature.`
                  : `Variable #${name} was set by "${shownName(maker)}", which the draft no longer has.`,
            fix:
              maker !== undefined && position.has(maker.featureId)
                ? `Move this feature after "${shownName(maker)}", or make sure that feature is not suppressed.`
                : `Use an existing variable or a plain size, or add a variable feature named ${name} before this one.`,
          });
        }
      }

      for (const id of referencesOf(parameter, knownIds).ids) {
        if (BUILT_IN.has(id)) continue;
        const at = position.get(id);
        const target = at === undefined ? known.get(id) : features[at];
        const name = target === undefined ? id : shownName(target);
        if (at === undefined) {
          found.push(
            target === undefined
              ? {
                  input,
                  problem: `It refers to feature ${id}, which does not exist.`,
                  fix: "Use the featureId of an earlier feature.",
                }
              : {
                  input,
                  problem: `It uses "${name}" (${id}), which the draft deleted.`,
                  fix: "Point this input at a feature that is still there, or delete this feature too.",
                },
          );
        } else if (at >= index) {
          found.push({
            input,
            problem: `It refers to "${name}", which is not built before it.`,
            fix: `Refer to an earlier feature, or delete this one and add it again after "${name}".`,
          });
        } else if (target?.suppressed === true) {
          found.push({
            input,
            problem: `It refers to "${name}", which is suppressed.`,
            fix: `Unsuppress "${name}", or pick something else.`,
          });
        }
      }
    }

    for (const name of definedBy(feature)) variables.add(name);
    return found.map((problem) => ({
      featureId: feature.featureId,
      feature: shownName(feature),
      ...problem,
    }));
  });
};

/**
 * What the draft's own edits break, as far as can be told without Onshape. Problems its base already
 * had are left out: Onshape built that list, so they are either old or a gap in these rules.
 */
export const checkDraft = (draft: CadDraft, editedSizes: readonly EditedSize[] = []) => {
  const values = checkValues(draft, editedSizes);
  const working = new Map(draft.workingFeatures.map((feature) => [feature.featureId, feature]));
  const edited = new Set<string>(
    draft.operations.flatMap((operation) =>
      operation._tag === "delete-feature" ? [] : [operation.feature.featureId],
    ),
  );
  // Anything after the first feature that went away may have used it.
  const firstGone = draft.baseFeatures.findIndex(({ featureId, suppressed }) => {
    const now = working.get(featureId);
    return now === undefined || (now.suppressed === true && suppressed !== true);
  });
  const doubtful = new Set<string>([
    ...edited,
    ...(firstGone === -1 ? [] : draft.baseFeatures.slice(firstGone).map((one) => one.featureId)),
  ]);
  const known = new Set<string>([
    ...draft.baseFeatures.map((one) => one.featureId),
    ...working.keys(),
  ]);
  return {
    problems: [
      ...newProblems(
        problemsIn(draft.baseFeatures, draft),
        problemsIn(draft.workingFeatures, draft),
        ({ featureId }) => featureId,
      ),
      ...backwardsDimensions(draft, edited),
      ...values.problems,
    ],
    warnings: values.warnings,
    /** Edited features whose required inputs are unknown: custom features and a few of Onshape's own. */
    withoutRules: draft.workingFeatures.filter(
      (feature) => edited.has(feature.featureId) && !rulesFor(feature),
    ),
    /** Features the draft could have broken, with a pick that does not say what it is of. */
    untraceable: draft.workingFeatures.filter(
      (feature) =>
        doubtful.has(feature.featureId) &&
        allInputs(feature).some(({ parameter }) => referencesOf(parameter, known).untraceable),
    ),
  };
};
