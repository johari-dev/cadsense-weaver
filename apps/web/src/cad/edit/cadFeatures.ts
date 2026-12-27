import type {
  CadDraft,
  CadOperation,
  CadVariableStudio,
  OnshapeFeature,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import {
  changeableStudioOf,
  expressionOf,
  knownValueOf,
  uncertainNames,
} from "@t3tools/shared/cadVariables";
import * as Equal from "effect/Equal";
import { msg } from "gt-react";
import type * as Schema from "effect/Schema";

import { sharedValue, type ValueChange } from "./sharedSizes";

type Json = Schema.Json;
type JsonObject = { readonly [key: string]: Json };
type Features = ReadonlyArray<OnshapeFeature>;

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objectsIn = (value: Json | undefined): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];

export const SIZE_LABELS = {
  angle: msg("Angle"),
  boreDepth: msg("Counterbore depth"),
  boreDiameter: msg("Counterbore diameter"),
  count: msg("Count"),
  depth: msg("Depth"),
  diameter: msg("Diameter"),
  distance: msg("Distance"),
  draft: msg("Draft angle"),
  length: msg("Length"),
  magnitude: msg("Magnitude"),
  offset: msg("Offset"),
  radius: msg("Radius"),
  rho: msg("Rho"),
  second: msg("Second distance"),
  secondAngle: msg("Second angle"),
  secondCount: msg("Second count"),
  secondDepth: msg("Second depth"),
  secondDraft: msg("Second draft angle"),
  secondRadius: msg("Second radius"),
  sinkAngle: msg("Countersink angle"),
  sinkDiameter: msg("Countersink diameter"),
  tapDepth: msg("Tapped depth"),
  tapDiameter: msg("Tap drill diameter"),
  startOffset: msg("Start offset"),
  secondOffset: msg("Second offset"),
  thickness: msg("Thickness"),
  thickness1: msg("Thickness 1"),
  thickness2: msg("Thickness 2"),
  tipAngle: msg("Tip angle"),
  value: msg("Value"),
  width: msg("Width"),
};
export type SizeLabel = keyof typeof SIZE_LABELS;

export interface FeatureSize {
  /** Names the input within its feature: a `parameterId`, or `constraint/parameterId` in a sketch. */
  readonly key: string;
  /** Null for an input of a feature type we do not know, which is shown by its `parameterId`. */
  readonly label: SizeLabel | null;
  readonly parameterId: string;
  readonly expression: string;
}

type Inputs = ReadonlyMap<string, Json | undefined>;
type SizeRule = readonly [parameterId: string, label: SizeLabel, used?: boolean];

/** The settings of a feature by their id. Sizes and picks are not among them. */
export const inputsOf = (feature: OnshapeFeature): Inputs =>
  new Map(
    objectsIn(feature.parameters).flatMap((parameter) =>
      typeof parameter.parameterId === "string" ? [[parameter.parameterId, parameter.value]] : [],
    ),
  );

/** Extrude ends that stop at something, which is when they take an offset from it. */
const isUpTo = (end: Json) => typeof end === "string" && end.startsWith("UP_TO_");

/** Wall thicknesses that extrude, revolve and thicken share. */
const wallSizes = (inputs: Inputs, used: boolean): ReadonlyArray<SizeRule> => [
  ["thickness", "thickness", used && inputs.get("midplane") === true],
  ["thickness1", "thickness1", used && inputs.get("midplane") !== true],
  ["thickness2", "thickness2", used && inputs.get("midplane") !== true],
];

/**
 * The sizes each feature type uses, by the rules in Onshape's standard library. A saved feature also
 * holds inputs its other settings switch off, which must not be offered. API-made features leave
 * inputs out, so a missing one means Onshape's default.
 */
const SIZE_RULES: Readonly<Record<string, (inputs: Inputs) => ReadonlyArray<SizeRule>>> = {
  extrude: (inputs) => {
    // A cut in a flat sheet metal pattern goes through it.
    if (inputs.get("domain") === "FLAT") return [];
    const is = (id: string) => inputs.get(id) === true;
    const end = inputs.get("endBound") ?? "BLIND";
    const secondEnd = inputs.get("secondDirectionBound") ?? "BLIND";
    const symmetric = is("symmetric") && (end === "BLIND" || end === "THROUGH_ALL");
    const second = is("hasSecondDirection") && !symmetric;
    const solid = inputs.get("bodyType") !== "SURFACE";
    return [
      ["depth", "depth", end === "BLIND"],
      ["offsetDistance", "offset", isUpTo(end) && is("hasOffset")],
      ["draftAngle", "draft", solid && is("hasDraft")],
      ["secondDirectionDepth", "secondDepth", second && secondEnd === "BLIND"],
      [
        "secondDirectionOffsetDistance",
        "secondOffset",
        second && isUpTo(secondEnd) && is("hasSecondDirectionOffset"),
      ],
      [
        "secondDirectionDraftAngle",
        "secondDraft",
        solid &&
          second &&
          is("hasSecondDirectionDraft") &&
          (inputs.get("secondDirectionOppositeDirection") !== false) !== is("oppositeDirection"),
      ],
      [
        "startOffsetDistance",
        "startOffset",
        is("startOffset") && (inputs.get("startOffsetBound") ?? "BLIND") === "BLIND",
      ],
      ...wallSizes(inputs, inputs.get("bodyType") === "THIN"),
    ];
  },
  revolve: (inputs) => {
    const is = (id: string) => inputs.get(id) === true;
    const partial = inputs.get("fullRevolve") === false;
    const blind = (inputs.get("endBound") ?? "BLIND") === "BLIND";
    const start = partial && is("hasStartBound") && !(blind && is("symmetric"));
    const blindStart = (inputs.get("startBound") ?? "BLIND") === "BLIND";
    return [
      ["angle", "angle", partial && blind],
      ["endBoundOffset", "offset", partial && !blind && is("endBoundHasOffset")],
      ["angleBack", "secondAngle", start && blindStart],
      ["startBoundOffset", "startOffset", start && !blindStart && is("startBoundHasOffset")],
      ...wallSizes(inputs, inputs.get("bodyType") === "THIN"),
    ];
  },
  fillet: (inputs) => {
    const edge = (inputs.get("filletType") ?? "EDGE") === "EDGE";
    const byRadius = (inputs.get("blendControlType") ?? "RADIUS") === "RADIUS";
    const section = inputs.get("crossSection") ?? "CIRCULAR";
    return [
      ["radius", "radius", edge && byRadius && section === "CIRCULAR"],
      ["nonCircularRadius", "radius", edge && byRadius && section !== "CIRCULAR"],
      ["width", "width", edge && !byRadius],
      ["otherRadius", "secondRadius", edge && byRadius && inputs.get("isAsymmetric") === true],
      ["rho", "rho", edge && section === "CONIC"],
      ["magnitude", "magnitude", edge && section === "CURVATURE"],
    ];
  },
  chamfer: (inputs) => {
    const type = inputs.get("chamferType") ?? "EQUAL_OFFSETS";
    return [
      ["width", "distance", type !== "TWO_OFFSETS"],
      ["width1", "distance", type === "TWO_OFFSETS"],
      ["width2", "second", type === "TWO_OFFSETS"],
      ["angle", "angle", type === "OFFSET_ANGLE"],
    ];
  },
  hole: (inputs) => {
    // Holes from before these versions leave them out.
    const v2 = inputs.get("isV2") === true;
    const v3 = v2 && inputs.get("holeVersion") === "V3";
    const style = inputs.get(v2 ? "styleV2" : "style");
    const end = inputs.get(v2 ? "endStyleV2" : "endStyle");
    const blind = end === "BLIND" || end === "BLIND_IN_LAST";
    const suffix = v3 ? "V3" : "";
    const diameterSuffix = v3 ? "V3" : v2 ? "V2" : "";
    return [
      [`holeDiameter${diameterSuffix}`, "diameter"],
      [`holeDepth${suffix}`, "depth", blind],
      [`cBoreDiameter${suffix}`, "boreDiameter", style === "C_BORE"],
      [`cBoreDepth${suffix}`, "boreDepth", style === "C_BORE"],
      [`cSinkDiameter${suffix}`, "sinkDiameter", style === "C_SINK"],
      [`cSinkAngle${suffix}`, "sinkAngle", style === "C_SINK"],
      [
        `tapDrillDiameter${diameterSuffix}`,
        "tapDiameter",
        v2 ? inputs.get("hasClearance") === true : end === "BLIND_IN_LAST",
      ],
      [
        `tappedDepth${suffix}`,
        "tapDepth",
        inputs.get("showTappedDepth") === true &&
          (end !== "THROUGH" || inputs.get("isTappedThrough") === false),
      ],
      [
        `tipAngle${suffix}`,
        "tipAngle",
        end !== "THROUGH" && inputs.get("tipAngleStyle") === "CUSTOM",
      ],
      [
        "offsetDistance",
        "offset",
        (end === "UP_TO_ENTITY" || end === "UP_TO_NEXT") && inputs.get("offset") === true,
      ],
    ];
  },
  shell: () => [["thickness", "thickness"]],
  thicken: (inputs) => wallSizes(inputs, true),
  rib: () => [["thickness", "thickness"]],
  linearPattern: (inputs) => [
    ["distance", "distance"],
    ["instanceCount", "count"],
    ["distanceTwo", "second", inputs.get("hasSecondDir") === true],
    ["instanceCountTwo", "secondCount", inputs.get("hasSecondDir") === true],
  ],
  circularPattern: () => [
    ["angle", "angle"],
    ["instanceCount", "count"],
  ],
  cPlane: (inputs) => [
    ["offset", "offset", inputs.get("cplaneType") === "OFFSET"],
    ["angle", "angle", inputs.get("cplaneType") === "LINE_ANGLE"],
  ],
  assignVariable: (inputs) =>
    (inputs.get("mode") ?? "ASSIGNED") === "ASSIGNED"
      ? [
          ["lengthValue", "value", inputs.get("variableType") === "LENGTH"],
          ["angleValue", "value", inputs.get("variableType") === "ANGLE"],
          ["numberValue", "value", inputs.get("variableType") === "NUMBER"],
          ["anyValue", "value", (inputs.get("variableType") ?? "ANY") === "ANY"],
        ]
      : [],
};

const DIMENSION_LABELS: Readonly<Record<string, SizeLabel>> = {
  DIAMETER: "diameter",
  RADIUS: "radius",
  LENGTH: "length",
  ANGLE: "angle",
};

const isQuantity = (parameter: JsonObject) => parameter.btType === "BTMParameterQuantity-147";

/**
 * Whether the Part Studio's configuration sets some of its inputs, which can only be changed in Onshape. One
 * can be anywhere in it: a dimension of a sketch, or in an entry of a list.
 */
export const isConfigured = (feature: OnshapeFeature) =>
  JSON.stringify(feature).includes('"btType":"BTMParameterConfigured-2222"');

const constraintSizeKey = (constraint: JsonObject, parameter: JsonObject) =>
  `${String(constraint.entityId)}/${String(parameter.parameterId)}`;

/** `typeKnown` is false when we cannot tell which of the feature's inputs its settings switch off. */
export const sizesOf = (
  feature: OnshapeFeature,
): { readonly sizes: ReadonlyArray<FeatureSize>; readonly typeKnown: boolean } => {
  const size = (key: string, label: SizeLabel | null, parameter: JsonObject) => {
    const { parameterId, expression } = parameter;
    return isQuantity(parameter) &&
      typeof parameterId === "string" &&
      typeof expression === "string"
      ? [{ key, label, parameterId, expression }]
      : [];
  };

  // A dimension's other quantities say where its label sits in the drawing.
  const dimensions = objectsIn(feature.constraints).flatMap((constraint) =>
    objectsIn(constraint.parameters)
      .filter(({ parameterId }) => parameterId === "length" || parameterId === "angle")
      .flatMap((parameter) =>
        size(
          constraintSizeKey(constraint, parameter),
          DIMENSION_LABELS[String(constraint.constraintType)] ?? "distance",
          parameter,
        ),
      ),
  );
  if (feature.featureType === "newSketch") return { sizes: dimensions, typeKnown: true };

  const parameters = objectsIn(feature.parameters);
  const rules = SIZE_RULES[feature.featureType]?.(inputsOf(feature));
  if (rules === undefined) {
    return {
      sizes: parameters.flatMap((parameter) =>
        size(String(parameter.parameterId), null, parameter),
      ),
      typeKnown: false,
    };
  }
  return {
    sizes: rules.flatMap(([parameterId, label, used = true]) =>
      used
        ? parameters
            .filter((parameter) => parameter.parameterId === parameterId)
            .flatMap((parameter) => size(parameterId, label, parameter))
        : [],
    ),
    typeKnown: true,
  };
};

/** Replaces one size's expression and leaves every other field as Onshape sent it. */
export const setSize = (
  feature: OnshapeFeature,
  key: string,
  expression: string,
): OnshapeFeature => {
  const change = (value: Json | undefined, keyOf: (parameter: JsonObject) => string) =>
    Array.isArray(value)
      ? value.map((parameter: Json) =>
          isObject(parameter) && isQuantity(parameter) && keyOf(parameter) === key
            ? { ...parameter, expression }
            : parameter,
        )
      : value;
  const { parameters, constraints } = feature;
  return {
    ...feature,
    ...(parameters === undefined
      ? {}
      : { parameters: change(parameters, ({ parameterId }) => String(parameterId))! }),
    ...(Array.isArray(constraints)
      ? {
          constraints: constraints.map((constraint: Json) =>
            isObject(constraint) && constraint.parameters !== undefined
              ? {
                  ...constraint,
                  parameters: change(constraint.parameters, (parameter) =>
                    constraintSizeKey(constraint, parameter),
                  )!,
                }
              : constraint,
          ),
        }
      : {}),
  };
};

/** Written so that a run of digits can match in only one way, or a long sum would hang the page. */
const NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?`;
const UNIT = String.raw`(?:mm|cm|m|in|ft|yd|mil|deg|rad|(?:milli|centi)?meter|inch|foot|yard|degree|radian)`;
const ARITHMETIC = new RegExp(
  String.raw`^[-+\s(]*${NUMBER}[\s)]*(?:[-+*/^][-+\s(]*${NUMBER}[\s)]*)*$`,
  "i",
);
const BEFORE_UNIT = new RegExp(String.raw`^(.*?)\s*\*?\s*(${UNIT})$`, "i");
const COMMA_NUMBER = new RegExp(String.raw`^([-+]?\d+),(\d+)(\s*\*?\s*${UNIT})?$`, "i");

/** A plain number, or complete arithmetic such as `3/8`, without a unit or a variable. */
const isArithmetic = (text: string) =>
  ARITHMETIC.test(text) && text.split("(").length === text.split(")").length;

/** Splits `0.25 in` or `(3/8) in`. Null for anything whose unit is not simply at the end. */
const splitUnit = (expression: string) => {
  const [, amount, unit] = BEFORE_UNIT.exec(expression) ?? [];
  return amount !== undefined && unit !== undefined && isArithmetic(amount)
    ? { amount, unit }
    : null;
};

/** What a variable can be called. */
const NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const TOKEN = new RegExp(
  String.raw`\s*(?:(?<number>${NUMBER})|(?<unit>${UNIT}(?!\w))|(?<value>#${NAME}|PI(?!\w))|(?<open>[a-z]\w*\s*\(|\()|(?<other>[-+*/^%),]))\s*`,
  "iuy",
);

/** One part of an expression. Exactly one of them is there. */
export interface ExpressionToken {
  readonly number?: string | undefined;
  readonly unit?: string | undefined;
  /** A variable with its `#`, or `PI`. */
  readonly value?: string | undefined;
  /** An opening bracket, after a function's name if it has one. */
  readonly open?: string | undefined;
  readonly other?: string | undefined;
}

/** The parts of `expression`, or null when it does not read as a size. */
export const readExpression = (expression: string): ReadonlyArray<ExpressionToken> | null => {
  if (!isReadable(expression)) return null;
  const tokens: Array<ExpressionToken> = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < expression.length) tokens.push(TOKEN.exec(expression)?.groups ?? {});
  return tokens;
};

/**
 * Whether `expression` has the form of a size, as far as anyone but Onshape can tell. False for `9 mm mm`,
 * and for rarer things that Onshape does know, so ask the user instead of refusing.
 */
export const isReadable = (expression: string): boolean => {
  let last: "operator" | "times" | "amount" | "value" = "operator";
  let depth = 0;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < expression.length) {
    const { number, unit, value, open, other } = TOKEN.exec(expression)?.groups ?? {};
    const isAwaited = last === "operator" || last === "times";
    if (unit !== undefined) {
      if (last !== "amount" && last !== "times") return false;
      last = "value";
    } else if (number !== undefined || value !== undefined) {
      if (!isAwaited) return false;
      last = number === undefined ? "value" : "amount";
    } else if (open !== undefined) {
      if (!isAwaited) return false;
      last = "operator";
      depth += 1;
    } else if (other === "-" || other === "+") {
      last = "operator";
    } else if (other === undefined || isAwaited) {
      return false;
    } else if (other === ")") {
      last = "amount";
      depth -= 1;
      if (depth < 0) return false;
    } else {
      if (other === "," && depth === 0) return false;
      last = other === "*" || other === "/" ? "times" : "operator";
    }
  }
  return depth === 0 && (last === "amount" || last === "value");
};

/** Known inputs that take a plain number. */
const UNITLESS = new Set(["instanceCount", "instanceCountTwo", "numberValue", "rho", "magnitude"]);

/**
 * What to save for the text typed over `size`. A number, or arithmetic such as `3/8`, takes the unit
 * it replaces. Anything else is kept exactly as typed, because only Onshape evaluates expressions.
 */
export const typedExpression = (
  typed: string,
  size: FeatureSize,
): { readonly expression: string } | { readonly problem: "empty" | "needs-unit" | "comma" } => {
  // Text copied from a page can hold spaces that Onshape does not know.
  let expression = typed
    .trim()
    // Not inside a quoted text, where they mean something.
    .replace(/"(?:[^"\\]|\\.)*"|\s+/g, (part) => (part.startsWith('"') ? part : " "));
  if (expression === "") return { problem: "empty" };
  const [, whole, decimals, unitAfter = ""] = COMMA_NUMBER.exec(expression) ?? [];
  if (whole !== undefined && decimals !== undefined) {
    // `1,500` is 1500 to some people and 1.5 to others.
    if (decimals.length === 3 && Number(whole) !== 0) return { problem: "comma" };
    expression = `${whole}.${decimals}${unitAfter}`;
  }
  const old = size.expression.trim();
  if (!isArithmetic(expression) || UNITLESS.has(size.parameterId) || isArithmetic(old)) {
    return { expression };
  }
  const unit = splitUnit(old)?.unit;
  if (unit !== undefined) {
    const isNumber = new RegExp(`^[-+]?${NUMBER}$`, "i").test(expression);
    return { expression: `${isNumber ? expression : `(${expression})`} ${unit}` };
  }
  // Nobody can say whether an unknown input, or a variable of any type, is a length.
  return size.label === null || size.parameterId === "anyValue"
    ? { expression }
    : { problem: "needs-unit" };
};

const variableName = (feature: OnshapeFeature) => {
  if (feature.featureType !== "assignVariable") return null;
  const name = inputsOf(feature).get("name");
  return typeof name === "string" ? name : null;
};

/** The parts of a draft that say which variables there are, and what they come to. */
export type VariableSource = Pick<
  CadDraft,
  "baseFeatures" | "workingFeatures" | "variableTables" | "variableStudios" | "variableChanges"
>;

export interface CadVariable {
  readonly name: string;
  readonly expression: string;
  /** What to calculate with. Null when a new size may have changed it, and only Onshape knows. */
  readonly evaluated: string | null;
  /** The Variable Studio whose rows `evaluated` refers to. Null when it refers to the part's variables. */
  readonly studio: CadVariableStudio["elementId"] | null;
  /** Null for a variable that no feature in this Part Studio defines. */
  readonly featureId: OnshapeFeatureId | null;
  /** Null when the variable is measured or read from a table, so there is nothing to type. */
  readonly size: FeatureSize | null;
}

export const variablesOf = (draft: VariableSource): ReadonlyArray<CadVariable> => {
  const own = draft.workingFeatures.flatMap((feature): CadVariable[] => {
    const name = variableName(feature);
    if (name === null) return [];
    const size = sizesOf(feature).sizes[0] ?? null;
    const expression = size?.expression ?? "";
    const { featureId } = feature;
    return [{ name, expression, evaluated: expression, studio: null, featureId, size }];
  });
  // The tables are as old as the last sync, so they still list variables the draft has deleted.
  const seen = new Set([
    ...own.map(({ name }) => name),
    ...draft.baseFeatures.flatMap((feature) => variableName(feature) ?? []),
  ]);
  const others = draft.variableTables.flatMap((table) => {
    const elementId = changeableStudioOf(table);
    const uncertain = uncertainNames(draft, table);
    return table.variables
      .filter(({ name }) => !seen.has(name))
      .map((row): CadVariable => {
        const shared = elementId && sharedValue(draft, elementId, row.name);
        // Of the part's own ones, the draft's features may have changed the value since.
        const known = table.variableStudioReference ? knownValueOf(row) : row.expression;
        return {
          name: row.name,
          expression: shared ?? expressionOf(row) ?? "–",
          evaluated: shared ?? (uncertain.has(row.name) ? null : known),
          studio: shared === null ? null : elementId,
          featureId: null,
          size: null,
        };
      });
  });
  return [...own, ...others];
};

export const usedVariables = (expression: string) =>
  Array.from(expression.matchAll(new RegExp(`#(${NAME})`, "gu")), ([, name]) => name!);

/** The first variable in the expression of a table's size that no row above it has. */
export const unknownInTable = (
  { variables }: CadVariableStudio,
  name: string,
  expression: string,
): string | null => {
  const above = variables.slice(
    0,
    variables.findIndex((variable) => variable.name === name),
  );
  const defined = new Set(above.map((variable) => variable.name));
  return usedVariables(expression).find((used) => !defined.has(used)) ?? null;
};

/** The first variable in `expression` that neither `above` nor anything outside the draft defines. */
export const undefinedVariable = (
  draft: VariableSource,
  above: Features,
  expression: string,
): string | null => {
  const defined = new Set<string | null>([
    ...above.filter(({ suppressed }) => suppressed !== true).map(variableName),
    ...variablesOf(draft).flatMap(({ featureId, name }) => (featureId === null ? [name] : [])),
  ]);
  return usedVariables(expression).find((name) => !defined.has(name)) ?? null;
};

/** The same for an expression in a feature that is already in the draft. */
export const unknownVariable = (
  draft: VariableSource,
  featureId: OnshapeFeatureId,
  expression: string,
): string | null => {
  const at = draft.workingFeatures.findIndex((feature) => feature.featureId === featureId);
  const above = at === -1 ? draft.workingFeatures : draft.workingFeatures.slice(0, at);
  return undefinedVariable(draft, above, expression);
};

/** The features that a pattern repeats. */
export const repeatedFeatureIds = (feature: OnshapeFeature): ReadonlyArray<string> =>
  objectsIn(feature.parameters)
    .flatMap(({ featureIds }): ReadonlyArray<Json> => (Array.isArray(featureIds) ? featureIds : []))
    .filter((id): id is string => typeof id === "string");

/**
 * Text of a pick Onshape saved in compressed form, which names the features it was made from. The
 * longer form is `&`, its length in hex, `$`, then zlib data in base64. Null when it cannot be read.
 */
const readCompressedPick = async (pick: string): Promise<string | null> => {
  if (pick.startsWith("%")) return pick;
  const packed = /^&[0-9a-f]+\$(.+)$/i.exec(pick)?.[1];
  if (packed === undefined) return null;
  try {
    const bytes = Uint8Array.from(atob(packed), (character) => character.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return await new Response(stream).text();
  } catch {
    return null;
  }
};

/** Every Part Studio's own origin, which nobody can delete and most sketches refer to. */
const ORIGIN_ID = "IB";

interface FeatureReferences {
  readonly text: ReadonlyArray<string>;
  readonly variables: ReadonlySet<string>;
  /** Some pick could not be read, so it may refer to any earlier feature. */
  readonly unreadable: boolean;
}

const referencesOf = async (feature: OnshapeFeature): Promise<FeatureReferences> => {
  const text: Array<string> = [];
  const picks: Array<string> = [];
  const variables = new Set<string>();
  let unreadable = false;
  const visit = (value: Json, key: string) => {
    if (typeof value === "string") {
      if (key === "expression") for (const name of usedVariables(value)) variables.add(name);
      else if (key === "queryString" || key === "featureId" || key === "featureIds") {
        text.push(value);
        for (const [, pick] of value.matchAll(/qCompressed\(\s*[\d.]+\s*,\s*"([^"]*)"/g)) {
          picks.push(pick!);
        }
      }
      return;
    }
    if (Array.isArray(value)) return value.forEach((item: Json) => visit(item, key));
    if (!isObject(value)) return;
    const { deterministicIds, queryString } = value;
    if (
      Array.isArray(deterministicIds) &&
      deterministicIds.some((id) => id !== ORIGIN_ID) &&
      (typeof queryString !== "string" || queryString.trim() === "")
    ) {
      unreadable = true;
    }
    for (const [name, item] of Object.entries(value)) visit(item, name);
  };
  const { featureId: _own, ...inputs } = feature;
  visit(inputs, "");
  for (const pick of await Promise.all(picks.map(readCompressedPick))) {
    if (pick === null) unreadable = true;
    else text.push(pick);
  }
  return { text, variables, unreadable };
};

export interface PartVariables {
  readonly scope: "body" | "studio";
  readonly local: ReadonlySet<OnshapeFeatureId>;
  readonly shared: ReadonlySet<string>;
}

/** Follow the features behind the selected faces back through sketches and local variables.
 * Without attribution, only the Part Studio's usage is known. */
export async function partVariables(features: Features, faces: readonly OnshapeFeatureId[]) {
  const roots = new Set(faces);
  const scoped = features.some(({ featureId }) => roots.has(featureId));
  const local = new Set<OnshapeFeatureId>();
  const shared = new Set<string>();
  const queries: string[] = [];
  for (const feature of features.toReversed()) {
    if (feature.suppressed) continue;
    const name = variableName(feature);
    if (name !== null) {
      // The last preceding definition wins. Its own formula can see the previous one.
      if (!shared.delete(name)) continue;
      local.add(feature.featureId);
    } else if (
      scoped &&
      !roots.has(feature.featureId) &&
      !queries.some((query) => query.includes(feature.featureId))
    )
      continue;
    const { sizes, typeKnown } = sizesOf(feature);
    for (const size of sizes) for (const used of usedVariables(size.expression)) shared.add(used);
    if (scoped || !typeKnown) {
      const { text, variables } = await referencesOf(feature);
      queries.push(...text);
      if (!typeKnown) for (const used of variables) shared.add(used);
    }
  }
  return { scope: scoped ? "body" : "studio", local, shared } satisfies PartVariables;
}

/**
 * Features that would lose something if `featureId` were deleted, directly or through one another, in
 * build order. `unreadable` lists later features whose picks could not be checked.
 */
export const dependentsOf = async (
  features: Features,
  featureId: OnshapeFeatureId,
): Promise<{ readonly dependents: Features; readonly unreadable: Features }> => {
  const start = features.findIndex((feature) => feature.featureId === featureId);
  const deleted = features[start];
  if (deleted === undefined) return { dependents: [], unreadable: [] };
  const later = features.slice(start + 1);
  const references = await Promise.all(later.map(referencesOf));

  const lost = [deleted];
  const dependents = later.filter((feature, index) => {
    const { text, variables } = references[index]!;
    const depends = lost.some((source) => {
      const name = variableName(source);
      return (
        text.some((value) => value.includes(source.featureId)) ||
        (name !== null && variables.has(name))
      );
    });
    if (depends) lost.push(feature);
    return depends;
  });
  const known = new Set(dependents);
  return {
    dependents,
    unreadable: later.filter(
      (feature, index) => references[index]!.unreadable && !known.has(feature),
    ),
  };
};

/**
 * The sketch that holds a new hole's point, when nothing else uses it. The hole tool adds the two
 * together, so they go together.
 */
export const pointOfNewHole = (
  draft: Pick<CadDraft, "baseFeatures" | "workingFeatures">,
  hole: OnshapeFeature,
): OnshapeFeatureId | null => {
  if (hole.featureType !== "hole") return null;
  const usersOf = (sketch: OnshapeFeature) =>
    draft.workingFeatures.filter(
      (feature) =>
        feature !== sketch && JSON.stringify(feature.parameters ?? null).includes(sketch.featureId),
    );
  const synced = new Set(draft.baseFeatures.map(({ featureId }) => featureId));
  const sketch = draft.workingFeatures.find(
    (feature) =>
      feature.featureType === "newSketch" &&
      !synced.has(feature.featureId) &&
      usersOf(feature).every(({ featureId }) => featureId === hole.featureId) &&
      usersOf(feature).length === 1,
  );
  return sketch?.featureId ?? null;
};

/** The operations that turn `from` into `to`. A feature that changed place is deleted and added again. */
export const draftOperations = (from: Features, to: Features): ReadonlyArray<CadOperation> => {
  const before = new Map(from.map((feature, index) => [feature.featureId, { feature, index }]));
  const inPlace = new Set<OnshapeFeatureId>();
  let last = -1;
  for (const { featureId } of to) {
    const index = before.get(featureId)?.index;
    if (index === undefined || index < last) continue;
    inPlace.add(featureId);
    last = index;
  }
  return [
    ...from
      .filter(({ featureId }) => !inPlace.has(featureId))
      .toReversed()
      .map(({ featureId }): CadOperation => ({ _tag: "delete-feature", featureId })),
    ...to.flatMap((feature, index): CadOperation[] => {
      if (!inPlace.has(feature.featureId)) {
        return [{ _tag: "add-feature", feature, afterFeatureId: to[index - 1]?.featureId ?? null }];
      }
      return Equal.equals(before.get(feature.featureId)?.feature, feature)
        ? []
        : [{ _tag: "update-feature", feature }];
    }),
  ];
};

/** What the server does with an update. */
export const applyOperations = (
  features: Features,
  operations: ReadonlyArray<CadOperation>,
): Features => {
  const next = [...features];
  const at = (id: OnshapeFeatureId | null) => next.findIndex(({ featureId }) => featureId === id);
  for (const operation of operations) {
    if (operation._tag === "delete-feature") next.splice(at(operation.featureId), 1);
    else if (operation._tag === "update-feature") {
      next[at(operation.feature.featureId)] = operation.feature;
    } else next.splice(at(operation.afterFeatureId) + 1, 0, operation.feature);
  }
  return next;
};

/** What one saved step did, for naming it. */
export type DraftStep =
  | { readonly kind: "none" | "looks" }
  | { readonly kind: "several"; readonly count: number }
  | { readonly kind: "add" | "delete" | "suppress" | "unsuppress" | "edit"; readonly name: string }
  | { readonly kind: "rename"; readonly from: string; readonly to: string }
  | { readonly kind: "variable"; readonly name: string; readonly expression: string }
  | { readonly kind: "size"; readonly name: string; readonly size: FeatureSize };

const editStep = (before: OnshapeFeature, after: OnshapeFeature): DraftStep => {
  const name = shownName(after);
  // Same content in another place in the list.
  if (Equal.equals(before, after)) return { kind: "edit", name };
  if (Equal.equals({ ...before, suppressed: after.suppressed }, after)) {
    return { kind: after.suppressed === true ? "suppress" : "unsuppress", name };
  }
  if (Equal.equals({ ...before, name: after.name }, after))
    return { kind: "rename", from: shownName(before), to: name };
  const old = new Map(sizesOf(before).sizes.map(({ key, expression }) => [key, expression]));
  const [size, ...rest] = sizesOf(after).sizes.filter(
    ({ key, expression }) => old.get(key) !== expression,
  );
  if (
    size === undefined ||
    rest.length > 0 ||
    !Equal.equals(setSize(before, size.key, size.expression), after)
  ) {
    return { kind: "edit", name };
  }
  const variable = variableName(after);
  return variable === null
    ? { kind: "size", name, size }
    : { kind: "variable", name: variable, expression: size.expression };
};

/** `values` is what the step did to sizes in Variable Studios. */
export const draftStep = (
  before: Features,
  after: Features,
  values: ReadonlyArray<ValueChange> = [],
  /** Of the names and colors of parts. */
  areLooksSame = true,
): DraftStep => {
  const changed = new Map<OnshapeFeatureId, DraftStep>();
  const old = new Map(before.map((feature) => [feature.featureId, feature]));
  for (const operation of draftOperations(before, after)) {
    const featureId =
      operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId;
    const previous = old.get(featureId);
    if (operation._tag === "delete-feature") {
      changed.set(featureId, { kind: "delete", name: shownName(previous!) });
    } else {
      const { feature } = operation;
      changed.set(
        featureId,
        previous === undefined
          ? { kind: "add", name: shownName(feature) }
          : editStep(previous, feature),
      );
    }
  }
  if (!areLooksSame && changed.size + values.length === 0) return { kind: "looks" };
  const [value] = values;
  if (value !== undefined)
    return changed.size + values.length === 1 && value.to !== null
      ? { kind: "variable", name: value.name, expression: value.to }
      : { kind: "several", count: changed.size + values.length };
  const [step, next, ...more] = changed.values();
  if (step === undefined) return { kind: "none" };
  // A hole comes and goes with the sketch that holds its point, and reads as one step.
  const { kind } = step;
  if (next?.kind === kind && more.length === 0 && (kind === "add" || kind === "delete")) {
    const pair = (kind === "add" ? after : before).filter(({ featureId }) =>
      changed.has(featureId),
    );
    const hole = pair.find(({ featureType }) => featureType === "hole");
    if (hole !== undefined && pair.some(({ featureType }) => featureType === "newSketch")) {
      return { kind, name: shownName(hole) };
    }
  }
  return changed.size === 1 ? step : { kind: "several", count: changed.size };
};
